#!/usr/bin/env node
/**
 * Safe, SHA-256-verified hardlink deduplication for AgentChat LocalSwarm storage (`data/swarm/`).
 *
 * Moves/links every verified immutable piece (`<agent>/<infohash>/pieces/<idx>.bin`) to a single
 * read-only content-addressed blob under `data/swarm/_blobs/<sha256[0..1]>/<sha256>.bin` using
 * atomic `link` + `rename` swaps so running services never see partial reads and zero data is lost.
 *
 * Usage:
 *   node scripts/dedup-swarm.js --dry-run
 *   node scripts/dedup-swarm.js
 *   node scripts/dedup-swarm.js --swarm-dir /path/to/data/swarm
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isManifestForInfohash } from "../src/transfer/swarm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SWARM_DIR = path.resolve(__dirname, "..", "data", "swarm");

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(256 * 1024);
  try {
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

export function dedupSwarmDir(swarmDir, { dryRun = false } = {}) {
  const root = path.resolve(swarmDir);
  const blobsRoot = path.join(root, "_blobs");
  const stats = {
    swarmDir: root,
    dryRun,
    agentsScanned: 0,
    manifestsValid: 0,
    manifestsSkipped: 0,
    piecesScanned: 0,
    piecesAlreadyDeduped: 0,
    piecesLinked: 0,
    blobsCreated: 0,
    corruptSkipped: 0,
    bytesBeforeUniqueInodes: 0,
    bytesAfterUniqueInodes: 0,
    bytesReclaimed: 0,
    errors: [],
  };

  if (!fs.existsSync(root)) return stats;

  const seenInodesBefore = new Set();
  const seenInodesAfter = new Set();
  const dryRunUniqueBlobs = new Map(); // sha256 -> size

  for (const agentEntry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!agentEntry.isDirectory()) continue;
    if (agentEntry.name === "_blobs" || agentEntry.name.startsWith(".")) continue;
    stats.agentsScanned++;
    const agentDir = path.join(root, agentEntry.name);

    for (const itemEntry of fs.readdirSync(agentDir, { withFileTypes: true })) {
      if (!itemEntry.isDirectory() || itemEntry.name.startsWith(".")) continue;
      const infohash = itemEntry.name;
      const itemDir = path.join(agentDir, infohash);
      const manifestPath = path.join(itemDir, "manifest.json");
      if (!fs.existsSync(manifestPath)) continue;

      let manifest;
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      } catch {
        stats.manifestsSkipped++;
        continue;
      }
      if (!isManifestForInfohash(manifest, infohash)) {
        stats.manifestsSkipped++;
        continue;
      }
      stats.manifestsValid++;

      const piecesDir = path.join(itemDir, "pieces");
      if (!fs.existsSync(piecesDir)) continue;

      for (const pieceEntry of fs.readdirSync(piecesDir, { withFileTypes: true })) {
        if (!pieceEntry.isFile()) continue;
        const m = /^(\d+)\.bin$/.exec(pieceEntry.name);
        if (!m) continue;
        const idx = Number(m[1]);
        const expectedHash = manifest.piece_hashes[idx];
        if (!expectedHash) continue;

        const piecePath = path.join(piecesDir, pieceEntry.name);
        let st;
        try {
          st = fs.lstatSync(piecePath);
        } catch (err) {
          stats.errors.push(`stat ${piecePath}: ${err.message}`);
          continue;
        }
        if (!st.isFile() || st.isSymbolicLink()) continue;

        stats.piecesScanned++;
        const beforeKey = `${st.dev}:${st.ino}`;
        if (!seenInodesBefore.has(beforeKey)) {
          seenInodesBefore.add(beforeKey);
          stats.bytesBeforeUniqueInodes += st.size;
        }

        const actualHash = sha256File(piecePath);
        if (actualHash !== expectedHash) {
          stats.corruptSkipped++;
          stats.errors.push(`corrupt piece skipped (hash mismatch): ${piecePath}`);
          if (!seenInodesAfter.has(beforeKey)) {
            seenInodesAfter.add(beforeKey);
            stats.bytesAfterUniqueInodes += st.size;
          }
          continue;
        }

        const blobDir = path.join(blobsRoot, expectedHash.slice(0, 2));
        const blobPath = path.join(blobDir, `${expectedHash}.bin`);

        if (dryRun) {
          let existingBlob = null;
          try {
            existingBlob = fs.statSync(blobPath);
          } catch {}
          if (existingBlob && existingBlob.dev === st.dev && existingBlob.ino === st.ino) {
            stats.piecesAlreadyDeduped++;
          } else {
            stats.piecesLinked++;
            if (!existingBlob && !dryRunUniqueBlobs.has(expectedHash)) {
              stats.blobsCreated++;
            }
          }
          if (!dryRunUniqueBlobs.has(expectedHash)) {
            dryRunUniqueBlobs.set(expectedHash, st.size);
            stats.bytesAfterUniqueInodes += st.size;
          }
          continue;
        }

        try {
          fs.mkdirSync(blobDir, { recursive: true });
          let blobStat = null;
          try {
            blobStat = fs.statSync(blobPath);
          } catch {}

          if (blobStat) {
            if (blobStat.dev === st.dev && blobStat.ino === st.ino) {
              stats.piecesAlreadyDeduped++;
              const afterKey = `${blobStat.dev}:${blobStat.ino}`;
              if (!seenInodesAfter.has(afterKey)) {
                seenInodesAfter.add(afterKey);
                stats.bytesAfterUniqueInodes += blobStat.size;
              }
              continue;
            }
            // Verify existing canonical blob integrity before linking to it
            if (sha256File(blobPath) !== expectedHash) {
              stats.errors.push(`canonical blob hash mismatch, skipping: ${blobPath}`);
              continue;
            }
          } else {
            // Atomically populate canonical read-only blob from verified source piece
            const tmpBlob = `${blobPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
            fs.copyFileSync(piecePath, tmpBlob);
            if (sha256File(tmpBlob) !== expectedHash) {
              fs.unlinkSync(tmpBlob);
              stats.errors.push(`copy verification failed: ${piecePath}`);
              continue;
            }
            fs.chmodSync(tmpBlob, 0o444);
            try {
              fs.linkSync(tmpBlob, blobPath);
              stats.blobsCreated++;
            } catch (err) {
              if (err?.code !== "EEXIST") throw err;
            } finally {
              try {
                fs.unlinkSync(tmpBlob);
              } catch {}
            }
            blobStat = fs.statSync(blobPath);
          }

          // Atomically replace piecePath with a hardlink to the verified canonical blob
          const tmpLink = `${piecePath}.dedup.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
          fs.linkSync(blobPath, tmpLink);
          try {
            fs.renameSync(tmpLink, piecePath);
          } catch (err) {
            try {
              fs.unlinkSync(tmpLink);
            } catch {}
            throw err;
          }

          stats.piecesLinked++;
          const afterKey = `${blobStat.dev}:${blobStat.ino}`;
          if (!seenInodesAfter.has(afterKey)) {
            seenInodesAfter.add(afterKey);
            stats.bytesAfterUniqueInodes += blobStat.size;
          }
        } catch (err) {
          stats.errors.push(`dedup ${piecePath}: ${err.message}`);
          if (!seenInodesAfter.has(beforeKey)) {
            seenInodesAfter.add(beforeKey);
            stats.bytesAfterUniqueInodes += st.size;
          }
        }
      }
    }
  }

  stats.bytesReclaimed = Math.max(0, stats.bytesBeforeUniqueInodes - stats.bytesAfterUniqueInodes);
  return stats;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const dirIdx = args.indexOf("--swarm-dir");
  const swarmDir = dirIdx >= 0 && args[dirIdx + 1] ? args[dirIdx + 1] : DEFAULT_SWARM_DIR;
  const result = dedupSwarmDir(swarmDir, { dryRun });
  console.log(
    JSON.stringify(
      {
        ...result,
        before_mb: +(result.bytesBeforeUniqueInodes / 1048576).toFixed(2),
        after_mb: +(result.bytesAfterUniqueInodes / 1048576).toFixed(2),
        reclaimed_mb: +(result.bytesReclaimed / 1048576).toFixed(2),
      },
      null,
      2
    )
  );
  if (result.errors.length > 0) {
    process.exitCode = 1;
  }
}
