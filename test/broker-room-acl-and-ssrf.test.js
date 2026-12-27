import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, it } from "node:test";
import { EmbeddedMqttBroker, defaultAclCheck } from "../src/broker/dev-broker.js";
import { renderMosquittoAcl } from "../src/broker/mosquitto-acl.js";
import { MqttClient } from "../src/mqtt/client.js";
import { validateSwarmPeerTarget } from "../src/transfer/swarm.js";

const P = "agentchat/v1";

describe("Broker-enforced Room/DM ACLs, clientId isolation, Mosquitto compiler, and Swarm SSRF guard", () => {
  let tmpDir;
  let aclFile;
  let broker;
  let brokerUrl;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-broker-acl-"));
    aclFile = path.join(tmpDir, "agent-acl.json");
    fs.writeFileSync(
      aclFile,
      JSON.stringify(
        {
          limited: {
            allowed_rooms: ["general"],
            allow_dms: true,
          },
          cleanroom: {
            allowed_rooms: ["secret"],
            allow_dms: false,
          },
          room_acls: {
            secret: {
              allowed_members: ["human", "cleanroom"],
            },
          },
        },
        null,
        2
      )
    );
    broker = new EmbeddedMqttBroker({
      host: "127.0.0.1",
      port: 0,
      users: {
        human: "pw",
        limited: "pw",
        cleanroom: "pw",
        unrestricted: "pw",
        archiver: "pw",
      },
      enforceAcl: true,
      agentAclFile: aclFile,
    });
    const info = await broker.start();
    brokerUrl = info.url;
  });

  after(async () => {
    await broker?.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeClient = (username, clientId = `${username}-${Math.random().toString(36).slice(2, 8)}`) =>
    new MqttClient({
      url: brokerUrl,
      clientId,
      username,
      password: "pw",
      autoReconnect: false,
      ackTimeoutMs: 3000,
    });

  it("enforces allowed_rooms and room_acls.allowed_members at the broker on publish, subscribe, wildcard delivery, and retained messages", async () => {
    const human = makeClient("human");
    const limited = makeClient("limited");
    const unrestricted = makeClient("unrestricted");
    const cleanroom = makeClient("cleanroom");
    await Promise.all([human.connect(), limited.connect(), unrestricted.connect(), cleanroom.connect()]);

    try {
      // Seed retained metadata in #secret and #general
      await human.publish(`${P}/rooms/secret/meta`, JSON.stringify({ room: "secret", topic: "top-secret" }), {
        qos: 1,
        retain: true,
      });
      await human.publish(`${P}/rooms/general/meta`, JSON.stringify({ room: "general", topic: "open" }), {
        qos: 1,
        retain: true,
      });

      // Direct subscribe to disallowed room is rejected with SUBACK 0x80
      await assert.rejects(
        () => limited.subscribe(`${P}/rooms/secret/messages/+`),
        /ACL denied/
      );
      await assert.rejects(
        () => unrestricted.subscribe(`${P}/rooms/secret/messages/+`),
        /ACL denied/
      );
      await assert.rejects(
        () => limited.subscribe(`${P}/rooms/ops/messages/+`),
        /ACL denied/
      );

      // Wildcard subscribe MUST NOT deliver retained meta or live messages from restricted rooms
      const unrestrictedTopics = [];
      unrestricted.on("message", ({ topic }) => unrestrictedTopics.push(topic));
      await unrestricted.subscribe(`${P}/rooms/+/meta`);
      await unrestricted.subscribe(`${P}/rooms/+/messages/+`);

      const limitedTopics = [];
      limited.on("message", ({ topic }) => limitedTopics.push(topic));
      await limited.subscribe(`${P}/rooms/+/meta`);
      await limited.subscribe(`${P}/rooms/+/messages/+`);

      const cleanroomTopics = [];
      cleanroom.on("message", ({ topic }) => cleanroomTopics.push(topic));
      await cleanroom.subscribe(`${P}/rooms/+/messages/+`);

      await sleep(60);
      assert.equal(unrestrictedTopics.includes(`${P}/rooms/general/meta`), true);
      assert.equal(unrestrictedTopics.includes(`${P}/rooms/secret/meta`), false);
      assert.equal(limitedTopics.includes(`${P}/rooms/general/meta`), true);
      assert.equal(limitedTopics.includes(`${P}/rooms/secret/meta`), false);

      // Publishing to #secret as human reaches cleanroom, NOT unrestricted or limited
      await human.publish(`${P}/rooms/secret/messages/human`, JSON.stringify({ content: "classified" }));
      // Unauthorized publish by limited to #ops or #secret is dropped
      const deniedEvents = [];
      const onDenied = (e) => deniedEvents.push(e);
      broker.on("aclDenied", onDenied);
      await limited.publish(`${P}/rooms/ops/messages/limited`, "nope");
      await unrestricted.publish(`${P}/rooms/secret/messages/unrestricted`, "nope");
      await sleep(80);
      broker.off("aclDenied", onDenied);

      assert.equal(cleanroomTopics.includes(`${P}/rooms/secret/messages/human`), true);
      assert.equal(unrestrictedTopics.includes(`${P}/rooms/secret/messages/human`), false);
      assert.equal(limitedTopics.includes(`${P}/rooms/secret/messages/human`), false);
      assert.equal(
        deniedEvents.some((e) => e.username === "limited" && e.topic === `${P}/rooms/ops/messages/limited`),
        true
      );
      assert.equal(
        deniedEvents.some(
          (e) => e.username === "unrestricted" && e.topic === `${P}/rooms/secret/messages/unrestricted`
        ),
        true
      );
    } finally {
      await Promise.all([
        human.disconnect(),
        limited.disconnect(),
        unrestricted.disconnect(),
        cleanroom.disconnect(),
      ]);
    }
  });

  it("enforces allow_dms=false at the broker on both read and write", async () => {
    const cleanroom = makeClient("cleanroom");
    const human = makeClient("human");
    await Promise.all([cleanroom.connect(), human.connect()]);
    try {
      await assert.rejects(() => cleanroom.subscribe(`${P}/dm/cleanroom/+`), /ACL denied/);
      const humanDms = [];
      human.on("message", ({ topic }) => humanDms.push(topic));
      await human.subscribe(`${P}/dm/human/+`);

      await cleanroom.publish(`${P}/dm/human/cleanroom`, "blocked-outbound-dm");
      await sleep(60);
      assert.equal(humanDms.length, 0);
    } finally {
      await Promise.all([cleanroom.disconnect(), human.disconnect()]);
    }
  });

  it("scopes archiver permissions to match acl.conf and rejects cross-user duplicate clientId collisions", async () => {
    assert.equal(
      defaultAclCheck({ username: "archiver", action: "write", topic: `${P}/rooms/general/messages/claude` }),
      false
    );
    assert.equal(
      defaultAclCheck({ username: "archiver", action: "read", topic: `${P}/dm/human/claude` }),
      false
    );
    assert.equal(
      defaultAclCheck({ username: "archiver", action: "write", topic: `${P}/history/res/claude/r1` }),
      true
    );
    assert.equal(
      defaultAclCheck({ username: "archiver", action: "write", topic: `${P}/rooms/general/meta` }),
      true
    );

    const victim = makeClient("human", "shared-client-id");
    let victimClosed = false;
    victim.on("close", () => {
      victimClosed = true;
    });
    await victim.connect();

    const attacker = makeClient("limited", "shared-client-id");
    await assert.rejects(() => attacker.connect(), /code 2|rejected|closed/i);
    await sleep(50);
    assert.equal(victimClosed, false);
    await victim.disconnect();
  });

  it("compiles agent-acl.json into explicit Mosquitto acl.conf blocks", () => {
    const { content } = renderMosquittoAcl(
      {
        limited: { allowed_rooms: ["general", "secret"], allow_dms: true },
        cleanroom: { allowed_rooms: ["secret"], allow_dms: false },
        room_acls: { secret: { allowed_members: ["human", "cleanroom"] } },
      },
      { agents: ["human", "limited", "cleanroom"], rooms: ["general", "secret"] }
    );
    const sectionFor = (u) => {
      const idx = content.indexOf(`user ${u}\n`);
      assert.notEqual(idx, -1, `missing section for ${u}`);
      const end = content.indexOf("\n\n", idx);
      return end === -1 ? content.slice(idx) : content.slice(idx, end);
    };
    const cleanroomSec = sectionFor("cleanroom");
    const limitedSec = sectionFor("limited");
    const humanSec = sectionFor("human");

    assert.match(cleanroomSec, /topic write agentchat\/v1\/rooms\/secret\/messages\/cleanroom/);
    assert.doesNotMatch(cleanroomSec, /agentchat\/v1\/dm\//);
    // limited listed secret in allowed_rooms, but room_acls.secret excludes limited
    assert.doesNotMatch(limitedSec, /rooms\/secret/);
    assert.match(limitedSec, /rooms\/general\/messages\/limited/);
    assert.match(humanSec, /rooms\/general\/messages\/human/);
    assert.match(humanSec, /rooms\/secret\/messages\/human/);
  });

  it("blocks SSRF targets in validateSwarmPeerTarget while allowing localhost and Tailnet/LAN peers", async () => {
    const allowed = [
      { proto: "http", host: "127.0.0.1", port: 3890 },
      { proto: "http", host: "::1", port: 3890 },
      { proto: "https", host: "100.64.0.10", port: 3890 },
      { proto: "http", host: "192.168.1.42", port: 3890 },
      { proto: "http", host: "localhost", port: 3890 },
    ];
    for (const peer of allowed) {
      const res = await validateSwarmPeerTarget(peer);
      assert.equal(res.port, 3890);
    }

    const blocked = [
      { proto: "http", host: "169.254.169.254", port: 80 },
      { proto: "http", host: "::ffff:169.254.169.254", port: 80 },
      { proto: "http", host: "fe80::1", port: 80 },
      { proto: "http", host: "0.0.0.0", port: 80 },
      { proto: "http", host: "224.0.0.1", port: 80 },
      { proto: "http", host: "metadata.google.internal", port: 80 },
      { proto: "file", host: "127.0.0.1", port: 80 },
      { proto: "http", host: "evil.com@127.0.0.1", port: 3890 },
      { proto: "http", host: "127.0.0.1/extra", port: 3890 },
      { proto: "http", host: "127.0.0.1", port: 0 },
      { proto: "http", host: "127.0.0.1", port: 70000 },
    ];
    for (const peer of blocked) {
      await assert.rejects(() => validateSwarmPeerTarget(peer), /Rejected|Invalid|resolve/i);
    }
  });
});
