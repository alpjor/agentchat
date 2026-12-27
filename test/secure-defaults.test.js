import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { EmbeddedMqttBroker } from "../src/broker/dev-broker.js";
import { createLogger, loadConfig } from "../src/config.js";
import { isTrustedLocalRequest } from "../src/local-request.js";
import { StreamableHttpMcpHub } from "../src/mcp/http.js";
import { TOOL_DEFINITIONS } from "../src/mcp/tools.js";
import { AgentChatNode } from "../src/node.js";
import { computeInfohash, isManifestForInfohash, LocalSwarm } from "../src/transfer/swarm.js";
import { WebChatServer } from "../src/web/server.js";

const logger = createLogger("silent", "secure-defaults-test");

/** fetch() refuses to override Host, so use node:http. */
function request(url, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") })
      );
    });
    req.on("error", reject);
    req.end(body);
  });
}

const REMOTE_LIKE_HEADERS = {
  "cross-site Origin": { Origin: "https://evil.example" },
  "opaque Origin": { Origin: "null" },
  "rebound Host": { Host: "evil.example" },
  "proxied client": { "X-Forwarded-For": "203.0.113.9" },
  "cross-site fetch": { "Sec-Fetch-Site": "cross-site" },
};

describe("Secure defaults", () => {
  let tmpDir;
  let broker;
  let hub;
  let hubUrl;
  let humanNode;
  let web;
  let webUrl;
  let aclFile;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-secure-defaults-"));
    aclFile = path.join(tmpDir, "data", "agent-acl.json");
    broker = new EmbeddedMqttBroker({ host: "127.0.0.1", port: 0, logger });
    const { url: brokerUrl } = await broker.start();
    const base = { brokerUrl, dataDir: path.join(tmpDir, "data"), minPostIntervalMs: 0 };

    hub = new StreamableHttpMcpHub(loadConfig({ ...base, hubHost: "127.0.0.1", hubPort: 0 }), { logger });
    hubUrl = (await hub.start()).url;

    humanNode = new AgentChatNode(loadConfig({ ...base, agentId: "human", kind: "human" }), logger);
    await humanNode.connect();
    web = new WebChatServer(humanNode, {
      host: "127.0.0.1",
      port: 0,
      webAuthFile: path.join(tmpDir, "web-auth.json"),
      logger,
    });
    webUrl = (await web.start()).url;
  });

  after(async () => {
    await web?.stop();
    await humanNode?.disconnect();
    await hub?.stop();
    await broker?.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function rpc(method, params, headers = {}) {
    const res = await request(`${hubUrl}?agent=claude`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return res;
  }

  async function callTool(name, args) {
    const init = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    assert.equal(init.status, 200, init.text);
    const res = await rpc(
      "tools/call",
      { name, arguments: args },
      { "Mcp-Session-Id": init.headers["mcp-session-id"] }
    );
    assert.equal(res.status, 200, res.text);
    return res.text;
  }

  it("treats only loopback peers as local", () => {
    const from = (remoteAddress) =>
      isTrustedLocalRequest({ socket: { remoteAddress }, headers: { host: "localhost:3847" } });
    assert.equal(from("127.0.0.1"), true);
    assert.equal(from("::1"), true);
    assert.equal(from("::ffff:127.0.0.1"), true);
    assert.equal(from("192.168.1.20"), false);
    assert.equal(from("::ffff:192.168.1.20"), false);
    assert.equal(from(undefined), false);
  });

  it("tokenless Hub rejects other machines", () => {
    const url = new URL(`${hubUrl}?agent=claude`);
    const auth = (remoteAddress) =>
      hub._authorizeRequest({ socket: { remoteAddress }, headers: { host: "localhost:3847" } }, url, "claude");
    assert.equal(auth("127.0.0.1").ok, true);
    assert.equal(auth("192.168.1.20").status, 401);
  });

  it("staged tokens stay optional on localhost but are required from other machines", async () => {
    const tokensFile = path.join(tmpDir, "data", "hub-tokens.json");
    const url = new URL(`${hubUrl}?agent=claude`);
    const auth = (remoteAddress, headers = {}) =>
      hub._authorizeRequest(
        { socket: { remoteAddress }, headers: { host: "localhost:3847", ...headers } },
        url,
        "claude"
      );
    fs.writeFileSync(
      tokensFile,
      JSON.stringify({ mode: "staged", agents: { claude: { token: "claude-token", enforce: false } } })
    );
    try {
      assert.equal(auth("127.0.0.1").ok, true);
      assert.equal(auth("192.168.1.20").status, 401);
      assert.equal(auth("192.168.1.20", { authorization: "Bearer claude-token" }).ok, true);
      assert.equal(auth("127.0.0.1", { origin: "https://evil.example" }).status, 401);
    } finally {
      fs.rmSync(tokensFile);
    }
  });

  it("tokenless Hub and login-less Web UI accept direct localhost but reject proxied and cross-site requests", async () => {
    const watchUrl = `${new URL(hubUrl).origin}/watch?agent=claude&timeout=1`;
    assert.equal((await request(watchUrl)).status, 200);
    assert.equal((await request(`${webUrl}/api/state`)).status, 200);
    for (const [label, headers] of Object.entries(REMOTE_LIKE_HEADERS)) {
      assert.equal((await request(watchUrl, { headers })).status, 401, `hub: ${label}`);
      assert.equal((await rpc("initialize", {}, headers)).status, 401, `hub rpc: ${label}`);
      assert.equal((await request(`${webUrl}/api/state`, { headers })).status, 403, `web: ${label}`);
    }
  });

  it("Hub agents cannot read or write host files unless their ACL entry allows it", async () => {
    const secret = path.join(tmpDir, "secret.txt");
    fs.writeFileSync(secret, "top secret");
    const target = path.join(tmpDir, "written.txt");
    const { manifest } = await humanNode.shareBuffer(Buffer.from("payload"), { name: "p.txt", room: "general" });

    const read = () => callTool("chat_send_file", { room: "general", file_path: secret });
    const write = () => callTool("chat_download_file", { infohash: manifest.infohash, output_path: target });

    assert.match(await read(), /cannot access local host filesystem paths/);
    assert.match(await write(), /cannot access local host filesystem paths/);
    assert.equal(fs.existsSync(target), false);

    fs.writeFileSync(aclFile, JSON.stringify({ agents: { claude: { allow_host_paths: true } } }));
    assert.doesNotMatch(await read(), /cannot access local host filesystem paths/);
    await write();
    assert.equal(fs.readFileSync(target, "utf8"), "payload");
  });

  it("swarm ignores manifests that do not hash to their infohash, including path traversal", () => {
    const storageDir = path.join(tmpDir, "swarm-store");
    const swarm = new LocalSwarm({
      agentId: "victim",
      mqtt: new EventEmitter(),
      storageDir,
      logger,
    });
    const deliver = (topicHash, manifest) =>
      swarm._handleMqttMessage({
        topic: swarm.topics.swarmMeta(topicHash),
        payload: Buffer.from(JSON.stringify(manifest)),
      });
    const body = {
      name: "f.bin",
      size: 3,
      piece_size: 16384,
      piece_hashes: [crypto.createHash("sha256").update("abc").digest("hex")],
      piece_count: 1,
    };
    const infohash = computeInfohash(body);

    const swapped = { ...body, infohash, piece_hashes: ["0".repeat(64)] };
    deliver(infohash, swapped);
    deliver(infohash, { ...body, infohash: "../../escape" });
    deliver("a".repeat(40), { ...body, infohash });
    deliver(infohash, { ...body, infohash, piece_count: 0 });
    assert.equal(swarm.manifests.size, 0);

    deliver(infohash, { ...body, infohash });
    assert.deepEqual([...swarm.manifests.keys()], [infohash]);

    // A forged manifest cached by an older version is not loaded from disk either
    fs.mkdirSync(path.join(storageDir, infohash), { recursive: true });
    fs.writeFileSync(path.join(storageDir, infohash, "manifest.json"), JSON.stringify(swapped));
    const reloaded = new LocalSwarm({ agentId: "victim", mqtt: new EventEmitter(), storageDir, logger });
    assert.equal(reloaded.manifests.size, 0);
  });

  it("rejects malformed swarm manifests even when they hash correctly", () => {
    const hash = "a".repeat(64);
    const check = (overrides) => {
      const m = { name: "f.bin", size: 3000, piece_size: 1024, piece_count: 3, piece_hashes: [hash, hash, hash], ...overrides };
      m.infohash = computeInfohash(m);
      return isManifestForInfohash(m, m.infohash);
    };
    assert.equal(check({}), true);
    assert.equal(check({ size: 0, piece_count: 1, piece_hashes: [hash] }), true);

    const many = 262_145;
    const bad = {
      "zero piece_size": { piece_size: 0 },
      "tiny piece_size": { piece_size: 1, size: 3 },
      "negative size": { size: -1, piece_count: 1, piece_hashes: [hash] },
      "non-integer size": { size: 2999.5 },
      "string size": { size: "3000" },
      "piece_count inconsistent with size": { piece_count: 4, piece_hashes: [hash, hash, hash, hash] },
      "too many pieces": { size: many * 1024, piece_count: many, piece_hashes: Array(many).fill(hash) },
      "non-hex piece hash": { piece_hashes: [hash, hash, "z".repeat(64)] },
      "name with a path": { name: "../f.bin" },
      "dot-dot name": { name: ".." },
      "missing name": { name: undefined },
    };
    for (const [label, overrides] of Object.entries(bad)) assert.equal(check(overrides), false, label);
  });

  it("does not let agents switch off the loop guard", async () => {
    const tool = TOOL_DEFINITIONS.find((t) => t.name === "chat_send_message");
    assert.equal("bypass_loop_guard" in tool.inputSchema.properties, false);
    let out = "";
    for (let i = 0; i < 20 && !/loop_guard/.test(out); i++) {
      out = await callTool("chat_send_message", { room: "loop", content: `m${i}`, bypass_loop_guard: true });
    }
    assert.match(out, /loop_guard/);
  });
});
