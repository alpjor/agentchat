import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EmbeddedMqttBroker } from "../src/broker/dev-broker.js";
import { AgentChatNode } from "../src/node.js";
import { StreamableHttpMcpHub } from "../src/mcp/http.js";
import { PublicMcpGateway } from "../src/mcp/public-gateway.js";
import { loadConfig } from "../src/config.js";

describe("Per-room wake filters (rooms, full_rooms, human_rooms), Gateway ACLs, and SSE keepalive", () => {
  let tmpDir;
  let broker;
  let hub;
  let gateway;
  let hubUrl;
  let gwUrl;
  let hubPort;
  let tokensFile;
  let aclFile;
  let remoteNode;
  let peerNode;
  let humanNode;

  const TOKENS = {
    remote: "tok-remote-aaaaaaaaaaaaaaaaaaaaaaaaaa",
    peer: "tok-peer-bbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  };

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-wait-filters-"));
    tokensFile = path.join(tmpDir, "hub-tokens.json");
    aclFile = path.join(tmpDir, "agent-acl.json");
    fs.writeFileSync(
      tokensFile,
      JSON.stringify({
        mode: "strict",
        agents: {
          remote: { token: TOKENS.remote, revoked: false },
          peer: { token: TOKENS.peer, revoked: false },
        },
      }),
      { mode: 0o600 }
    );
    fs.writeFileSync(
      aclFile,
      JSON.stringify({
        remote: {
          public_gateway: true,
          allowed_rooms: ["remote", "helm", "alpha", "beta", "general"],
          allow_dms: true,
          allow_host_paths: false,
        },
        peer: {
          allowed_rooms: ["remote", "helm", "alpha", "beta", "general", "secret"],
          allow_dms: true,
        },
      }),
      { mode: 0o600 }
    );

    broker = new EmbeddedMqttBroker({ host: "127.0.0.1", port: 0, aclFile });
    const bInfo = await broker.start();
    const brokerUrl = bInfo.url;

    const baseConfig = loadConfig({
      brokerUrl,
      hubHost: "127.0.0.1",
      hubPort: 0,
      dataDir: tmpDir,
      hubTokensFile: tokensFile,
      agentAclFile: aclFile,
      defaultRooms: ["general"],
      agentId: "hub",
    });

    hub = new StreamableHttpMcpHub(baseConfig, { preConnectActive: false });
    const hInfo = await hub.start();
    hubPort = hInfo.port;
    hubUrl = `http://127.0.0.1:${hubPort}`;

    gateway = new PublicMcpGateway({
      host: "127.0.0.1",
      port: 0,
      path: "/mcp",
      upstreamUrl: `${hubUrl}/mcp`,
      hubTokensFile: tokensFile,
      agentAclFile: aclFile,
    });
    const gInfo = await gateway.start();
    gwUrl = gInfo.url;

    const makeNode = (id, kind = "agent") =>
      new AgentChatNode(
        loadConfig({
          brokerUrl,
          dataDir: path.join(tmpDir, id),
          agentAclFile: aclFile,
          defaultRooms: ["general"],
          agentId: id,
          displayName: id,
          kind,
        })
      );

    remoteNode = makeNode("remote", "agent");
    peerNode = makeNode("peer", "agent");
    humanNode = makeNode("human", "human");
    await Promise.all([remoteNode.connect(), peerNode.connect(), humanNode.connect()]);
    for (const r of ["helm", "alpha", "beta", "remote"]) {
      await remoteNode.joinRoom(r, { announce: false, historyLimit: 0 });
      await peerNode.joinRoom(r, { announce: false, historyLimit: 0 });
      await humanNode.joinRoom(r, { announce: false, historyLimit: 0 });
    }
    await peerNode.joinRoom("secret", { announce: false, historyLimit: 0 });
  });

  after(async () => {
    await Promise.allSettled([
      remoteNode?.disconnect(),
      peerNode?.disconnect(),
      humanNode?.disconnect(),
      gateway?.stop(),
      hub?.stop(),
      broker?.stop(),
    ]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("supports per-room full_rooms and human_rooms alongside only_when_addressed without waking on passive room chatter", async () => {
    // 1. Passive room (#beta) unaddressed agent message must NOT wake
    const quietWait = remoteNode.waitForMessages("*", {
      only_when_addressed: true,
      full_rooms: ["helm", "alpha", "remote"],
      human_rooms: ["beta"],
      include_dms: true,
      cursor_name: "listener",
      timeout_seconds: 1,
    });
    await new Promise((r) => setTimeout(r, 80));
    await peerNode.sendMessage("beta", { content: "routine agent chatter in beta" });
    const rQuiet = await quietWait;
    assert.equal(rQuiet.timed_out, true, "Routine agent chatter in passive room must not wake");
    assert.equal(rQuiet.count, 0);

    // 2. Human message in human_rooms (#beta) MUST wake even without @remote mention
    const humanWait = remoteNode.waitForMessages("*", {
      only_when_addressed: true,
      full_rooms: ["helm", "alpha", "remote"],
      human_rooms: ["beta"],
      include_dms: true,
      cursor_name: "listener",
      timeout_seconds: 3,
    });
    await new Promise((r) => setTimeout(r, 80));
    await humanNode.sendMessage("beta", { content: "quick human note without mentioning anyone" });
    const rHuman = await humanWait;
    assert.equal(rHuman.timed_out, false);
    assert.equal(rHuman.messages[0].room, "beta");
    assert.equal(rHuman.messages[0].sender, "human");

    // 3. Routine agent message in full_rooms (#helm) MUST wake immediately
    const fullWait = remoteNode.waitForMessages("*", {
      only_when_addressed: true,
      full_rooms: ["helm", "alpha", "remote"],
      human_rooms: ["beta"],
      include_dms: true,
      cursor_name: "listener",
      timeout_seconds: 3,
    });
    await new Promise((r) => setTimeout(r, 80));
    await peerNode.sendMessage("helm", { content: "routine helm status update" });
    const rFull = await fullWait;
    assert.equal(rFull.timed_out, false);
    assert.equal(rFull.messages[0].room, "helm");

    // 4. Direct @remote mention in passive room (#general, NOT in full_rooms or human_rooms) MUST wake
    const mentionWait = remoteNode.waitForMessages("*", {
      only_when_addressed: true,
      full_rooms: ["helm", "alpha", "remote"],
      human_rooms: ["beta"],
      include_dms: true,
      cursor_name: "listener",
      timeout_seconds: 3,
    });
    await new Promise((r) => setTimeout(r, 80));
    await peerNode.sendMessage("general", { content: "hey @remote check this" });
    const rMention = await mentionWait;
    assert.equal(rMention.timed_out, false);
    assert.equal(rMention.messages[0].room, "general");

    // 5. Explicit `rooms` filter ignores unlisted rooms (#general) and wakes on listed rooms (#alpha)
    const scopedWait = remoteNode.waitForMessages("*", {
      rooms: ["alpha"],
      include_dms: false,
      cursor_name: "scoped",
      timeout_seconds: 3,
    });
    await new Promise((r) => setTimeout(r, 80));
    await peerNode.sendMessage("general", { content: "unlisted general msg" });
    await new Promise((r) => setTimeout(r, 80));
    await peerNode.sendMessage("alpha", { content: "listed alpha msg" });
    const rScoped = await scopedWait;
    assert.equal(rScoped.timed_out, false);
    assert.equal(rScoped.messages.length, 1);
    assert.equal(rScoped.messages[0].room, "alpha");

    // 6. Disallowed room in full_rooms/rooms fails closed at node level
    await assert.rejects(
      () => remoteNode.waitForMessages("*", { full_rooms: ["secret"], timeout_seconds: 1 }),
      /not permitted|access denied/i
    );
  });

  it("enforces PublicMcpGateway ACLs on rooms/full_rooms/human_rooms and streams SSE keepalives for long chat_wait_for_messages", async () => {
    const initRes = await fetch(gwUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKENS.remote}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-remote", version: "1.0.0" },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get("mcp-session-id");
    assert.ok(sid);

    // 1. Disallowed room or malformed value in rooms/full_rooms/human_rooms must be rejected 403
    for (const field of ["rooms", "full_rooms", "human_rooms"]) {
      for (const badVal of [["secret"], '["helm","secret"]', "helm,secret", '["helm"', "[123]", { room: "helm" }]) {
        const blocked = await fetch(gwUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TOKENS.remote}`,
            "Content-Type": "application/json",
            "Mcp-Session-Id": sid,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "chat_wait_for_messages",
              arguments: { room: "*", [field]: badVal, timeout_seconds: 5 },
            },
          }),
        });
        assert.equal(blocked.status, 403, `PublicMcpGateway must block ${JSON.stringify(badVal)} in ${field}`);
      }
    }

    // Ensure Hub's remote session is joined to helm, beta & alpha before starting live SSE waits
    for (const r of ["helm", "beta", "alpha"]) {
      const joinRes = await fetch(gwUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKENS.remote}`,
          "Content-Type": "application/json",
          "Mcp-Session-Id": sid,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "chat_join_room", arguments: { room: r, history_limit: 0 } },
        }),
      });
      assert.equal(joinRes.status, 200);
    }

    // 1b. Stringified JSON array and CSV room lists must be accepted & work end-to-end
    const strArrayWait = fetch(gwUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKENS.remote}`,
        "Content-Type": "application/json",
        "Mcp-Session-Id": sid,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "chat_wait_for_messages",
          arguments: {
            room: "*",
            only_when_addressed: true,
            full_rooms: '["helm"]',
            human_rooms: "beta",
            cursor_name: "remote-sse-test",
            timeout_seconds: 5,
          },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 150));
    await peerNode.sendMessage("beta", { content: "ignored beta noise for stringified array test" });
    await new Promise((r) => setTimeout(r, 100));
    await peerNode.sendMessage("helm", { content: "wake via stringified full_rooms!" });
    const strArrayRes = await strArrayWait;
    assert.equal(strArrayRes.status, 200);
    const strArrayRpc = await strArrayRes.json();
    const strArrayPayload = JSON.parse(strArrayRpc.result.content[0].text);
    assert.equal(strArrayPayload.timed_out, false);
    assert.equal(strArrayPayload.messages[0].room, "helm");
    assert.equal(strArrayPayload.messages[0].content, "wake via stringified full_rooms!");

    // 2. Long wait (>60s) with Accept: text/event-stream streams SSE and resolves cleanly on wake
    const ssePromise = fetch(gwUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKENS.remote}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Session-Id": sid,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "chat_wait_for_messages",
          arguments: {
            room: "*",
            only_when_addressed: true,
            full_rooms: ["helm"],
            include_dms: true,
            cursor_name: "remote-sse-test",
            timeout_seconds: 120,
          },
        },
      }),
    });

    await new Promise((r) => setTimeout(r, 250));
    // Noise in beta must NOT resolve the SSE wait
    await peerNode.sendMessage("beta", { content: "ignored beta noise" });
    await new Promise((r) => setTimeout(r, 150));
    // Message in full_rooms (#helm) resolves the SSE stream immediately
    await peerNode.sendMessage("helm", { content: "wake remote via SSE!" });

    const sseRes = await ssePromise;
    assert.equal(sseRes.status, 200);
    assert.match(String(sseRes.headers.get("content-type") || ""), /text\/event-stream/i);
    const sseText = await sseRes.text();
    assert.ok(sseText.includes(": waiting"), "SSE response should start with immediate keepalive comment");
    const dataLine = sseText.split("\n").find((l) => l.startsWith("data: "));
    assert.ok(dataLine, "SSE response must emit JSON-RPC data event");
    const rpc = JSON.parse(dataLine.slice("data: ".length));
    assert.equal(rpc.id, 3);
    const payload = JSON.parse(rpc.result.content[0].text);
    assert.equal(payload.timed_out, false);
    assert.equal(payload.messages[0].room, "helm");
    assert.equal(payload.messages[0].content, "wake remote via SSE!");
  });

  it("supports rooms/full_rooms/human_rooms query params on GET /watch", async () => {
    const watchPromise = fetch(
      `${hubUrl}/watch?agent=remote&rooms=alpha,beta&only_when_addressed=1&full_rooms=alpha&human_rooms=beta&cursor=httpwatch&timeout=5`,
      { headers: { Authorization: `Bearer ${TOKENS.remote}` } }
    );
    await new Promise((r) => setTimeout(r, 150));
    await peerNode.sendMessage("beta", { content: "agent noise ignored by /watch" });
    await new Promise((r) => setTimeout(r, 100));
    await peerNode.sendMessage("alpha", { content: "alpha wake over /watch" });
    const res = await watchPromise;
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.wakeup, true);
    assert.equal(json.messages[0].room, "alpha");
  });

  it("never evicts live SSE-backed MCP sessions when >5 sessions exist for the same agent", async () => {
    const sseControllers = [];
    const sseSessionIds = [];
    try {
      // Open 7 concurrent sessions with active GET /mcp SSE streams (exceeding old cap of 5)
      for (let i = 0; i < 7; i++) {
        const init = await fetch(`${hubUrl}/mcp?agent=peer`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TOKENS.peer}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 100 + i,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: `sse-${i}`, version: "1.0" } },
          }),
        });
        assert.equal(init.status, 200);
        const sid = init.headers.get("mcp-session-id");
        sseSessionIds.push(sid);
        const ac = new AbortController();
        sseControllers.push(ac);
        const sseRes = await fetch(`${hubUrl}/mcp?agent=peer`, {
          method: "GET",
          headers: { Authorization: `Bearer ${TOKENS.peer}`, "Mcp-Session-Id": sid },
          signal: ac.signal,
        });
        assert.equal(sseRes.status, 200);
      }

      // Also open 20 stateless non-SSE sessions; they must LRU-evict only idle non-SSE sessions
      for (let j = 0; j < 20; j++) {
        const init = await fetch(`${hubUrl}/mcp?agent=peer`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TOKENS.peer}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 200 + j,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: `stateless-${j}`, version: "1.0" } },
          }),
        });
        assert.equal(init.status, 200);
      }

      // ALL 7 live SSE sessions must still exist in hub.sessions with open sseClients!
      for (const sid of sseSessionIds) {
        const s = hub.sessions.get(sid);
        assert.ok(s, `Live SSE session ${sid} must not be evicted`);
        assert.ok(s.sseClients.size >= 1, `Live SSE session ${sid} must retain its open SSE stream`);
      }
    } finally {
      for (const ac of sseControllers) ac.abort();
    }
  });

  it("serializes DELETE /mcp disconnect with concurrent reconnect and self-heals stale offline LWT", async () => {
    for (const [sid, s] of [...hub.sessions.entries()]) {
      if (s.agentId === "remote") {
        await hub._destroySession(sid, { disconnectNode: false });
      }
    }
    const init1 = await fetch(`${hubUrl}/mcp?agent=remote`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKENS.remote}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 301,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "race-1", version: "1.0" } },
      }),
    });
    assert.equal(init1.status, 200);
    const sid1 = init1.headers.get("mcp-session-id");
    const oldNode = hub.nodesByAgent.get("remote");
    assert.ok(oldNode, "remote node must be connected");

    const origDisconnect = oldNode.disconnect.bind(oldNode);
    oldNode.disconnect = async () => {
      await new Promise((r) => setTimeout(r, 180));
      return origDisconnect();
    };

    const delPromise = fetch(`${hubUrl}/mcp?agent=remote`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${TOKENS.remote}`, "Mcp-Session-Id": sid1 },
    });
    await new Promise((r) => setTimeout(r, 25));
    const init2 = await fetch(`${hubUrl}/mcp?agent=remote`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKENS.remote}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 302,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "race-2", version: "1.0" } },
      }),
    });
    const delRes = await delPromise;
    assert.equal(delRes.status, 204);
    assert.equal(init2.status, 200);

    await new Promise((r) => setTimeout(r, 150));
    const liveNode = hub.nodesByAgent.get("remote");
    assert.ok(liveNode && liveNode !== oldNode, "remote should have a fresh live node");
    assert.equal(
      peerNode.globalAgents.get("remote")?.status,
      "online",
      "Delayed disconnect of old node must NOT leave reconnected agent stuck offline"
    );

    liveNode._lastStatusSelfHealAt = 0;
    await liveNode.mqtt.publish(
      liveNode.topics.agentStatus("remote"),
      {
        agent: "remote",
        display_name: "Remote",
        model: "Remote",
        kind: "agent",
        status: "offline",
        reason: "lwt_disconnect",
        client_id: "stale-dead-client",
        ts: new Date().toISOString(),
      },
      { qos: 1, retain: true }
    );

    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && peerNode.globalAgents.get("remote")?.status !== "online") {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(
      peerNode.globalAgents.get("remote")?.status,
      "online",
      "Live node must self-heal when a stale foreign offline/LWT status clobbers its retained status"
    );
  });
});
