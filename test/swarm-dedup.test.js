import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EmbeddedMqttBroker } from "../src/broker/dev-broker.js";
import { MqttClient } from "../src/mqtt/client.js";
import { LocalSwarm, computeInfohash } from "../src/transfer/swarm.js";
import { dedupSwarmDir } from "../scripts/dedup-swarm.js";

describe("LocalSwarm shared _blobs hardlink deduplication", () => {
  let tmpDir;
  let broker;
  let mqttA;
  let mqttB;
  let swarmA;
  let swarmB;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-swarm-dedup-"));
    broker = new EmbeddedMqttBroker({ host: "127.0.0.1", port: 0, enforceAcl: false });
    const info = await broker.start();

    mqttA = new MqttClient({ url: info.url, clientId: "dedup-a", username: "a", password: "p" });
    mqttB = new MqttClient({ url: info.url, clientId: "dedup-b", username: "b", password: "p" });
    await Promise.all([mqttA.connect(), mqttB.connect()]);

    const swarmRoot = path.join(tmpDir, "swarm");
    swarmA = new LocalSwarm({
      mqtt: mqttA,
      agentId: "agent-a",
      storageDir: path.join(swarmRoot, "agent-a"),
      pieceSize: 4096,
    });
    swarmB = new LocalSwarm({
      mqtt: mqttB,
      agentId: "agent-b",
      storageDir: path.join(swarmRoot, "agent-b"),
      pieceSize: 4096,
    });
    await Promise.all([swarmA.start(), swarmB.start()]);
  });

  after(async () => {
    await Promise.allSettled([
      swarmA?.stop(),
      swarmB?.stop(),
      mqttA?.disconnect(),
      mqttB?.disconnect(),
      broker?.stop(),
    ]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("hardlinks newly seeded and downloaded swarm pieces to a single read-only _blobs inode", async () => {
    const payload = crypto.randomBytes(10_000);
    const { manifest } = await swarmA.seedBuffer(payload, { name: "shared.bin", mime: "application/octet-stream" });
    const dl = await swarmB.download(manifest.infohash, { reseed: true, returnBuffer: true });
    assert.equal(Buffer.compare(dl.buffer, payload), 0);

    for (let i = 0; i < manifest.piece_count; i++) {
      const pA = path.join(tmpDir, "swarm", "agent-a", manifest.infohash, "pieces", `${i}.bin`);
      const pB = path.join(tmpDir, "swarm", "agent-b", manifest.infohash, "pieces", `${i}.bin`);
      const h = manifest.piece_hashes[i];
      const blob = path.join(tmpDir, "swarm", "_blobs", h.slice(0, 2), `${h}.bin`);

      const stA = fs.statSync(pA);
      const stB = fs.statSync(pB);
      const stBlob = fs.statSync(blob);
      assert.equal(stA.ino, stBlob.ino, `piece ${i} in agent-a should share canonical _blobs inode`);
      assert.equal(stB.ino, stBlob.ino, `piece ${i} in agent-b should share canonical _blobs inode`);
      assert.ok(stBlob.nlink >= 3, "canonical blob should have >=3 hardlinks (blob + agent-a + agent-b)");
      assert.equal(stBlob.mode & 0o222, 0, "canonical blob must be read-only (0444)");
    }
  });

  it("dedupSwarmDir safely deduplicates pre-existing duplicate agent stores, stays idempotent, and skips corrupt pieces", () => {
    const legacyRoot = path.join(tmpDir, "legacy-swarm");
    const data = crypto.randomBytes(8192);
    const p0 = data.subarray(0, 4096);
    const p1 = data.subarray(4096);
    const h0 = crypto.createHash("sha256").update(p0).digest("hex");
    const h1 = crypto.createHash("sha256").update(p1).digest("hex");
    const infohash = computeInfohash({ name: "legacy.bin", size: data.length, piece_size: 4096, piece_hashes: [h0, h1] });
    const manifest = {
      infohash,
      name: "legacy.bin",
      size: data.length,
      piece_size: 4096,
      piece_count: 2,
      piece_hashes: [h0, h1],
    };

    for (const agent of ["archiver", "human", "codex"]) {
      const dir = path.join(legacyRoot, agent, infohash, "pieces");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(legacyRoot, agent, infohash, "manifest.json"), JSON.stringify(manifest));
      fs.writeFileSync(path.join(dir, "0.bin"), p0);
      // Corrupt piece 1 ONLY in codex to verify corrupt piece is skipped safely
      fs.writeFileSync(path.join(dir, "1.bin"), agent === "codex" ? Buffer.alloc(4096, 0xaa) : p1);
    }

    // 1. Dry run must not create _blobs or mutate inodes
    const dry = dedupSwarmDir(legacyRoot, { dryRun: true });
    assert.equal(dry.piecesScanned, 6);
    assert.equal(dry.corruptSkipped, 1);
    assert.equal(dry.blobsCreated, 2);
    assert.equal(fs.existsSync(path.join(legacyRoot, "_blobs")), false);
    assert.equal(dry.bytesReclaimed, 4096 * 3); // 3 duplicate verified pieces (2x p0 + 1x p1)

    // 2. Real run hardlinks all 5 valid pieces and leaves corrupt piece untouched
    const run1 = dedupSwarmDir(legacyRoot, { dryRun: false });
    assert.equal(run1.piecesLinked, 5);
    assert.equal(run1.corruptSkipped, 1);
    assert.equal(run1.blobsCreated, 2);
    assert.equal(run1.bytesReclaimed, 4096 * 3);

    const inoArch0 = fs.statSync(path.join(legacyRoot, "archiver", infohash, "pieces", "0.bin")).ino;
    const inoHuman0 = fs.statSync(path.join(legacyRoot, "human", infohash, "pieces", "0.bin")).ino;
    const inoCodex0 = fs.statSync(path.join(legacyRoot, "codex", infohash, "pieces", "0.bin")).ino;
    assert.equal(inoArch0, inoHuman0);
    assert.equal(inoArch0, inoCodex0);

    // 3. Second run is completely idempotent (0 newly linked, 5 already deduped)
    const run2 = dedupSwarmDir(legacyRoot, { dryRun: false });
    assert.equal(run2.piecesLinked, 0);
    assert.equal(run2.piecesAlreadyDeduped, 5);
    assert.equal(run2.corruptSkipped, 1);
    assert.equal(run2.bytesReclaimed, 0);
  });
});
