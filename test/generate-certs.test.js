import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../deploy/mosquitto/generate-certs.sh");

describe("deploy/mosquitto/generate-certs.sh", () => {
  let certsDir;

  beforeEach(() => {
    certsDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-certs-"));
  });
  afterEach(() => fs.rmSync(certsDir, { recursive: true, force: true }));

  const generate = (...args) => execFileSync("bash", [SCRIPT, certsDir, ...args], { stdio: "pipe" });
  const read = (name) => fs.readFileSync(path.join(certsDir, name), "utf8");

  it("keeps the CA and client certs when re-run, and reissues the server cert", () => {
    generate("old.example.com");
    const kept = ["ca.crt", "ca.key", "claude.crt", "claude.key", "human.crt", "human.key"];
    const before = kept.map(read);

    generate("new.example.com", "reviewer");
    assert.deepEqual(kept.map(read), before);

    const ca = new X509Certificate(read("ca.crt"));
    const server = new X509Certificate(read("server.crt"));
    assert.match(server.subjectAltName, /DNS:new\.example\.com/);
    assert.doesNotMatch(server.subjectAltName, /old\.example\.com/);
    for (const cert of [server, new X509Certificate(read("claude.crt")), new X509Certificate(read("reviewer.crt"))]) {
      assert.ok(cert.verify(ca.publicKey));
    }
  });

  it("reissues client certs when it has to create a new CA", () => {
    generate("localhost");
    fs.rmSync(path.join(certsDir, "ca.crt"));
    fs.rmSync(path.join(certsDir, "ca.key"));
    generate("localhost");
    const ca = new X509Certificate(read("ca.crt"));
    assert.ok(new X509Certificate(read("claude.crt")).verify(ca.publicKey));
  });

  it("stops instead of replacing a CA that is missing its key", () => {
    generate("localhost");
    const ca = read("ca.crt");
    fs.rmSync(path.join(certsDir, "ca.key"));
    assert.throws(() => generate("localhost"), /only one of ca\.crt and ca\.key/);
    assert.equal(read("ca.crt"), ca);
  });
});
