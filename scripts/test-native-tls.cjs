const { certificates, server } = require("./tls-fixtures.cjs");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

(async () => {
  const fixture = certificates();
  const services = [];
  const rootDer = path.join(fixture.dir, "root.der");
  const incident = path.join(fixture.dir, "incident");
  fs.mkdirSync(incident);
  for (const name of fs
    .readdirSync("scripts/fixtures/incident-public-spki")
    .filter((file) => file.endsWith(".der"))) {
    const publicKey = path.join(fixture.dir, `${name}.pem`);
    fs.writeFileSync(
      publicKey,
      execFileSync("openssl", [
        "pkey",
        "-pubin",
        "-inform",
        "DER",
        "-in",
        path.join("scripts/fixtures/incident-public-spki", name),
        "-pubout",
      ]),
    );
    execFileSync("openssl", [
      "x509",
      "-new",
      "-force_pubkey",
      publicKey,
      "-CA",
      path.join(fixture.dir, "root.pem"),
      "-CAkey",
      path.join(fixture.dir, "root.key"),
      "-set_serial",
      "300",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-extfile",
      path.join(fixture.dir, "ext.cnf"),
      "-outform",
      "DER",
      "-out",
      path.join(incident, name),
    ]);
  }
  fs.writeFileSync(
    rootDer,
    execFileSync("openssl", [
      "x509",
      "-in",
      path.join(fixture.dir, "root.pem"),
      "-outform",
      "DER",
    ]),
  );
  try {
    const cases = [];
    for (const [name, accepted] of [
      ["valid", true],
      ["wronghost", false],
      ["expired", false],
      ["selfsigned", false],
      ["forged", false],
    ]) {
      const service = await server(fixture, name, (socket) => {
        socket.once("data", () =>
          socket.end(
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
          ),
        );
      });
      services.push(service);
      cases.push({ name, accepted, port: service.port });
    }
    const env = {
      ...process.env,
      KEEPER_TLS_CASES: JSON.stringify(cases),
      KEEPER_TLS_ROOT: path.join(fixture.dir, "root.pem"),
      KEEPER_TLS_ROOT_DER: rootDer,
      KEEPER_TLS_INCIDENT_DIR: incident,
      SSL_CERT_FILE: path.join(fixture.dir, "root.pem"),
      SSL_CERT_DIR: fixture.dir,
      NO_PROXY: "localhost,127.0.0.1",
    };
    fs.copyFileSync("src-tauri/Cargo.lock", "vendor/async-hwi/Cargo.lock");
    fs.copyFileSync(
      "src-tauri/Cargo.lock",
      "src-tauri/transport-tests/Cargo.lock",
    );
    let failed = false;
    for (const args of [
      [
        "test",
        "--manifest-path",
        "src-tauri/transport-tests/Cargo.toml",
        "--offline",
        "tests::",
        "--",
        "--include-ignored",
      ],
      [
        "test",
        "--manifest-path",
        "vendor/async-hwi/Cargo.toml",
        "--offline",
        "trust_tests::",
        "--",
        "--ignored",
      ],
    ]) {
      const code = await new Promise((resolve) => {
        const child = spawn("cargo", args, { env, stdio: "inherit" });
        child.once("exit", resolve);
        child.once("error", () => resolve(1));
      });
      if (code !== 0) failed = true;
    }
    if (failed)
      throw new Error("native TLS test command failed; inspect each result");
  } finally {
    for (const service of services) await service.close();
    fixture.cleanup();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
