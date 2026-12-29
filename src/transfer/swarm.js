import crypto from "node:crypto";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { DEFAULT_TOPIC_PREFIX, makeTopics, parseTopic } from "../protocol.js";

const LARGE_FILE_THRESHOLD_BYTES = 64 * 1024 * 1024; // 64 MiB
const LARGE_FILE_MIN_PIECE_BYTES = 1024 * 1024; // 1 MiB pieces for large files
const MIN_PIECE_BYTES = 1024;
const MAX_MANIFEST_PIECES = 262_144; // 256 GiB at 1 MiB pieces
const BLOCKED_SWARM_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata",
  "instance-data",
  "instance-data.ec2.internal",
]);

function isBlockedSwarmIp(rawIp) {
  const ip = String(rawIp || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!ip) return true;
  if (ip.startsWith("::ffff:")) {
    return isBlockedSwarmIp(ip.slice("::ffff:".length));
  }
  const v = net.isIP(ip);
  if (v === 4) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8 unspecified
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud IMDS
    if (a >= 224) return true; // multicast (224.0.0.0/4) & reserved/broadcast (240.0.0.0/4)
    return false;
  }
  if (v === 6) {
    if (ip === "::" || ip === "0:0:0:0:0:0:0:0") return true; // unspecified
    if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true; // fe80::/10 link-local
    if (ip.startsWith("ff")) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

/**
 * Validate a peer-announced HTTP(S) target before fetching swarm pieces to prevent SSRF
 * (e.g. cloud metadata 169.254.169.254, non-HTTP schemes, authority injection, or link-local targets).
 */
export async function validateSwarmPeerTarget(peer) {
  const proto = String(peer?.proto || "http").trim().toLowerCase();
  if (proto !== "http" && proto !== "https") {
    throw new Error(`Rejected swarm peer protocol "${proto}"`);
  }
  const rawHost = String(peer?.host || "").trim();
  const host = rawHost.replace(/^\[|\]$/g, "");
  if (!host || /[\s/@?#\\]/.test(host) || /[\x00-\x1f\x7f]/.test(host)) {
    throw new Error(`Rejected invalid swarm peer host "${rawHost}"`);
  }
  const port = Number(peer?.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Rejected invalid swarm peer port "${peer?.port}"`);
  }
  const lowerHost = host.toLowerCase();
  if (BLOCKED_SWARM_HOSTNAMES.has(lowerHost)) {
    throw new Error(`Rejected blocked swarm peer hostname "${host}"`);
  }
  if (net.isIP(host)) {
    if (isBlockedSwarmIp(host)) {
      throw new Error(`Rejected blocked swarm peer IP "${host}"`);
    }
  } else {
    let records;
    try {
      records = await dns.lookup(host, { all: true });
    } catch (err) {
      throw new Error(`Could not resolve swarm peer host "${host}": ${err.message}`);
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error(`Swarm peer host "${host}" resolved to no addresses`);
    }
    for (const rec of records) {
      if (isBlockedSwarmIp(rec.address)) {
        throw new Error(`Rejected swarm peer host "${host}" resolving to blocked IP "${rec.address}"`);
      }
    }
  }
  const formattedHost = net.isIP(host) === 6 ? `[${host}]` : host;
  return { proto, host: formattedHost, port };
}

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".py": "text/x-python",
  ".rs": "text/x-rust",
  ".go": "text/x-go",
  ".sh": "text/x-shellscript",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".bin": "application/octet-stream",
};

export function guessMimeType(filename) {
  const ext = path.extname(String(filename || "")).toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Compute deterministic 40-hex content-addressed infohash for a file manifest.
 */
export function computeInfohash({ name, size, piece_size, piece_hashes }) {
  const canonical = JSON.stringify({ name, size, piece_size, piece_hashes });
  return sha256Hex(Buffer.from(canonical, "utf8")).slice(0, 40);
}

/**
 * True when `manifest` is well-formed and its contents hash to `infohash`.
 * Manifests arrive from peers, and the infohash is also used as a directory name.
 */
export function isManifestForInfohash(manifest, infohash) {
  if (!manifest || typeof manifest !== "object" || typeof infohash !== "string") return false;
  const { name, size, piece_size, piece_count, piece_hashes } = manifest;
  return (
    manifest.infohash === infohash &&
    typeof name === "string" &&
    !["", ".", ".."].includes(name) &&
    path.basename(name) === name &&
    Number.isSafeInteger(size) &&
    size >= 0 &&
    Number.isSafeInteger(piece_size) &&
    piece_size >= MIN_PIECE_BYTES &&
    piece_count === Math.max(1, Math.ceil(size / piece_size)) &&
    piece_count <= MAX_MANIFEST_PIECES &&
    Array.isArray(piece_hashes) &&
    piece_hashes.length === piece_count &&
    piece_hashes.every((h) => typeof h === "string" && /^[a-f0-9]{64}$/.test(h)) &&
    computeInfohash(manifest) === infohash
  );
}

export function buildSwarmUri(manifest) {
  const q = new URLSearchParams({
    name: manifest.name,
    size: String(manifest.size),
    pieces: String(manifest.piece_count),
  });
  return `agentswarm://${manifest.infohash}?${q.toString()}`;
}

/**
 * Local Content-Addressed P2P Swarm (BitTorrent-style piece transfer)
 * using MQTTS as the encrypted tracker / peer discovery plane and direct
 * out-of-band HTTP piece servers for bulk SHA-256-verified chunk transfer.
 */
export class LocalSwarm extends EventEmitter {
  /**
   * @param {object} options
   * @param {import("../mqtt/client.js").MqttClient} options.mqtt
   * @param {string} options.agentId
   * @param {string} [options.topicPrefix]
   * @param {string} options.storageDir
   * @param {string} [options.bindHost="127.0.0.1"]
   * @param {string} [options.announceHost="127.0.0.1"]
   * @param {number} [options.port=0]
   * @param {number} [options.pieceSize=262144]
   * @param {number} [options.concurrency=4]
   * @param {string} [options.token=""]
   * @param {boolean} [options.autoSeed=false]
   * @param {(agentId: string) => boolean} [options.isPeerOnline]
   * @param {any} [options.logger]
   */
  constructor(options) {
    super();
    this.mqtt = options.mqtt;
    this.agentId = options.agentId;
    this.topicPrefix = options.topicPrefix ?? DEFAULT_TOPIC_PREFIX;
    this.topics = makeTopics(this.topicPrefix);
    this.storageDir = path.resolve(options.storageDir);
    this.sharedBlobsDir =
      options.sharedBlobsDir === false
        ? null
        : path.resolve(options.sharedBlobsDir || path.join(path.dirname(this.storageDir), "_blobs"));
    this.bindHost = options.bindHost ?? "127.0.0.1";
    this.announceHost = options.announceHost ?? this.bindHost;
    this.requestedPort = options.port ?? 0;
    this.pieceSize = Math.max(MIN_PIECE_BYTES, options.pieceSize ?? 262_144);
    this.concurrency = Math.max(1, Math.min(16, options.concurrency ?? 4));
    this.token = options.token ?? "";
    this.autoSeed = options.autoSeed ?? false;
    this.isPeerOnline = options.isPeerOnline ?? (() => true);
    this.logger = options.logger ?? null;

    fs.mkdirSync(this.storageDir, { recursive: true });

    this.server = null;
    this.boundPort = 0;

    /** @type {Map<string, any>} infohash -> manifest */
    this.manifests = new Map();
    /** @type {Map<string, Map<string, any>>} infohash -> agentId -> peer record */
    this.peers = new Map();
    /** @type {Map<string, Set<number>>} infohash -> local verified piece indices */
    this.localPieces = new Map();
    /** @type {Set<string>} infohashes this node has announced on MQTT */
    this.announcedHashes = new Set();
    /** @type {Set<string>} infohashes whose full-file SHA-256 was verified locally */
    this.verifiedHashes = new Set();
    /** @type {Set<string>} in-flight auto-seed downloads */
    this._autoSeeding = new Set();

    // Optional fault injection hook for testing corruption recovery
    this._debugCorruptPiece = null;

    this._onMqttMessage = (evt) => this._handleMqttMessage(evt);
    this._loadLocalStore();
  }

  _itemDir(infohash) {
    return path.join(this.storageDir, infohash);
  }

  _piecePath(infohash, index) {
    return path.join(this.storageDir, infohash, "pieces", `${index}.bin`);
  }

  _sharedBlobPath(pieceSha256) {
    if (!this.sharedBlobsDir || !/^[a-f0-9]{64}$/.test(String(pieceSha256 || ""))) return null;
    return path.join(this.sharedBlobsDir, pieceSha256.slice(0, 2), `${pieceSha256}.bin`);
  }

  /**
   * Persist an immutable, SHA-256-verified piece atomically. When `sharedBlobsDir` is enabled,
   * stores a single read-only copy in `_blobs/<h[0..1]>/<h>.bin` and hardlinks `destPath` to it
   * so identical swarm files across agents on the same host share one inode (zero duplicate bytes).
   * Never mutates an existing file in place.
   */
  _persistPieceSync(destPath, bytes, pieceSha256) {
    const tmpDest = `${destPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    const blobPath = this._sharedBlobPath(pieceSha256);
    if (blobPath) {
      try {
        const blobDir = path.dirname(blobPath);
        fs.mkdirSync(blobDir, { recursive: true });
        if (!fs.existsSync(blobPath)) {
          const tmpBlob = `${blobPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
          fs.writeFileSync(tmpBlob, bytes, { mode: 0o444 });
          try {
            fs.linkSync(tmpBlob, blobPath);
          } catch (err) {
            if (err?.code !== "EEXIST") throw err;
          } finally {
            try {
              fs.unlinkSync(tmpBlob);
            } catch {}
          }
        }
        fs.linkSync(blobPath, tmpDest);
        fs.renameSync(tmpDest, destPath);
        return;
      } catch {
        try {
          fs.unlinkSync(tmpDest);
        } catch {}
        // Fall back to standalone atomic write on cross-device / unsupported filesystems
      }
    }
    fs.writeFileSync(tmpDest, bytes);
    fs.renameSync(tmpDest, destPath);
  }

  async _persistPieceAsync(destPath, bytes, pieceSha256) {
    this._persistPieceSync(destPath, bytes, pieceSha256);
  }

  _loadLocalStore() {
    if (!fs.existsSync(this.storageDir)) return;
    for (const entry of fs.readdirSync(this.storageDir)) {
      const mPath = path.join(this.storageDir, entry, "manifest.json");
      if (!fs.existsSync(mPath)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(mPath, "utf8"));
        if (!isManifestForInfohash(manifest, entry)) continue;
        this.manifests.set(manifest.infohash, manifest);
        const have = new Set();
        const pDir = path.join(this.storageDir, entry, "pieces");
        if (fs.existsSync(pDir)) {
          for (const f of fs.readdirSync(pDir)) {
            const match = /^(\d+)\.bin$/.exec(f);
            if (match) have.add(Number(match[1]));
          }
        }
        this.localPieces.set(manifest.infohash, have);
      } catch {
        // skip corrupt manifest dir
      }
    }
  }

  async start() {
    await this._startPieceServer();
    this.mqtt.on("message", this._onMqttMessage);
    await this.mqtt.subscribe(
      [this.topics.swarmMetaWildcard(), this.topics.allSwarmPeersSub()],
      1
    );

    // Re-announce any previously seeded local files (including retained manifest
    // if we hold all pieces, so broker restarts never orphan swarm files!)
    for (const [infohash, manifest] of this.manifests.entries()) {
      const have = this.localPieces.get(infohash);
      if (have && have.size > 0) {
        if (have.size >= manifest.piece_count) {
          await this.mqtt
            .publish(this.topics.swarmMeta(infohash), manifest, {
              qos: 1,
              retain: true,
            })
            .catch(() => {});
        }
        await this.announcePeer(infohash, have.size, manifest.piece_count).catch(() => {});
      }
    }

    return { host: this.announceHost, port: this.boundPort };
  }

  async stop() {
    this.mqtt.off("message", this._onMqttMessage);

    // Clear retained peer announcements so peers know we stopped seeding
    if (this.mqtt.connected) {
      for (const infohash of [...this.announcedHashes]) {
        try {
          await this.mqtt.publish(
            this.topics.swarmPeerPublish(infohash, this.agentId),
            Buffer.alloc(0),
            { qos: 1, retain: true }
          );
        } catch {
          // ignore during teardown
        }
      }
    }
    this.announcedHashes.clear();

    if (this.server) {
      this.server.closeAllConnections?.();
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
      this.boundPort = 0;
    }
  }

  _startPieceServer() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        if (this.token) {
          const supplied = req.headers["x-swarm-token"] || "";
          if (supplied !== this.token) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Invalid swarm token" }));
            return;
          }
        }

        const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
        if (url.pathname === "/swarm/health") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              agent: this.agentId,
              seeding_count: this.announcedHashes.size,
            })
          );
          return;
        }

        const haveMatch = /^\/swarm\/([a-f0-9]+)\/have$/.exec(url.pathname);
        if (haveMatch) {
          const infohash = haveMatch[1];
          const manifest = this.manifests.get(infohash);
          const have = this.localPieces.get(infohash);
          if (!manifest || !have) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              infohash,
              agent: this.agentId,
              pieces: [...have].sort((a, b) => a - b),
              total_pieces: manifest.piece_count,
              complete: have.size >= manifest.piece_count,
            })
          );
          return;
        }

        const pieceMatch = /^\/swarm\/([a-f0-9]+)\/piece\/(\d+)$/.exec(url.pathname);
        if (pieceMatch) {
          const infohash = pieceMatch[1];
          const index = Number(pieceMatch[2]);
          const pPath = this._piecePath(infohash, index);
          if (!fs.existsSync(pPath)) {
            res.writeHead(404);
            res.end();
            return;
          }
          let data = fs.readFileSync(pPath);
          if (this._debugCorruptPiece && this._debugCorruptPiece(infohash, index)) {
            data = Buffer.from(data);
            if (data.length > 0) data[0] ^= 0xff;
          }
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(data.length),
            "X-Swarm-Agent": this.agentId,
          });
          res.end(data);
          return;
        }

        res.writeHead(404);
        res.end();
      });

      this.server.once("error", reject);
      this.server.listen(this.requestedPort, this.bindHost, () => {
        const addr = this.server.address();
        this.boundPort = typeof addr === "object" && addr ? addr.port : this.requestedPort;
        this.logger?.info(
          `LocalSwarm piece server listening on http://${this.bindHost}:${this.boundPort} (announce=${this.announceHost})`
        );
        resolve();
      });
    });
  }

  _handleMqttMessage({ topic, payload }) {
    const parsed = parseTopic(topic, this.topicPrefix);
    if (!parsed) return;

    if (parsed.kind === "swarm_peer") {
      if (!payload || payload.length === 0) {
        this.peers.get(parsed.infohash)?.delete(parsed.topicSender);
        this.emit("peerUpdate", { infohash: parsed.infohash, agent: parsed.topicSender, removed: true });
        return;
      }
      try {
        const rec = JSON.parse(payload.toString("utf8"));
        let map = this.peers.get(parsed.infohash);
        if (!map) {
          map = new Map();
          this.peers.set(parsed.infohash, map);
        }
        map.set(parsed.topicSender, { ...rec, agent: parsed.topicSender });
        this.emit("peerUpdate", { infohash: parsed.infohash, peer: map.get(parsed.topicSender) });
        if (this.autoSeed && parsed.topicSender !== this.agentId) {
          this._maybeAutoSeed(parsed.infohash);
        }
      } catch {
        // ignore invalid json
      }
      return;
    }

    if (parsed.kind === "swarm_meta") {
      if (!payload || payload.length === 0) return;
      try {
        const manifest = JSON.parse(payload.toString("utf8"));
        if (!isManifestForInfohash(manifest, parsed.infohash)) {
          this.logger?.warn(`Ignoring swarm manifest that does not match its infohash (${parsed.infohash})`);
          return;
        }
        this.manifests.set(manifest.infohash, manifest);
        this.emit("manifest", manifest);
        if (this.autoSeed) {
          this._maybeAutoSeed(manifest.infohash);
        }
      } catch {
        // ignore
      }
    }
  }

  _maybeAutoSeed(infohash) {
    const manifest = this.manifests.get(infohash);
    if (!manifest) return;
    const have = this.localPieces.get(infohash);
    if (have && have.size >= manifest.piece_count) return;
    if (this._autoSeeding.has(infohash)) return;

    const activePeers = this.getActivePeers(infohash);
    if (activePeers.length === 0) return;

    this._autoSeeding.add(infohash);
    this.download(infohash, { reseed: true })
      .then(() => {
        this.logger?.info(`Seedbox mirrored ${manifest.name} (${infohash.slice(0, 10)}…)`);
      })
      .catch((err) => {
        this.logger?.warn(`Seedbox mirror failed for ${infohash.slice(0, 10)}: ${err.message}`);
      })
      .finally(() => {
        this._autoSeeding.delete(infohash);
      });
  }

  _resolvePieceSize(size, explicitPieceSize) {
    if (explicitPieceSize !== undefined && explicitPieceSize !== null) {
      return Math.max(MIN_PIECE_BYTES, explicitPieceSize);
    }
    if (size > LARGE_FILE_THRESHOLD_BYTES) {
      return Math.max(this.pieceSize, LARGE_FILE_MIN_PIECE_BYTES);
    }
    return Math.max(MIN_PIECE_BYTES, this.pieceSize);
  }

  /**
   * Seed a local file into the P2P swarm and announce manifest + peer over MQTTS.
   * Streams directly from disk in piece-sized chunks so large files (up to 1+ GiB)
   * never require loading the entire file into RAM.
   * @param {string} filePath
   * @param {{ name?: string, mime?: string, room?: string, pieceSize?: number }} [opts]
   */
  async seedFile(filePath, opts = {}) {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`File not found: ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`Not a regular file: ${resolved}`);
    }
    const name = path.basename(String(opts.name || path.basename(resolved) || "attachment.bin"));
    const mime = opts.mime || guessMimeType(name);
    const size = stat.size;
    const pSize = this._resolvePieceSize(size, opts.pieceSize);

    const stagingDir = path.join(
      this.storageDir,
      `.staging-${crypto.randomBytes(8).toString("hex")}`
    );
    const stagingPiecesDir = path.join(stagingDir, "pieces");
    await fs.promises.mkdir(stagingPiecesDir, { recursive: true });

    const pieceHashes = [];
    const wholeHasher = crypto.createHash("sha256");

    let fh = null;
    try {
      if (size === 0) {
        const empty = Buffer.alloc(0);
        const h = sha256Hex(empty);
        pieceHashes.push(h);
        await this._persistPieceAsync(path.join(stagingPiecesDir, "0.bin"), empty, h);
      } else {
        fh = await fs.promises.open(resolved, "r");
        const buf = Buffer.allocUnsafe(pSize);
        let offset = 0;
        let pieceIndex = 0;
        while (offset < size) {
          const toRead = Math.min(pSize, size - offset);
          let filled = 0;
          while (filled < toRead) {
            const { bytesRead } = await fh.read(buf, filled, toRead - filled, offset + filled);
            if (bytesRead === 0) break;
            filled += bytesRead;
          }
          const slice = buf.subarray(0, filled);
          wholeHasher.update(slice);
          const h = sha256Hex(slice);
          pieceHashes.push(h);
          await this._persistPieceAsync(path.join(stagingPiecesDir, `${pieceIndex}.bin`), slice, h);
          offset += filled;
          pieceIndex++;
          if (filled === 0) break;
        }
        await fh.close();
        fh = null;
      }

      const fileSha256 = wholeHasher.digest("hex");
      const infohash = computeInfohash({
        name,
        size,
        piece_size: pSize,
        piece_hashes: pieceHashes,
      });

      const manifest = {
        infohash,
        uri: "",
        name,
        mime,
        size,
        file_sha256: fileSha256,
        piece_size: pSize,
        piece_count: pieceHashes.length,
        piece_hashes: pieceHashes,
        room: opts.room || null,
        created_by: this.agentId,
        ts: new Date().toISOString(),
      };
      manifest.uri = buildSwarmUri(manifest);

      const itemDir = this._itemDir(infohash);
      const piecesDir = path.join(itemDir, "pieces");
      if (!fs.existsSync(itemDir)) {
        await fs.promises.rename(stagingDir, itemDir);
      } else {
        await fs.promises.mkdir(piecesDir, { recursive: true });
        for (let i = 0; i < pieceHashes.length; i++) {
          const destPiece = this._piecePath(infohash, i);
          if (!fs.existsSync(destPiece)) {
            await fs.promises.rename(path.join(stagingPiecesDir, `${i}.bin`), destPiece);
          }
        }
        await fs.promises.rm(stagingDir, { recursive: true, force: true });
      }
      await fs.promises.writeFile(
        path.join(itemDir, "manifest.json"),
        JSON.stringify(manifest, null, 2)
      );

      this.manifests.set(infohash, manifest);
      const haveSet = new Set(Array.from({ length: manifest.piece_count }, (_, i) => i));
      this.localPieces.set(infohash, haveSet);

      await this.mqtt.publish(this.topics.swarmMeta(infohash), manifest, {
        qos: 1,
        retain: true,
      });
      await this.announcePeer(infohash, manifest.piece_count, manifest.piece_count);

      return {
        manifest,
        attachment: this.toAttachmentDescriptor(manifest),
      };
    } catch (err) {
      if (fh) await fh.close().catch(() => {});
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  /**
   * Seed an in-memory Buffer into the content-addressed swarm store.
   * @param {Buffer} buffer
   * @param {{ name: string, mime?: string, room?: string, pieceSize?: number }} opts
   */
  async seedBuffer(buffer, opts) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const name = path.basename(String(opts.name || "attachment.bin"));
    const mime = opts.mime || guessMimeType(name);
    const size = buf.length;
    const pSize = this._resolvePieceSize(size, opts.pieceSize);
    const pieceCount = Math.max(1, Math.ceil(size / pSize));

    const pieces = [];
    const pieceHashes = [];
    for (let i = 0; i < pieceCount; i++) {
      const slice = buf.subarray(i * pSize, Math.min(size, (i + 1) * pSize));
      pieces.push(slice);
      pieceHashes.push(sha256Hex(slice));
    }

    const fileSha256 = sha256Hex(buf);
    const infohash = computeInfohash({
      name,
      size,
      piece_size: pSize,
      piece_hashes: pieceHashes,
    });

    const manifest = {
      infohash,
      uri: "",
      name,
      mime,
      size,
      file_sha256: fileSha256,
      piece_size: pSize,
      piece_count: pieceCount,
      piece_hashes: pieceHashes,
      room: opts.room || null,
      created_by: this.agentId,
      ts: new Date().toISOString(),
    };
    manifest.uri = buildSwarmUri(manifest);

    // Persist pieces + manifest on disk
    const itemDir = this._itemDir(infohash);
    const piecesDir = path.join(itemDir, "pieces");
    fs.mkdirSync(piecesDir, { recursive: true });
    for (let i = 0; i < pieces.length; i++) {
      this._persistPieceSync(this._piecePath(infohash, i), pieces[i], pieceHashes[i]);
    }
    fs.writeFileSync(path.join(itemDir, "manifest.json"), JSON.stringify(manifest, null, 2));

    this.manifests.set(infohash, manifest);
    const haveSet = new Set(Array.from({ length: pieceCount }, (_, i) => i));
    this.localPieces.set(infohash, haveSet);

    // Publish manifest (retained) and peer announce (retained) over MQTTS
    await this.mqtt.publish(this.topics.swarmMeta(infohash), manifest, {
      qos: 1,
      retain: true,
    });
    await this.announcePeer(infohash, pieceCount, pieceCount);

    return {
      manifest,
      attachment: this.toAttachmentDescriptor(manifest),
    };
  }

  toAttachmentDescriptor(manifest) {
    return {
      kind: "swarm",
      infohash: manifest.infohash,
      uri: manifest.uri || buildSwarmUri(manifest),
      name: manifest.name,
      mime: manifest.mime,
      size: manifest.size,
      file_sha256: manifest.file_sha256,
      piece_size: manifest.piece_size,
      piece_count: manifest.piece_count,
      created_by: manifest.created_by,
    };
  }

  async announcePeer(infohash, haveCount, totalPieces) {
    const rec = {
      agent: this.agentId,
      host: this.announceHost,
      port: this.boundPort,
      proto: "http",
      have_count: haveCount,
      total_pieces: totalPieces,
      complete: haveCount >= totalPieces,
      ts: new Date().toISOString(),
    };
    await this.mqtt.publish(
      this.topics.swarmPeerPublish(infohash, this.agentId),
      rec,
      { qos: 1, retain: true }
    );
    this.announcedHashes.add(infohash);
    let map = this.peers.get(infohash);
    if (!map) {
      map = new Map();
      this.peers.set(infohash, map);
    }
    map.set(this.agentId, rec);
    return rec;
  }

  /**
   * Return currently online peers (excluding self) that hold pieces for `infohash`.
   */
  getActivePeers(infohash, { includeSelf = false } = {}) {
    const map = this.peers.get(infohash);
    if (!map) return [];
    const list = [];
    for (const [agent, rec] of map.entries()) {
      if (!includeSelf && agent === this.agentId) continue;
      if (!rec.host || !rec.port) continue;
      if (!this.isPeerOnline(agent)) continue;
      list.push(rec);
    }
    // Prefer complete seeders first
    return list.sort((a, b) => Number(b.complete) - Number(a.complete));
  }

  /**
   * Check whether this node already has all verified pieces locally.
   */
  hasComplete(infohash) {
    const m = this.manifests.get(infohash);
    const have = this.localPieces.get(infohash);
    return Boolean(m && have && have.size >= m.piece_count);
  }

  /**
   * Stream a byte range `[start, end]` (inclusive) directly from locally verified
   * pieces without buffering the entire file in RAM.
   * @param {string} infohash
   * @param {{ start?: number, end?: number }} [range]
   */
  createReadStream(infohash, range = {}) {
    const hash = String(infohash || "").trim().toLowerCase();
    const manifest = this.manifests.get(hash);
    if (!manifest || !this.hasComplete(hash)) {
      throw new Error(`Swarm item ${hash} is not complete locally`);
    }
    const totalSize = Number(manifest.size || 0);
    if (totalSize === 0) {
      return Readable.from([]);
    }
    const start = Math.max(0, Number(range.start ?? 0));
    const end = Math.min(totalSize - 1, Number(range.end ?? totalSize - 1));
    if (start > end || start >= totalSize) {
      return Readable.from([]);
    }
    const pieceSize = manifest.piece_size;
    const startPiece = Math.floor(start / pieceSize);
    const endPiece = Math.floor(end / pieceSize);
    const swarm = this;

    async function* generatePieces() {
      for (let i = startPiece; i <= endPiece; i++) {
        const pieceBuf = await fs.promises.readFile(swarm._piecePath(hash, i));
        const pieceStartOffset = i * pieceSize;
        const sliceStart = i === startPiece ? start - pieceStartOffset : 0;
        const sliceEnd =
          i === endPiece
            ? Math.min(pieceBuf.length, end - pieceStartOffset + 1)
            : pieceBuf.length;
        if (sliceEnd > sliceStart) {
          yield sliceStart === 0 && sliceEnd === pieceBuf.length
            ? pieceBuf
            : pieceBuf.subarray(sliceStart, sliceEnd);
        }
      }
    }

    return Readable.from(generatePieces());
  }

  /**
   * Stream-verify whole-file SHA-256 across locally stored pieces without
   * buffering the whole file in RAM.
   */
  async _verifyLocalSha256(hash, manifest) {
    if (!manifest.file_sha256) return;
    const hasher = crypto.createHash("sha256");
    for (let i = 0; i < manifest.piece_count; i++) {
      const pieceBuf = await fs.promises.readFile(this._piecePath(hash, i));
      hasher.update(pieceBuf);
    }
    if (hasher.digest("hex") !== manifest.file_sha256) {
      throw new Error(`Whole-file SHA-256 verification failed for ${manifest.name}`);
    }
  }

  /**
   * Stream locally stored pieces sequentially to an output file on disk.
   */
  async _writeLocalPiecesToFile(hash, manifest, targetPath) {
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    const ws = fs.createWriteStream(targetPath);
    try {
      for (let i = 0; i < manifest.piece_count; i++) {
        const pieceBuf = await fs.promises.readFile(this._piecePath(hash, i));
        if (pieceBuf.length > 0 && !ws.write(pieceBuf)) {
          await new Promise((resolve, reject) => {
            const onDrain = () => {
              ws.off("error", onErr);
              resolve();
            };
            const onErr = (err) => {
              ws.off("drain", onDrain);
              reject(err);
            };
            ws.once("drain", onDrain);
            ws.once("error", onErr);
          });
        }
      }
      await new Promise((resolve, reject) => {
        ws.once("error", reject);
        ws.end(resolve);
      });
    } catch (err) {
      ws.destroy();
      await fs.promises.unlink(targetPath).catch(() => {});
      throw err;
    }
  }

  /**
   * Read the reassembled Buffer from locally verified pieces.
   */
  readLocalBuffer(infohash) {
    const manifest = this.manifests.get(infohash);
    if (!manifest || !this.hasComplete(infohash)) {
      throw new Error(`Swarm item ${infohash} is not complete locally`);
    }
    const chunks = [];
    for (let i = 0; i < manifest.piece_count; i++) {
      chunks.push(fs.readFileSync(this._piecePath(infohash, i)));
    }
    return Buffer.concat(chunks, manifest.size);
  }

  /**
   * Read an exact byte slice `[offset, offset + length)` directly from locally verified pieces
   * without loading the entire file into RAM (O(requested slice) memory & I/O).
   */
  readLocalSlice(infohash, offset = 0, length = 0) {
    const hash = String(infohash || "").trim().toLowerCase();
    const manifest = this.manifests.get(hash);
    if (!manifest || !this.hasComplete(hash)) {
      throw new Error(`Swarm item ${hash} is not complete locally`);
    }
    const total = Number(manifest.size || 0);
    const start = Math.max(0, Math.min(Number(offset) || 0, total));
    const end = Math.max(start, Math.min(start + Math.max(0, Number(length) || 0), total));
    if (start >= end || manifest.piece_count === 0) {
      return Buffer.alloc(0);
    }
    const pieceSize = Number(manifest.piece_size);
    const firstPiece = Math.floor(start / pieceSize);
    const lastPiece = Math.min(manifest.piece_count - 1, Math.floor((end - 1) / pieceSize));
    const parts = [];
    for (let p = firstPiece; p <= lastPiece; p++) {
      const pieceStart = p * pieceSize;
      const pieceBuf = fs.readFileSync(this._piecePath(hash, p));
      const sliceStart = Math.max(0, start - pieceStart);
      const sliceEnd = Math.min(pieceBuf.length, end - pieceStart);
      if (sliceEnd > sliceStart) {
        parts.push(pieceBuf.subarray(sliceStart, sliceEnd));
      }
    }
    return Buffer.concat(parts, end - start);
  }

  /**
   * Download all missing pieces for `infohash` in parallel across active peers,
   * verifying every piece's SHA-256 hash and failing over cleanly on corruption/disconnect.
   *
   * @param {string} infohash
   * @param {{ outputPath?: string, reseed?: boolean, waitForManifestMs?: number }} [opts]
   */
  async download(infohash, opts = {}) {
    const hash = String(infohash || "").trim().toLowerCase();
    const reseed = opts.reseed ?? true;
    const waitMs = opts.waitForManifestMs ?? 2000;

    let manifest = this.manifests.get(hash);
    if (!manifest) {
      manifest = await this._waitForManifest(hash, waitMs);
    }
    if (!manifest) {
      throw new Error(`Swarm manifest not found for infohash "${hash}"`);
    }

    const itemDir = this._itemDir(hash);
    const piecesDir = path.join(itemDir, "pieces");
    fs.mkdirSync(piecesDir, { recursive: true });
    fs.writeFileSync(path.join(itemDir, "manifest.json"), JSON.stringify(manifest, null, 2));

    let have = this.localPieces.get(hash);
    if (!have) {
      have = new Set();
      this.localPieces.set(hash, have);
    }

    const missing = [];
    for (let i = 0; i < manifest.piece_count; i++) {
      if (!have.has(i) || !fs.existsSync(this._piecePath(hash, i))) {
        missing.push(i);
      }
    }

    const peerStats = {};
    let corruptedRetries = 0;

    if (missing.length > 0) {
      const peers = this.getActivePeers(hash, { includeSelf: false });
      if (peers.length === 0) {
        throw new Error(
          `No online peers seeding "${manifest.name}" (${hash.slice(0, 10)}…).`
        );
      }

      // Track piece download queue and run parallel workers across peers
      const queue = [...missing];
      let rrCursor = 0;

      const worker = async () => {
        while (queue.length > 0) {
          const pieceIndex = queue.shift();
          const expectedHash = manifest.piece_hashes[pieceIndex];
          const startPeerIdx = rrCursor++ % peers.length;
          let fetched = false;
          let lastErr = null;

          for (let attempt = 0; attempt < peers.length; attempt++) {
            const peer = peers[(startPeerIdx + attempt) % peers.length];
            try {
              const bytes = await this._fetchPieceFromPeer(peer, hash, pieceIndex);
              const actualHash = sha256Hex(bytes);
              if (actualHash !== expectedHash) {
                corruptedRetries++;
                lastErr = new Error(
                  `SHA-256 mismatch on piece ${pieceIndex} from peer "${peer.agent}"`
                );
                this.logger?.warn(lastErr.message);
                continue; // Failover to next peer!
              }
              this._persistPieceSync(this._piecePath(hash, pieceIndex), bytes, actualHash);
              have.add(pieceIndex);
              peerStats[peer.agent] = (peerStats[peer.agent] || 0) + 1;
              fetched = true;
              this.emit("progress", {
                infohash: hash,
                piece: pieceIndex,
                have_count: have.size,
                total_pieces: manifest.piece_count,
                peer: peer.agent,
              });
              break;
            } catch (err) {
              lastErr = err;
            }
          }

          if (!fetched) {
            throw lastErr || new Error(`Failed to fetch piece ${pieceIndex} from any peer`);
          }
        }
      };

      const workerCount = Math.min(this.concurrency, queue.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }

    // Verify whole-file SHA-256 piece-by-piece once per local copy (zero full-file RAM buffer;
    // skips redundant full-file re-hashing on subsequent paginated slice reads)
    if (missing.length > 0 || !this.verifiedHashes.has(hash)) {
      await this._verifyLocalSha256(hash, manifest);
      this.verifiedHashes.add(hash);
    }

    let savedPath = null;
    if (opts.outputPath) {
      const targetPath = path.resolve(opts.outputPath);
      await this._writeLocalPiecesToFile(hash, manifest, targetPath);
      savedPath = targetPath;
    }

    const fullBuffer = opts.returnBuffer ? this.readLocalBuffer(hash) : undefined;

    if (reseed && (missing.length > 0 || !this.announcedHashes.has(hash))) {
      await this.announcePeer(hash, manifest.piece_count, manifest.piece_count).catch(() => {});
    }

    return {
      ok: true,
      infohash: hash,
      name: manifest.name,
      mime: manifest.mime,
      size: manifest.size,
      piece_count: manifest.piece_count,
      verified_sha256: manifest.file_sha256,
      saved_path: savedPath,
      pieces_from_peers: peerStats,
      corrupted_piece_retries: corruptedRetries,
      reseeding: reseed,
      buffer: fullBuffer,
    };
  }

  _waitForManifest(infohash, timeoutMs) {
    return new Promise((resolve) => {
      if (this.manifests.has(infohash)) return resolve(this.manifests.get(infohash));
      const onMeta = (m) => {
        if (m.infohash === infohash) {
          clearTimeout(timer);
          this.off("manifest", onMeta);
          resolve(m);
        }
      };
      const timer = setTimeout(() => {
        this.off("manifest", onMeta);
        resolve(this.manifests.get(infohash) || null);
      }, timeoutMs);
      this.on("manifest", onMeta);
    });
  }

  async _fetchPieceFromPeer(peer, infohash, pieceIndex) {
    if (typeof infohash !== "string" || !/^[a-f0-9]{40}$/.test(infohash)) {
      throw new Error(`Invalid swarm infohash "${infohash}"`);
    }
    if (!Number.isInteger(pieceIndex) || pieceIndex < 0) {
      throw new Error(`Invalid swarm piece index "${pieceIndex}"`);
    }
    const { proto, host, port } = await validateSwarmPeerTarget(peer);
    const url = `${proto}://${host}:${port}/swarm/${infohash}/piece/${pieceIndex}`;
    const headers = {};
    if (this.token) headers["X-Swarm-Token"] = this.token;
    const res = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
      throw new Error(`Peer ${peer.agent} returned HTTP ${res.status} for piece ${pieceIndex}`);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  /**
   * List all known swarm files with peer counts and local completion status.
   */
  listFiles({ room = null } = {}) {
    const out = [];
    for (const [infohash, manifest] of this.manifests.entries()) {
      if (room && manifest.room && manifest.room !== room) continue;
      const activePeers = this.getActivePeers(infohash, { includeSelf: true });
      const have = this.localPieces.get(infohash);
      out.push({
        infohash,
        uri: manifest.uri || buildSwarmUri(manifest),
        name: manifest.name,
        mime: manifest.mime,
        size: manifest.size,
        piece_size: manifest.piece_size,
        piece_count: manifest.piece_count,
        file_sha256: manifest.file_sha256,
        room: manifest.room || null,
        created_by: manifest.created_by,
        ts: manifest.ts,
        local_pieces: have ? have.size : 0,
        local_complete: Boolean(have && have.size >= manifest.piece_count),
        seeders: activePeers.filter((p) => p.complete).map((p) => p.agent),
        peer_count: activePeers.length,
      });
    }
    return out.sort((a, b) => String(b.ts || "").localeCompare(String(a.ts || "")));
  }
}
