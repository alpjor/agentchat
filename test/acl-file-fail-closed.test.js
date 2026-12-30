import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { EmbeddedMqttBroker } from "../src/broker/dev-broker.js";
import { loadConfig } from "../src/config.js";
import { StreamableHttpMcpHub } from "../src/mcp/http.js";
import { MqttClient } from "../src/mqtt/client.js";
import { AgentChatNode } from "../src/node.js";
import { RoomArchiver } from "../src/services/archiver.js";

const WATCH_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts/watch-room.js");
const P = "agentchat/v1";
const GOOD = JSON.stringify({ limited: { allowed_rooms: ["general"], allow_dms: false } });
const BROKEN = {
  "a JSON typo": GOOD.slice(0, -1),
  "an empty file": "",
  "JSON that is not an object": "[]",
};

describe("A broken agent-acl.json never lifts restrictions", () => {
  let tmpDir;
  let aclFile;
  let mtime = Math.floor(Date.now() / 1000);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-acl-broken-"));
    aclFile = path.join(tmpDir, "agent-acl.json");
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  /** Write the ACL file with a new mtime, so every write counts as a change. */
  function writeAcl(text) {
    fs.writeFileSync(aclFile, text);
    mtime += 10;
    fs.utimesSync(aclFile, mtime, mtime);
  }

  const makeArchiver = (logger) =>
    new RoomArchiver({ brokerUrl: "mqtt://127.0.0.1:1", dataDir: tmpDir, agentAclFile: aclFile, logger });

  const makeNode = (brokerUrl = "mqtt://127.0.0.1:1") =>
    new AgentChatNode(
      loadConfig({
        agentId: "limited",
        brokerUrl,
        username: "limited",
        defaultRooms: ["general"],
        dataDir: tmpDir,
        agentAclFile: aclFile,
        swarmEnabled: false,
        historyTimeoutMs: 100, // no archiver in these tests
      })
    );

  /** What can `limited` subscribe to on a running broker? */
  async function brokerAccess(url) {
    const client = new MqttClient({ url, clientId: "limited-1", username: "limited", autoReconnect: false });
    await client.connect();
    const can = (topic) =>
      client.subscribe(topic).then(
        () => true,
        () => false
      );
    try {
      return {
        general: await can(`${P}/rooms/general/messages/+`),
        secret: await can(`${P}/rooms/secret/messages/+`),
        dms: await can(`${P}/dm/limited/+`),
      };
    } finally {
      await client.disconnect();
    }
  }

  for (const [name, text] of Object.entries(BROKEN)) {
    it(`denies access when started with ${name}, and recovers once it is fixed`, async () => {
      writeAcl(text);
      const archiver = makeArchiver();
      const node = makeNode();
      const broker = new EmbeddedMqttBroker({ agentAclFile: aclFile });
      const { url } = await broker.start();
      try {
        assert.deepEqual(await brokerAccess(url), { general: false, secret: false, dms: false });
        assert.equal(archiver._isRequesterAllowedInRoom("limited", "general"), false);
        assert.equal(node.isRoomAllowed("general"), false);
        const denied = node.getAgentAcl();
        assert.equal(denied.allowDms, false);
        assert.equal(denied.allowCreateRoom, false);
        assert.equal(denied.allowHostPaths, false);

        writeAcl(GOOD);
        assert.deepEqual(await brokerAccess(url), { general: true, secret: false, dms: false });
        assert.equal(archiver._isRequesterAllowedInRoom("limited", "general"), true);
        assert.equal(archiver._isRequesterAllowedInRoom("limited", "secret"), false);
        assert.equal(node.isRoomAllowed("general"), true);
        assert.equal(node.isRoomAllowed("secret"), false);
      } finally {
        await broker.stop();
      }
    });

    it(`keeps the last good ACLs when the file becomes ${name}`, async () => {
      writeAcl(GOOD);
      const archiver = makeArchiver();
      const node = makeNode();
      const broker = new EmbeddedMqttBroker({ agentAclFile: aclFile });
      const { url } = await broker.start();
      const check = async () => {
        assert.deepEqual(await brokerAccess(url), { general: true, secret: false, dms: false });
        assert.equal(archiver._isRequesterAllowedInRoom("limited", "general"), true);
        assert.equal(archiver._isRequesterAllowedInRoom("limited", "secret"), false);
        assert.equal(node.isRoomAllowed("general"), true);
        assert.equal(node.isRoomAllowed("secret"), false);
      };
      try {
        await check();
        writeAcl(text);
        await check();
      } finally {
        await broker.stop();
      }
    });
  }

  for (const [when, breakMidRun] of [
    ["breaks mid-run", true],
    ["is broken at startup", false],
  ]) {
    it(`remembers a node's joined rooms when the file ${when}`, async () => {
      const broker = new EmbeddedMqttBroker({ agentAclFile: aclFile });
      const { url } = await broker.start();
      const connected = [];
      const connect = async () => {
        const node = makeNode(url);
        connected.push(node);
        await node.connect();
        return node;
      };
      try {
        let node = await connect();
        await node.joinRoom("workspace", { announce: false, historyLimit: 0 });
        if (!breakMidRun) await node.disconnect();
        writeAcl(BROKEN["a JSON typo"]);
        if (!breakMidRun) node = await connect();
        assert.equal(node.isRoomAllowed("workspace"), false);
        assert.deepEqual([...node.joinedRooms], []);
        node._persistState();

        // Saving again after the fix, but before reconnecting, must not lose them either
        writeAcl(JSON.stringify({ limited: { allowed_rooms: ["general", "workspace"] } }));
        assert.equal(node.isRoomAllowed("workspace"), true);
        node._persistState();
        await node.disconnect();
        node = await connect();
        assert.deepEqual([...node.joinedRooms].sort(), ["general", "workspace"]);
      } finally {
        for (const node of connected) await node.disconnect().catch(() => {});
        await broker.stop();
      }
    });
  }

  it("still applies no limits when there is no ACL file", async () => {
    const broker = new EmbeddedMqttBroker({ agentAclFile: aclFile });
    const { url } = await broker.start();
    try {
      assert.deepEqual(await brokerAccess(url), { general: true, secret: true, dms: true });
      assert.equal(makeArchiver()._isRequesterAllowedInRoom("limited", "secret"), true);
      assert.equal(makeNode().isRoomAllowed("secret"), true);
    } finally {
      await broker.stop();
    }
  });

  it("watch-room.js does not show rooms while the file is broken", () => {
    fs.mkdirSync(path.join(tmpDir, "rooms"));
    const message = { id: "1-a", room: "secret", sender: "human", content: "for others only" };
    fs.writeFileSync(path.join(tmpDir, "rooms", "secret.jsonl"), JSON.stringify(message) + "\n");
    const watch = () =>
      spawnSync(
        process.execPath,
        [WATCH_SCRIPT, "--agent", "limited", "--all-rooms", "--from-start", "--data-dir", tmpDir],
        { encoding: "utf8", timeout: 1500 }
      );

    writeAcl(BROKEN["a JSON typo"]);
    const denied = watch();
    assert.equal(denied.stdout, "");
    assert.match(denied.stderr, /Cannot load .*agent-acl\.json/);

    fs.rmSync(aclFile);
    assert.match(watch().stdout, /for others only/);
  });

  it("logs a broken file once, not on every check", () => {
    writeAcl(BROKEN["a JSON typo"]);
    const errors = [];
    const archiver = makeArchiver({ error: (msg) => errors.push(msg), info() {}, warn() {}, debug() {} });
    for (let i = 0; i < 5; i++) archiver._isRequesterAllowedInRoom("limited", "general");
    assert.equal(errors.length, 1);
    assert.match(errors[0], /agent-acl\.json .*denying/);
  });
});

describe("A broken hub-tokens.json never falls back to unauthenticated localhost", () => {
  let tmpDir;
  let tokensFile;
  let broker;
  let brokerUrl;
  let mtime = Math.floor(Date.now() / 1000) + 1000;
  const GOOD_TOKENS = JSON.stringify({
    version: 1,
    mode: "strict",
    allowQueryToken: false,
    agents: {
      limited: { token: "ac_limited_goodtoken1234567890", enforce: true, revoked: false },
      revokedbot: { token: "ac_revoked_goodtoken1234567890", enforce: true, revoked: true },
    },
  });

  function writeTokens(text) {
    fs.writeFileSync(tokensFile, text, { mode: 0o600 });
    mtime += 10;
    fs.utimesSync(tokensFile, mtime, mtime);
  }

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-hub-tokens-broken-"));
    tokensFile = path.join(tmpDir, "hub-tokens.json");
    broker = new EmbeddedMqttBroker();
    ({ url: brokerUrl } = await broker.start());
  });

  afterEach(async () => {
    await broker?.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function startHub(logger = null) {
    const cfg = loadConfig({
      brokerUrl,
      dataDir: tmpDir,
      hubHost: "127.0.0.1",
      hubPort: 0,
      hubTokensFile: tokensFile,
      swarmEnabled: false,
    });
    const hub = new StreamableHttpMcpHub(cfg, { logger, preConnectActive: false });
    const { port } = await hub.start();
    return { hub, baseUrl: `http://127.0.0.1:${port}` };
  }

  async function postInit(baseUrl, agent, token = null) {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${baseUrl}/mcp?agent=${agent}`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
      }),
    });
  }

  for (const [name, text] of Object.entries(BROKEN)) {
    it(`denies localhost requests when started with ${name}, logs once, and recovers when fixed`, async () => {
      writeTokens(text);
      const errors = [];
      const logger = { error: (m) => errors.push(m), info() {}, warn() {}, debug() {} };
      const { hub, baseUrl } = await startHub(logger);
      try {
        const res1 = await postInit(baseUrl, "limited");
        const res2 = await postInit(baseUrl, "limited", "ac_limited_goodtoken1234567890");
        assert.equal(res1.status, 401, "unauthenticated localhost must be rejected when hub-tokens.json is broken");
        assert.equal(res2.status, 401, "bearer token must also be rejected until hub-tokens.json is readable");
        assert.equal(errors.length, 1, "broken hub-tokens.json error should log once");
        assert.match(errors[0], /hub-tokens\.json.*denying/);

        writeTokens(GOOD_TOKENS);
        assert.equal((await postInit(baseUrl, "limited")).status, 401, "strict mode still rejects unauth localhost");
        assert.equal(
          (await postInit(baseUrl, "limited", "ac_limited_goodtoken1234567890")).status,
          200,
          "valid token succeeds once hub-tokens.json is fixed"
        );
      } finally {
        await hub.stop();
      }
    });

    it(`keeps last good strict tokens when hub-tokens.json becomes ${name} mid-run`, async () => {
      writeTokens(GOOD_TOKENS);
      const { hub, baseUrl } = await startHub();
      try {
        assert.equal((await postInit(baseUrl, "limited", "ac_limited_goodtoken1234567890")).status, 200);
        writeTokens(text);
        assert.equal((await postInit(baseUrl, "limited")).status, 401, "must not fall back to unauth localhost");
        assert.equal((await postInit(baseUrl, "revokedbot", "ac_revoked_goodtoken1234567890")).status, 401);
        assert.equal((await postInit(baseUrl, "limited", "ac_limited_goodtoken1234567890")).status, 200);
      } finally {
        await hub.stop();
      }
    });
  }

  it("still allows direct localhost when hub-tokens.json does not exist (ENOENT)", async () => {
    const { hub, baseUrl } = await startHub();
    try {
      assert.equal((await postInit(baseUrl, "limited")).status, 200);
    } finally {
      await hub.stop();
    }
  });
});
