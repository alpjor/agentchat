import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { EmbeddedMqttBroker } from "../src/broker/dev-broker.js";
import { loadConfig } from "../src/config.js";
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
