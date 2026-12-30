"use strict";

// Test-only: exact R5.2 Rust transport on disposable hosted Mac/Windows.
const fs = require("node:fs");
const path = require("node:path");
const { createHash, X509Certificate } = require("node:crypto");
const { execFileSync, spawn, spawnSync } = require("node:child_process");

const HEAD = "5436326709c41754a1810407d12826fa5d86abfd";
const TEST = "tests::loopback_verifies_chain_and_hostname";
const MAC_STORE = "/Library/Keychains/System.keychain";
const CASES = [["valid", true], ["wronghost", false], ["expired", false],
  ["selfsigned", false], ["forged", false], ["custom-leaf", false]];
const DER_NAMES = ["emSign_Root_CA_-_C1.der", "emSign_ECC_Root_CA_-_G3.der",
  "emSign_ECC_Root_CA_-_C3.der"];
const BUFLIMIT = 16 * 1024 * 1024;
let child = null;
let interrupted = false;

function requireThat(ok, code) {
  if (!ok) throw new Error(code);
}

function sync(file, args, code, opts = {}) {
  try {
    return execFileSync(file, args, { encoding: "utf8", timeout: 45000,
      maxBuffer: BUFLIMIT, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...opts });
  } catch {
    throw new Error(code);
  }
}

function hosted() {
  requireThat(process.env.GITHUB_ACTIONS === "true" &&
    process.env.RUNNER_ENVIRONMENT === "github-hosted", "HOSTED_RUNNER_REQUIRED");
  requireThat((process.platform === "darwin" && process.env.RUNNER_OS === "macOS") ||
    (process.platform === "win32" && process.env.RUNNER_OS === "Windows"), "PLATFORM_MISMATCH");
  const temp = fs.realpathSync(process.env.RUNNER_TEMP || "");
  const checkout = fs.realpathSync(path.join(temp, "keeper-v027-source"));
  requireThat(fs.realpathSync(process.cwd()) === checkout, "EXACT_CHECKOUT_REQUIRED");
  return { temp, checkout, state: path.join(temp, "keeper-v027-native-trust.json") };
}

function requireSecretFreeMacJob() {
  const job = process.env.GITHUB_JOB || "";
  const expectedArch = { native_macos_arm64: "ARM64", native_macos_x64: "X64" }[job];
  const nodeArch = { ARM64: "arm64", X64: "x64" }[expectedArch];
  requireThat(process.platform === "darwin" && expectedArch &&
    process.env.RUNNER_ARCH === expectedArch && process.arch === nodeArch,
    "MAC_RETIREMENT_JOB_REQUIRED");
  const signing = /^(?:APPLE_|WINDOWS_CERTIFICATE|TAURI_SIGNING_|CSC_|PGP_PRIVATE_KEY$|PGP_PASSWORD$|DESKTOP_TRANSPORT_.*(?:PRIVATE|PASSPHRASE))/i;
  requireThat(!Object.entries(process.env).some(([name, value]) => signing.test(name) && value),
    "SIGNING_ENV_PRESENT_ON_NATIVE_RUNNER");
}

function identify(der) {
  const cert = new X509Certificate(der);
  requireThat(cert.ca && cert.checkIssued(cert) && cert.verify(cert.publicKey),
    "GENERATED_ROOT_INVALID");
  const digest = (kind) => createHash(kind).update(cert.raw).digest("hex").toUpperCase();
  return { sha1: digest("sha1"), sha256: digest("sha256") };
}

function sudo(args, code) {
  return sync("/usr/bin/sudo", ["-n", "/usr/bin/security", ...args], code);
}

function macPresence(root) {
  const lines = sudo(["find-certificate", "-a", "-Z", MAC_STORE], "MAC_STORE_READ_FAILED")
    .toUpperCase().split(/\r?\n/);
  const sha1 = lines.filter(line => line.trim() === `SHA-1 HASH: ${root.sha1}`).length;
  const sha256 = lines.filter(line => line.trim() === `SHA-256 HASH: ${root.sha256}`).length;
  requireThat(sha1 === sha256 && sha256 <= 1, "MAC_CERTIFICATE_IDENTITY_MISMATCH");
  return sha256 === 1;
}

function macTrustPresence(root) {
  const work = fs.mkdtempSync(path.join(root.dir, "trust-export-"));
  try {
    const plist = path.join(work, "admin.plist");
    const result = spawnSync("/usr/bin/sudo", ["-n", "/usr/bin/security", "trust-settings-export", "-d", plist],
      { encoding: "utf8", timeout: 45000, maxBuffer: BUFLIMIT });
    if (result.status !== 0) {
      requireThat(!result.error && /no trust settings (?:were )?found/i.test(result.stderr || ""),
        "MAC_TRUST_SETTINGS_READ_FAILED");
      return false;
    }
    const trust = sync("/usr/bin/sudo", ["-n", "/usr/bin/plutil", "-extract", "trustList", "xml1", "-o", "-", plist],
      "MAC_TRUST_SETTINGS_PARSE_FAILED");
    return trust.toUpperCase().includes(`<KEY>${root.sha1}</KEY>`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function psQuote(value) {
  return "'" + value.replaceAll("'", "''") + "'";
}

function windowsTrust(mode, root) {
  const script = `
$ErrorActionPreference = 'Stop'
$thumb = ${psQuote(root.sha1)}
$expected = ${psQuote(root.sha256)}
$certPath = ${psQuote(root.der)}
$action = '${mode}'
$store = [System.Security.Cryptography.X509Certificates.X509Store]::new('Root','LocalMachine')
function Assert-TestIdentity($cert) {
  $actual = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData($cert.RawData))
  if ($cert.Thumbprint -ne $thumb -or $actual -ne $expected -or $cert.HasPrivateKey) { throw 'CERT_IDENTITY_MISMATCH' }
}
function Get-TestRoot {
  $roots = @($store.Certificates | Where-Object { $_.Thumbprint -eq $thumb })
  if ($roots.Count -gt 1) { throw 'CERT_DUPLICATE' }
  if ($roots.Count -eq 1) { Assert-TestIdentity $roots[0]; return $roots[0] }
  return $null
}
try {
  $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
  $entry = Get-TestRoot
  if ($action -eq 'cleanup') {
    if ($null -ne $entry) { $store.Remove($entry) }
    if ($null -ne (Get-TestRoot)) { throw 'CERT_CLEANUP_NOT_OBSERVED' }
  } else {
    if ($null -ne $entry) { throw 'CERT_ALREADY_PRESENT' }
    if ($action -eq 'install') {
      $public = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new([IO.File]::ReadAllBytes($certPath))
      try { Assert-TestIdentity $public; $store.Add($public) } finally { $public.Dispose() }
      if ($null -eq (Get-TestRoot)) { throw 'CERT_INSTALL_NOT_OBSERVED' }
    } elseif ($action -ne 'absent') { throw 'CERT_BAD_ACTION' }
  }
} catch {
  Write-Output ('CERT_ERROR_' + $_.Exception.GetType().Name.ToUpperInvariant() + '_LINE_' + $_.InvocationInfo.ScriptLineNumber)
  exit 1
} finally { $store.Dispose() }
`;
  const ps = path.join(process.env.ProgramFiles, "PowerShell", "7", "pwsh.exe");
  const rc = spawnSync(ps, ["-NoLogo","-NoProfile","-NonInteractive","-Command",script],
    {timeout:45000, encoding:"utf8", windowsHide:true, stdio:["ignore","pipe","pipe"]});
  if (rc.status !== 0) {
    const reason = (rc.stdout || "").match(/CERT_ERROR_[A-Z0-9_]+/)?.[0] ||
      (rc.error ? "TOOL" : "EXIT_" + String(rc.status));
    throw new Error(`WINDOWS_CERT_${mode.toUpperCase()}_FAILED_${reason}`);
  }
}

function install(root) {
  if (process.platform === "win32") {
    windowsTrust("install", root);
  } else {
    requireThat(!macPresence(root) && !macTrustPresence(root), "MAC_CERT_ALREADY_PRESENT");
    sudo(["add-trusted-cert", "-d", "-r", "trustRoot", "-p", "ssl", "-k", MAC_STORE, root.der],
      "MAC_CERT_INSTALL_FAILED");
    requireThat(macPresence(root) && macTrustPresence(root), "MAC_CERT_INSTALL_NOT_OBSERVED");
  }
}

function cleanupTrust(root) {
  if (process.platform === "win32") {
    windowsTrust("cleanup", root);
    return;
  }
  if (macTrustPresence(root)) sudo(["remove-trusted-cert", "-d", root.der], "MAC_TRUST_REMOVE_FAILED");
  if (macPresence(root)) sudo(["delete-certificate", "-Z", root.sha256, MAC_STORE], "MAC_CERT_DELETE_FAILED");
  requireThat(!macPresence(root) && !macTrustPresence(root), "MAC_CERT_CLEANUP_NOT_OBSERVED");
}

function cleanup(context) {
  if (!fs.existsSync(context.state)) return;
  const info = fs.lstatSync(context.state);
  requireThat(info.isFile() && !info.isSymbolicLink() && info.size <= 8192,
    "UNSAFE_CLEANUP_STATE");
  const root = JSON.parse(fs.readFileSync(context.state, "utf8"));
  requireThat(root.platform === process.platform && root.head === HEAD &&
    root.dir === fs.realpathSync(root.dir) && path.dirname(root.dir) === context.temp &&
    /^keeper-electrum-tls-[A-Za-z0-9]+$/.test(path.basename(root.dir)) &&
    root.der === path.join(root.dir, "root.der") && fs.lstatSync(root.der).isFile(),
    "CLEANUP_STATE_BINDING_FAILED");
  const cert = identify(fs.readFileSync(root.der));
  requireThat(cert.sha1 === root.sha1 && cert.sha256 === root.sha256,
    "CLEANUP_FINGERPRINT_MISMATCH");
  cleanupTrust(root);
  fs.unlinkSync(context.state);
  fs.rmSync(root.dir, { recursive: true, force: true });
  console.log(JSON.stringify({ exact_fixture_root_removed: true, sha256: root.sha256 }));
}

function lockRows(lock) {
  return lock.split(/^\[\[package\]\]\s*$/m).slice(1).map(block => {
    const get = name => {
      const match = block.match(new RegExp(`^${name} = ("(?:[^"\\\\]|\\\\.)*")$`, "m"));
      return match ? JSON.parse(match[1]) : "";
    };
    return [get("name"), get("version"), get("source"), get("checksum")];
  });
}

function cargoEnv(temp) {
  const env = { ...process.env, CARGO_TARGET_DIR: path.join(temp, "target"),
    CARGO_NET_OFFLINE: "true", NO_PROXY: "localhost,127.0.0.1" };
  for (const key of ["SSL_CERT_FILE", "SSL_CERT_DIR", "CARGO_BUILD_TARGET", "RUSTFLAGS",
    "CARGO_ENCODED_RUSTFLAGS", "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER",
    "NODE_EXTRA_CA_CERTS", "KEEPER_TLS_OS_ROOT_CONTROL"]) delete env[key];
  return env;
}

function prepareCrate(context, fixture) {
  const testRoot = path.join(fixture.dir, "transport-fixture");
  const relative = ["src-tauri/transport-tests/Cargo.toml", "src-tauri/src/gtsr1x.der", "src-tauri/src/transport_trust.rs",
    ...DER_NAMES.map(name => `src-tauri/src/fixtures/withdrawn-public-roots/${name}`)];
  for (const name of relative) {
    const target = path.join(testRoot, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, sync("git", ["show", `${HEAD}:${name}`], "PINNED_RUST_SOURCE_MISSING",
      { encoding: "buffer" }), { flag: "wx", mode: 0o600 });
  }
  const manifest = path.join(testRoot, "src-tauri/transport-tests/Cargo.toml");
  const testLock = path.join(path.dirname(manifest), "Cargo.lock");
  const productionLock = path.join(context.checkout, "src-tauri/Cargo.lock");
  const pinned = new Set(lockRows(fs.readFileSync(productionLock, "utf8")).map(row => JSON.stringify(row)));
  requireThat(pinned.size > 100, "PRODUCTION_LOCK_UNPARSED");
  fs.copyFileSync(productionLock, testLock, fs.constants.COPYFILE_EXCL);
  const env = cargoEnv(testRoot);
  const metadata = sync("cargo", ["metadata", "--offline", "--format-version", "1",
    "--manifest-path", manifest], "OFFLINE_HARNESS_RESOLUTION_FAILED", { env });
  requireThat(JSON.parse(metadata).packages.length > 2, "OFFLINE_METADATA_UNEXPECTED");
  const resolved = lockRows(fs.readFileSync(testLock, "utf8"));
  requireThat(resolved.length > 2 && resolved.filter(row => row[0] === "keeper-transport-tests").length === 1 &&
    resolved.every(row => (row[0] === "keeper-transport-tests" && row[1] === "0.0.0" &&
      !row[2] && !row[3]) || (row[0] && row[1] && row[2] && row[3] &&
      pinned.has(JSON.stringify(row)))), "HARNESS_DEPENDENCY_DRIFT");
  return { manifest, env };
}

function cargoTest(args, env) {
  return new Promise((resolve, reject) => {
    let output = "";
    let done = false;
    const proc = spawn("cargo", args, { env, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    child = proc;
    const timer = setTimeout(() => {
      proc.kill();
      finish(new Error("NATIVE_TLS_TEST_TIMEOUT"));
    }, 8 * 60 * 1000);
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child = null;
      if (error) reject(error);
      else resolve(output);
    }
    proc.stdout.on("data", chunk => {
      output += chunk;
      if (output.length > BUFLIMIT) {
        proc.kill();
        finish(new Error("NATIVE_TLS_TEST_OUTPUT_LIMIT"));
      }
    });
    proc.once("error", () => finish(new Error("CARGO_START_FAILED")));
    proc.once("close", code => finish(code === 0 && !interrupted ? null : new Error("NATIVE_TLS_TEST_FAILED")));
  });
}

async function run(context, retireMac = false) {
  if (retireMac) requireSecretFreeMacJob();
  requireThat(!fs.existsSync(context.state), "PRIOR_FIXTURE_REQUIRES_CLEANUP");
  requireThat(sync("git", ["rev-parse", "HEAD"], "SOURCE_ID_UNAVAILABLE").trim() === HEAD &&
    sync("git", ["status", "--porcelain", "--untracked-files=no"], "SOURCE_STATUS_UNAVAILABLE").trim() === "",
    "EXACT_CLEAN_SOURCE_REQUIRED");
  requireThat(/^OpenSSL 3\./.test(sync("openssl", ["version"], "OPENSSL_UNAVAILABLE")), "OPENSSL_3_REQUIRED");
  const host = sync("rustc", ["-vV"], "RUST_HOST_UNAVAILABLE").match(/^host: (.+)$/m)?.[1].trim();
  requireThat(process.platform === "darwin" ? /^(aarch64|x86_64)-apple-darwin$/.test(host || "") :
    host === "x86_64-pc-windows-msvc", "NATIVE_RUST_HOST_REQUIRED");
  for (const key of ["TMPDIR", "TEMP", "TMP"]) process.env[key] = context.temp;
  const { certificates, server } = require(path.join(context.checkout, "scripts/tls-fixtures.cjs"));
  const fixture = certificates();
  const services = [];
  let journalWritten = false;
  let testPassed = false;
  let retirementRequired = false;
  try {
    const dir = fs.realpathSync(fixture.dir);
    const der = path.join(dir, "root.der");
    fs.writeFileSync(der, sync("openssl", ["x509", "-in", path.join(dir, "root.pem"), "-outform", "DER"],
      "ROOT_DER_CONVERSION_FAILED", { encoding: "buffer" }), { flag: "wx", mode: 0o600 });
    const root = { ...identify(fs.readFileSync(der)), dir, der, platform: process.platform, head: HEAD };
    if (process.platform === "win32") windowsTrust("absent", root);
    else requireThat(!macPresence(root) && !macTrustPresence(root), "MAC_CERT_ALREADY_PRESENT");
    const { manifest, env } = prepareCrate(context, fixture);
    const cases = [];
    for (const [name, accepted] of CASES) {
      const service = await server(fixture, name, socket => {
        socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"));
      });
      services.push(service);
      cases.push({ name, accepted, port: service.port });
    }
    cases.push({ ...cases[0], name: "valid-after" });
    requireThat(!interrupted, "NATIVE_TLS_TEST_INTERRUPTED");
    fs.writeFileSync(context.state, JSON.stringify(root), { flag: "wx", mode: 0o600 });
    journalWritten = true;
    install(root);
    const output = await cargoTest(["test", "--manifest-path", manifest, "--target", host,
      "--locked", "--offline", "--lib", TEST, "--", "--exact", "--ignored", "--nocapture"],
    { ...env, KEEPER_TLS_CASES: JSON.stringify(cases), KEEPER_TLS_ROOT: path.join(dir, "root.pem") });
    requireThat(/^test tests::loopback_verifies_chain_and_hostname \.\.\. ok\r?$/m.test(output) &&
      /^test result: ok\. 1 passed; 0 failed; 0 ignored;/m.test(output), "EXACT_NATIVE_TLS_RESULT_MISSING");
    const aliasTest = "tests::windows_alias_requires_the_exact_filtered_root";
    const resultAlias = await cargoTest(["test","--manifest-path",manifest,"--target",host,
      "--locked","--offline","--lib",aliasTest,"--","--exact"],env);
    requireThat(resultAlias.includes("test " + aliasTest + " ... ok") &&
      resultAlias.includes("test result: ok. 1 passed; 0 failed;"), "EQUIVALENT_ROOT_CHECK_FAILED");
    console.log("Equivalent GTS R1 and filtered trust checks passed");
    testPassed = true;
    console.log(JSON.stringify({ platform: process.platform, host, head: HEAD, test: TEST,
      passed: 1, default_os_root_positive_and_exclusive_app_bundle_negative: true,
      trust_cleanup: "PENDING" }));
  } finally {
    try {
      await Promise.all(services.map(service => service.close()));
    } finally {
      if (journalWritten) {
        try {
          cleanup(context);
        } catch (error) {
          if (!(retireMac && testPassed && !interrupted && error?.message === "MAC_TRUST_REMOVE_FAILED")) {
            throw error;
          }
          requireSecretFreeMacJob();
          retirementRequired = true;
          console.log(JSON.stringify({ exact_fixture_root_removed: false,
            observed_cleanup_error: "MAC_TRUST_REMOVE_FAILED",
            disposition: "RETIRE_SECRET_FREE_HOSTED_VM_WITHOUT_REUSE",
            test_pass_precondition: true }));
        }
      } else fixture.cleanup();
    }
  }
  requireThat(!interrupted, "NATIVE_TLS_TEST_INTERRUPTED");
  console.log(JSON.stringify({ platform: process.platform, host, head: HEAD, test: TEST,
    passed: 1, default_os_root_positive_and_exclusive_app_bundle_negative: true,
    trust_cleanup: retirementRequired ? "HOSTED_VM_RETIREMENT_REQUIRED" : "VERIFIED_REMOVED" }));
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    interrupted = true;
    if (child) child.kill();
  });
}

(async () => {
  const context = hosted();
  if (process.platform === "win32") {
    requireThat(process.platform === "win32" && path.isAbsolute(process.env.KEEPER_OPENSSL), "WINDOWS_OPENSSL_REQUIRED");
    process.env.PATH = path.dirname(process.env.KEEPER_OPENSSL) + path.delimiter + process.env.PATH;
  }
  if (process.argv[2] === "run" && process.argv.length === 3) await run(context);
  else if (process.argv[2] === "run-retire" && process.argv.length === 3) await run(context, true);
  else if (process.argv[2] === "cleanup" && process.argv.length === 3) cleanup(context);
  else throw new Error("EXPECTED_RUN_RUN_RETIRE_OR_CLEANUP");
})().catch(error => {
  const code = /^[A-Z][A-Z_0-9]+$/.test(error?.message || "") ? error.message : "HOSTED_NATIVE_TLS_STOPPED";
  console.error(code);
  process.exitCode = 1;
});
