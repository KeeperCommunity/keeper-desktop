import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";

// Inspect each supported native graph, not merely an unused direct dependency.
// Platform CA-store acceptance remains a separate native release gate.
const targets = [
  "x86_64-unknown-linux-gnu",
  "x86_64-apple-darwin",
  "aarch64-apple-darwin",
  "x86_64-pc-windows-msvc",
];
const atLeast = (version, floor) => {
  // Conservative: prereleases need an explicit advisory-range review.
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const left = version.split(".").map(Number);
  const right = floor.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return true;
};
assert.equal(atLeast("0.103.15", "0.103.16"), false);
assert.equal(atLeast("0.103.16", "0.103.16"), true);
assert.equal(atLeast("0.104.0-alpha.1", "0.103.16"), false);
assert.equal(atLeast("0.104.0-alpha.8", "0.103.16"), false);

for (const target of targets) {
  const tree = execFileSync(
    "cargo",
    [
      "tree",
      "--manifest-path",
      "src-tauri/Cargo.toml",
      "--locked",
      "--target",
      target,
      "--prefix",
      "none",
      "-e",
      "normal,build",
    ],
    { encoding: "utf8" },
  );
  const versions = (name) =>
    [...tree.matchAll(new RegExp(`^${name} v([^ \n]+)`, "gm"))].map(
      (match) => match[1],
    );
  if (
    !versions("async-hwi").includes("0.0.27") ||
    !versions("reqwest").some((v) => v.startsWith("0.13."))
  ) {
    throw new Error(`${target}: updated Jade HTTP path is absent`);
  }
  for (const [name, floor] of [
    ["rustls-webpki", "0.103.16"],
    ["webpki-root-certs", "1.0.10"],
  ]) {
    if (
      versions(name).length === 0 ||
      versions(name).some((version) => !atLeast(version, floor))
    ) {
      throw new Error(`${target}: affected ${name} resolved`);
    }
  }
  if (
    versions("webpki-roots").some(
      (version) => version !== "0.26.11" && !atLeast(version, "1.0.10"),
    )
  ) {
    throw new Error(`${target}: affected bundled roots resolved`);
  }
  // 0.26.11 only reexports its 1.x parent; never treat the shim as a fix.
  if (
    versions("webpki-roots").includes("0.26.11") &&
    !versions("webpki-roots").some((v) => atLeast(v, "1.0.10"))
  ) {
    throw new Error(`${target}: compatibility shim has no fixed parent`);
  }
  if (!versions("native-tls").includes("0.2.18")) {
    throw new Error(
      `${target}: expected channel native TLS path changed; review trust sources`,
    );
  }
  console.log(
    `PASS ${target}: dependency floors; app-curated trust requires native acceptance`,
  );
}
