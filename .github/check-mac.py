"""Hosted disposable macOS 15 Intel or macOS 26 arm64 only. Run python3 check-mac.py '/path/Keeper Desktop.app'.
Exit 0 for full UI checks, 2 for native-only with unavailable Accessibility,
1 for a failed check. Never capture the QR, any payload or raw application logs.
"""
import contextlib
import json
import os
import platform
import plistlib
import select
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

HOST = "channel.bitcoinkeeper.app"
result = {"platform": platform.machine(), "retry_ui": "unverified",
          "qr_screen": "unverified", "normal_ui": "unverified"}

# The helper is restricted to this test's child PID. Never prompt for Accessibility.
AX = r"""
import ApplicationServices
import Foundation
guard AXIsProcessTrusted() else { exit(2) }
if CommandLine.arguments.count == 1 { exit(0) }
let app = AXUIElementCreateApplication(Int32(CommandLine.arguments[1])!)
AXUIElementSetMessagingTimeout(app, 1)
let action = CommandLine.arguments[2]
let expected = ["retry":"Try again", "ready":"Get Started",
                "enter":"Get Started", "scan":"Scan Me"][action]!
func attr(_ element: AXUIElement, _ key: String) -> AnyObject? {
    var v: CFTypeRef?
    let rc = AXUIElementCopyAttributeValue(element, key as CFString, &v)
    if rc == .apiDisabled { exit(2) }
    return v
}
let deadline = Date().addingTimeInterval(12)
var sawPage = false
repeat {
    var nodes = [app]
    var candidate: AXUIElement?
    var spinning = false
    var budget = 350
    while let item = nodes.popLast(), budget > 0 {
        budget -= 1
        let role = attr(item, "AXRole") as? String ?? ""
        if role == "AXWebArea" { sawPage = true }
        if ["AXStaticText","AXButton","AXLink","AXImage"].contains(role) {
            let labels = ["AXTitle","AXDescription","AXValue"].compactMap {
                (attr(item, $0) as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if role == "AXImage" && labels.contains("Connecting...") { spinning = true }
            if labels.contains(expected) && (action == "scan" ? role == "AXStaticText"
                : role == "AXButton" || (expected == "Get Started" && role == "AXLink")) {
                if candidate == nil || role == "AXButton" { candidate = item }
            }
        }
        if let children = attr(item, "AXChildren") as? [AXUIElement] {
            nodes.append(contentsOf: children)
        }
    }
    if let button = candidate, !spinning {
        if action == "retry" || action == "enter" {
            if AXUIElementPerformAction(button, kAXPressAction as CFString) != .success {
                exit(4)
            }
        }
        exit(0)
    }
    Thread.sleep(forTimeInterval: 0.25)
} while Date() < deadline
exit(sawPage ? 3 : 5)
"""


class CheckFailed(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise CheckFailed(reason)


class Tunnel(socketserver.ThreadingTCPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        self.problem.set()


class Connect(socketserver.StreamRequestHandler):
    timeout = 8
    rbufsize = 0

    def handle(self):
        line = self.rfile.readline(1024).split()
        if (len(line) != 3 or line[0] != b"CONNECT" or
                line[1].lower() != (HOST + ":443").encode() or
                line[2] not in (b"HTTP/1.0", b"HTTP/1.1")):
            self.wfile.write(b"HTTP/1.1 403 Forbidden\r\n\r\n")
            return
        for _ in range(64):
            header = self.rfile.readline(4096)
            if header == b"\r\n":
                break
            if not header.endswith(b"\r\n"):
                return
        else:
            return
        if not self.server.online.is_set():
            self.server.blocked.set()
            self.wfile.write(b"HTTP/1.1 503 Unavailable\r\nConnection: close\r\n\r\n")
            return
        with socket.create_connection((HOST, 443), timeout=10) as upstream:
            self.wfile.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            self.server.opened.set()
            # Blind CONNECT forwarding. TLS endpoints remain the app and Keeper.
            try:
                while True:
                    readable, _, _ = select.select([self.request, upstream], [], [], 40)
                    if not readable:
                        return
                    for src in readable:
                        chunk = src.recv(65536)
                        if not chunk:
                            return
                        (upstream if src is self.request else self.request).sendall(chunk)
            except (BrokenPipeError, ConnectionResetError):
                return


@contextlib.contextmanager
def launch(executable, env):
    # Allowlist environment. Do not inherit signing inputs, tokens or custom roots.
    seen = {"blocked": 0, "connected": 0}
    proc = subprocess.Popen([str(executable)], stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env=env)

    def count_markers():
        for line in proc.stderr:
            if b"keeper_desktop::channel" not in line:
                continue
            if line.rstrip().endswith(b"] Channel connected"):
                seen["connected"] += 1
            elif b"] Error connecting to channel:" in line:
                seen["blocked"] += 1

    reader = threading.Thread(target=count_markers, daemon=True)
    reader.start()
    try:
        yield proc, seen
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        reader.join(timeout=1)


def wait_native(proc, seen, blocked, connected):
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        require(proc.poll() is None, "app_exited")
        require(seen["blocked"] <= blocked and seen["connected"] <= connected,
                "unexpected_connection_outcome")
        if (seen["blocked"], seen["connected"]) == (blocked, connected):
            return
        time.sleep(0.1)
    raise CheckFailed("native_marker_timeout")


def main():
    require(len(sys.argv) == 2 and sys.platform == "darwin" and
            platform.mac_ver()[0].startswith(("15.","26.")) and
            os.getenv("GITHUB_ACTIONS") == "true" and os.getenv("RUNNER_OS") == "macOS" and
            os.getenv("GITHUB_REPOSITORY_ID") == "846051536" and
            os.getenv("RUNNER_ENVIRONMENT") == "github-hosted", "unexpected_runner")
    app = Path(sys.argv[1]).resolve(strict=True)
    temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    require(app.is_relative_to(temp) and app.name == "Keeper Desktop.app", "unexpected_path")
    info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    require(info["CFBundleIdentifier"] == "com.keeper.desktop" and
            info["CFBundleShortVersionString"] == "0.2.7" and
            info["CFBundleExecutable"] == "Keeper Desktop", "unexpected_identity")
    binary = app / "Contents/MacOS/Keeper Desktop"
    env = {k: os.environ[k] for k in ("HOME", "USER", "TMPDIR", "PATH", "LANG") if k in os.environ}
    env.update(RUST_LOG="keeper_desktop::channel=info/^(Channel connected$|Error connecting to channel:)",
               RUST_LOG_STYLE="never")

    def status(command, timeout=25):
        return subprocess.run(command, env=env, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=timeout).returncode

    require(status(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(app)]) == 0,
            "invalid_app_signature")
    require(status(["/usr/bin/xcrun", "stapler", "validate", str(app)], 60) == 0,
            "app_ticket_failed")
    with tempfile.TemporaryDirectory(dir=temp) as work, Tunnel(("127.0.0.1", 0), Connect) as server:
        source = Path(work) / "screen.swift"
        tool = str(Path(work) / "screen")
        source.write_text(AX)
        require(status(["/usr/bin/xcrun", "swiftc", "-swift-version", "5",
                        str(source), "-o", tool], 90) == 0, "ax_compile_error")
        probe = status([tool])
        require(probe in (0, 2), "ax_probe_error")
        result["accessibility"] = "trusted" if not probe else "permission_unavailable"

        def ui(proc, action):
            code = status([tool, str(proc.pid), action])
            require(proc.poll() is None, "app_exited")
            if code in (2, 5):
                result["accessibility"] = ("permission_unavailable" if code == 2
                                             else "web_tree_unavailable")
                return False
            require(code == 0, "ax_" + action + "_failed")
            return True

        server.online = threading.Event()
        server.blocked = threading.Event()
        server.opened = threading.Event()
        server.problem = threading.Event()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        proxy = "http://127.0.0.1:" + str(server.server_port)
        try:
            with launch(binary, dict(env, HTTPS_PROXY=proxy, https_proxy=proxy)) as (proc, seen):
                wait_native(proc, seen, 1, 0)
                require(server.blocked.is_set(), "offline_not_proven")
                result["offline_native"] = "passed"
                if not probe and ui(proc, "retry"):
                    wait_native(proc, seen, 2, 0)
                    result["retry_offline"] = "passed"
                    server.online.set()
                    if ui(proc, "retry"):
                        wait_native(proc, seen, 2, 1)
                        require(server.opened.is_set() and not server.problem.is_set(), "relay_failed")
                        if ui(proc, "ready"):
                            result["retry_ui"] = "passed"
                            if ui(proc, "enter") and ui(proc, "scan"):
                                result["qr_screen"] = "passed"
        finally:
            server.shutdown()
        with launch(binary, env) as (proc, seen):
            wait_native(proc, seen, 0, 1)
            result["normal_native"] = "passed"
            if result["accessibility"] == "trusted" and ui(proc, "ready"):
                result["normal_ui"] = "passed"
        return 0 if result["accessibility"] == "trusted" else 2


if __name__ == "__main__":
    try:
        code = main()
    except Exception as exc:
        result["failure"] = str(exc) if isinstance(exc, CheckFailed) else type(exc).__name__
        code = 1
    print(json.dumps(result, sort_keys=True), flush=True)
    sys.exit(code)
