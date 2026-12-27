/**
 * Runs the same ACL scenarios against the embedded broker and, when
 * AGENTCHAT_TEST_MOSQUITTO=1, against a real Mosquitto container using
 * deploy/mosquitto/{mosquitto.conf,acl.conf}. Needs Docker:
 *
 *   npm run test:mosquitto
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { EmbeddedMqttBroker } from "../src/broker/dev-broker.js";
import { MqttClient } from "../src/mqtt/client.js";

const MOSQUITTO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../deploy/mosquitto");
const IMAGE = process.env.AGENTCHAT_MOSQUITTO_IMAGE || "eclipse-mosquitto:2";
const P = "agentchat/v1";

// [publisher, topic, reader, should the reader receive it?]
const CASES = [
  ["claude", "rooms/general/messages/claude", "gemini", true],
  ["claude", "rooms/general/messages/human", "gemini", false],
  ["claude", "rooms/general/reactions/claude", "gemini", true],
  ["claude", "rooms/general/reactions/human", "gemini", false],
  ["claude", "rooms/general/presence/claude", "gemini", true],
  ["claude", "rooms/general/presence/human", "gemini", false],
  ["claude", "rooms/general/typing/claude", "gemini", true],
  ["claude", "rooms/general/typing/human", "gemini", false],
  ["claude", "rooms/general/meta", "gemini", true],
  ["claude", "rooms/general/floor", "gemini", true],
  ["claude", "agents/claude/status", "gemini", true],
  ["claude", "agents/human/status", "gemini", false],
  ["claude", "dm/gemini/claude", "gemini", true],
  ["claude", "dm/gemini/human", "gemini", false],
  ["claude", "dm/gemini/claude", "codex", false],
  ["claude", "history/req/claude/r1", "archiver", true],
  ["claude", "history/req/human/r1", "archiver", false],
  ["claude", "history/req/claude/r1", "gemini", false],
  ["claude", "history/res/gemini/r1", "gemini", false],
  ["archiver", "history/res/gemini/r1", "gemini", true],
  ["archiver", "history/res/gemini/r1", "codex", false],
  ["archiver", "rooms/general/messages/claude", "gemini", false],
  ["archiver", "rooms/general/meta", "gemini", true],
  ["claude", "swarm/abc/meta", "gemini", true],
  ["claude", "swarm/abc/peers/claude", "gemini", true],
  ["claude", "swarm/abc/peers/human", "gemini", false],
  ["claude", "unknown/topic", "gemini", false],
];

let tmpDir;
let certsDir;
let nextClient = 0;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-acl-parity-"));
  certsDir = path.join(tmpDir, "certs");
  execFileSync("bash", [path.join(MOSQUITTO_DIR, "generate-certs.sh"), certsDir, "127.0.0.1"], { stdio: "pipe" });
});

after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const readCert = (name) => fs.readFileSync(path.join(certsDir, name));

function makeClient(url, id, options = {}) {
  return new MqttClient({
    url,
    clientId: `${id ?? "nobody"}-${++nextClient}`,
    username: id,
    autoReconnect: false,
    ackTimeoutMs: 5000,
    tls: { ca: readCert("ca.crt"), ...(id && { cert: readCert(`${id}.crt`), key: readCert(`${id}.key`) }) },
    ...options,
  });
}

async function startEmbedded() {
  const broker = new EmbeddedMqttBroker({
    host: "127.0.0.1",
    port: 0,
    tls: {
      ca: readCert("ca.crt"),
      cert: readCert("server.crt"),
      key: readCert("server.key"),
      requestCert: true,
      rejectUnauthorized: true,
    },
    useIdentityAsUsername: true,
    enforceAcl: true,
  });
  const { url } = await broker.start();
  return { url, stop: () => broker.stop() };
}

async function startMosquitto() {
  const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();
  const user = `${process.getuid()}:${process.getgid()}`; // the cert files are readable only by their owner
  const id = docker(
    "run", "--detach", "--user", user, "--publish", "127.0.0.1::8883",
    "--tmpfs", `/mosquitto/data:uid=${process.getuid()}`,
    "--volume", `${MOSQUITTO_DIR}/mosquitto.conf:/mosquitto/config/mosquitto.conf:ro`,
    "--volume", `${MOSQUITTO_DIR}/acl.conf:/mosquitto/config/acl.conf:ro`,
    "--volume", `${certsDir}:/mosquitto/certs:ro`,
    IMAGE
  );
  const stop = () => docker("rm", "--force", "--volumes", id);
  try {
    const url = `mqtts://${docker("port", id, "8883/tcp").split("\n")[0]}`;
    for (let attempt = 1; ; attempt++) {
      const probe = makeClient(url, "claude");
      try {
        await probe.connect();
        await probe.disconnect();
        return { url, stop };
      } catch (err) {
        if (attempt === 40) {
          const logs = execFileSync("sh", ["-c", `docker logs ${id} 2>&1 | tail -20`], { encoding: "utf8" });
          throw new Error(`Mosquitto did not start: ${err.message}\n${logs}`);
        }
        await sleep(250);
      }
    }
  } catch (err) {
    stop();
    throw err;
  }
}

function defineSuite(name, start, options = {}) {
  describe(`Broker ACLs: ${name}`, options, () => {
    let broker;
    const clients = {};
    const received = {};

    /** Wait until `reader` has everything the broker sent before `marker`. */
    async function waitFor(reader, marker) {
      for (let i = 0; i < 100; i++) {
        if (received[reader].has(marker)) return;
        await sleep(50);
      }
      assert.fail(`${reader} never received ${marker}`);
    }

    before(async () => {
      broker = await start();
      for (const id of ["claude", "gemini", "codex", "archiver"]) {
        clients[id] = makeClient(broker.url, id);
        received[id] = new Set();
        clients[id].on("message", ({ payload }) => received[id].add(payload.toString()));
        await clients[id].connect();
        await clients[id].subscribe(`${P}/agents/+/status`);
      }
      for (const [, topic, reader] of CASES) {
        // A broker may refuse the subscription or accept it and withhold messages; both are fine
        await clients[reader].subscribe(`${P}/${topic}`).catch((err) => assert.match(err.message, /ACL denied/));
      }
    });

    after(async () => {
      for (const client of Object.values(clients)) await client.disconnect();
      await broker?.stop();
    });

    it("delivers exactly the messages acl.conf allows", async () => {
      for (const [i, [publisher, topic]] of CASES.entries()) {
        await clients[publisher].publish(`${P}/${topic}`, `case-${i}`);
      }
      for (const publisher of ["claude", "archiver"]) {
        await clients[publisher].publish(`${P}/agents/${publisher}/status`, `${publisher}-done`);
        for (const reader of Object.keys(clients)) await waitFor(reader, `${publisher}-done`);
      }
      const describeCase = ([publisher, topic, reader], ok) => `${publisher} -> ${topic} -> ${reader}: ${ok}`;
      assert.deepEqual(
        CASES.map((c, i) => describeCase(c, received[c[2]].has(`case-${i}`))),
        CASES.map((c) => describeCase(c, c[3]))
      );
    });

    it("applies the same rules to Last Wills", async () => {
      const crashWithWill = async (topic, payload) => {
        const client = makeClient(broker.url, "claude", { will: { topic: `${P}/${topic}`, payload, qos: 1 } });
        await client.connect();
        client.socket.destroy();
      };
      await crashWithWill("rooms/general/messages/human", "forged-will");
      await crashWithWill("rooms/general/messages/claude", "own-will");
      await waitFor("gemini", "own-will");
      await sleep(250);
      assert.equal(received.gemini.has("forged-will"), false);
    });

    it("takes identity from the certificate, not the MQTT username", async () => {
      const client = makeClient(broker.url, "claude", { username: "human" });
      await client.connect();
      await client.publish(`${P}/rooms/general/messages/human`, "spoofed-username");
      await client.publish(`${P}/rooms/general/messages/claude`, "cert-identity");
      await waitFor("gemini", "cert-identity");
      assert.equal(received.gemini.has("spoofed-username"), false);
      await client.disconnect();
    });

    it("refuses clients without a certificate", async () => {
      await assert.rejects(makeClient(broker.url, undefined).connect());
    });
  });
}

defineSuite("embedded broker", startEmbedded);
defineSuite("Mosquitto", startMosquitto, {
  skip: process.env.AGENTCHAT_TEST_MOSQUITTO === "1" ? false : "set AGENTCHAT_TEST_MOSQUITTO=1 (needs Docker)",
});
