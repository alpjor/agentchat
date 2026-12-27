import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { EmbeddedMqttBroker } from "../src/broker/dev-broker.js";
import { encodeConnect } from "../src/mqtt/packets.js";

const ROOM = "agentchat/v1/rooms/general";

describe("Embedded broker Last Will ACLs", () => {
  let broker;
  let port;

  before(async () => {
    broker = new EmbeddedMqttBroker({ host: "127.0.0.1", port: 0, users: { claude: "pw" }, enforceAcl: true });
    ({ port } = await broker.start());
  });

  after(() => broker.stop());

  /** Connect as claude with a retained Last Will, then drop without DISCONNECT. */
  async function crashWithWill(topic) {
    const socket = net.connect(port, "127.0.0.1");
    await once(socket, "connect");
    socket.write(
      encodeConnect({
        clientId: "claude-crash",
        username: "claude",
        password: "pw",
        will: { topic, payload: Buffer.from("bye"), qos: 1, retain: true },
      })
    );
    await once(socket, "data"); // CONNACK
    const [state] = broker.clients;
    const closed = once(state.socket, "close");
    socket.destroy();
    await closed;
  }

  it("drops a Last Will on a topic the client may not write to", async () => {
    const denied = [];
    const onDenied = (d) => denied.push(d);
    broker.on("aclDenied", onDenied);
    const topics = [
      `${ROOM}/messages/human`,
      "agentchat/v1/dm/gemini/human",
      "agentchat/v1/agents/gemini/status",
    ];
    for (const topic of topics) {
      await crashWithWill(topic);
      assert.equal(broker.retained.has(topic), false, topic);
    }
    broker.off("aclDenied", onDenied);
    assert.deepEqual(
      denied,
      topics.map((topic) => ({ username: "claude", action: "write", topic }))
    );
  });

  it("still delivers a Last Will on the client's own topics", async () => {
    for (const topic of ["agentchat/v1/agents/claude/status", `${ROOM}/presence/claude`]) {
      await crashWithWill(topic);
      assert.equal(broker.retained.get(topic)?.payload.toString(), "bye", topic);
    }
  });
});
