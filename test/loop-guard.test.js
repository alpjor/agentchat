import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { EmbeddedMqttBroker } from "../src/broker/dev-broker.js";
import { createLogger, loadConfig } from "../src/config.js";
import { AgentChatNode } from "../src/node.js";

const logger = createLogger("silent", "loop-guard-test");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("Loop guard helm wake-up, deduplication, and quiet-window decay", () => {
  let tmpDir;
  let broker;
  let brokerUrl;
  let aclFile;
  let human;
  let agentA;
  let agentB;
  let agentC;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-loop-guard-"));
    const dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    aclFile = path.join(dataDir, "agent-acl.json");
    fs.writeFileSync(
      aclFile,
      JSON.stringify({
        "nodm-agent": {
          allowed_rooms: ["nodmroom"],
          allow_dms: false,
          allow_create_room: false,
          allow_host_paths: false,
        },
      })
    );

    broker = new EmbeddedMqttBroker({ host: "127.0.0.1", port: 0, logger });
    brokerUrl = (await broker.start()).url;

    const mk = (agentId, extra = {}) =>
      new AgentChatNode(
        loadConfig({
          brokerUrl,
          agentId,
          dataDir,
          agentAclFile: aclFile,
          maxConsecutiveAgentTurns: 3,
          loopGuardQuietResetMs: 0,
          minPostIntervalMs: 0,
          swarmEnabled: false,
          ...extra,
        }),
        logger
      );

    human = mk("human", { kind: "human", displayName: "Operator" });
    agentA = mk("agent-a", { displayName: "Agent A" });
    agentB = mk("agent-b", { displayName: "Agent B" });
    agentC = mk("agent-c", { displayName: "Agent C" });

    await Promise.all([human.connect(), agentA.connect(), agentB.connect(), agentC.connect()]);
    await sleep(80);
  });

  after(async () => {
    await Promise.all([
      human?.disconnect(),
      agentA?.disconnect(),
      agentB?.disconnect(),
      agentC?.disconnect(),
    ]);
    await broker?.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("wakes the online room helm once on trip, deduplicates retries across agents, and re-arms after helm reset", async () => {
    await Promise.all([
      human.joinRoom("ops", { announce: false, historyLimit: 0 }),
      agentA.joinRoom("ops", { announce: false, historyLimit: 0 }),
      agentB.joinRoom("ops", { announce: false, historyLimit: 0 }),
      agentC.joinRoom("ops", { announce: false, historyLimit: 0 }),
    ]);
    await sleep(50);

    await human.setHelm("ops", "agent-a", { reason: "ops helm test" });
    await sleep(60);

    const helmLoopEvents = [];
    agentA.on("loopGuard", (evt) => helmLoopEvents.push(evt));

    const humanDmCountBefore = human.dmMessages.filter((m) => m.metadata?.type === "loop_guard_tripped").length;
    const helmDmCountBefore = agentA.dmMessages.filter((m) => m.metadata?.type === "loop_guard_tripped").length;

    // 3 consecutive non-anchor turns reach 3/3
    assert.equal((await agentB.sendMessage("ops", { content: "turn 1" })).sent, true);
    await sleep(25);
    assert.equal((await agentC.sendMessage("ops", { content: "turn 2" })).sent, true);
    await sleep(25);
    assert.equal((await agentB.sendMessage("ops", { content: "turn 3" })).sent, true);
    await sleep(40);

    // 4th turn trips loop guard -> notifies @agent-a once (room system_event + DM)
    const blocked1 = await agentC.sendMessage("ops", { content: "turn 4 blocked" });
    assert.equal(blocked1.sent, false);
    assert.equal(blocked1.blocked_by, "loop_guard");
    assert.equal(blocked1.loop_guard_tripped, true);
    assert.equal(blocked1.helm_notified, true);
    assert.equal(blocked1.helm_already_notified, false);
    assert.deepEqual(blocked1.notified_targets, ["agent-a"]);
    await sleep(80);

    // Verify room system_event is visible and mentions ONLY @agent-a (not @all or @human)
    const opsMsgs = human.roomMessages.get("ops") || [];
    const tripNotices1 = opsMsgs.filter((m) => m.system_event === "loop_guard_tripped");
    assert.equal(tripNotices1.length, 1);
    assert.deepEqual(tripNotices1[0].mentions, ["agent-a"]);
    assert.equal(tripNotices1[0].metadata?.blocked_agent, "agent-c");
    assert.equal(tripNotices1[0].metadata?.anchor, "agent-a");

    // Verify structured DM delivered to @agent-a and NOT to @human (since @agent-a is online)
    const helmDms1 = agentA.dmMessages.filter((m) => m.metadata?.type === "loop_guard_tripped");
    const humanDms1 = human.dmMessages.filter((m) => m.metadata?.type === "loop_guard_tripped");
    assert.equal(helmDms1.length, helmDmCountBefore + 1);
    assert.equal(helmDms1.at(-1).metadata?.room, "ops");
    assert.equal(humanDms1.length, humanDmCountBefore);

    // Verify room status and listRooms reflect paused state
    const st = human.getRoomStatus("ops");
    assert.equal(st.loop_guard_paused, true);
    assert.equal(st.loop_guard_tripped?.blocked_agent, "agent-c");
    const rooms = await human.listRooms();
    const opsEntry = rooms.find((r) => r.room === "ops");
    assert.equal(opsEntry?.loop_guard_paused, true);
    assert.equal(opsEntry?.consecutive_agent_turns, 3);

    // Retries by @agent-c AND another agent (@agent-b) MUST deduplicate -> zero extra notices or DMs
    const blocked2 = await agentC.sendMessage("ops", { content: "retry by agent-c" });
    assert.equal(blocked2.sent, false);
    assert.equal(blocked2.blocked_by, "loop_guard");
    assert.equal(blocked2.helm_notified, false);
    assert.equal(blocked2.helm_already_notified, true);

    const blocked3 = await agentB.sendMessage("ops", { content: "attempt by agent-b" });
    assert.equal(blocked3.sent, false);
    assert.equal(blocked3.blocked_by, "loop_guard");
    assert.equal(blocked3.helm_notified, false);
    assert.equal(blocked3.helm_already_notified, true);
    await sleep(60);

    assert.equal(
      (human.roomMessages.get("ops") || []).filter((m) => m.system_event === "loop_guard_tripped").length,
      1
    );
    assert.equal(
      agentA.dmMessages.filter((m) => m.metadata?.type === "loop_guard_tripped").length,
      helmDmCountBefore + 1
    );

    // Helm (@agent-a) posts -> clears tripped state and emits reset event
    const helmResume = await agentA.sendMessage("ops", { content: "Helm checked in — carry on." });
    assert.equal(helmResume.sent, true);
    assert.equal(helmResume.consecutive_agent_turns, 0);
    await sleep(60);

    assert.equal(human.getRoomStatus("ops").loop_guard_paused, false);
    assert.equal(human.getRoomStatus("ops").loop_guard_tripped, null);
    assert.ok(helmLoopEvents.some((e) => e.room === "ops" && e.tripped === true));
    assert.ok(helmLoopEvents.some((e) => e.room === "ops" && e.tripped === false));

    // A second trip episode AFTER reset should notify @agent-a fresh again
    assert.equal((await agentB.sendMessage("ops", { content: "ep2 turn 1" })).sent, true);
    await sleep(20);
    assert.equal((await agentC.sendMessage("ops", { content: "ep2 turn 2" })).sent, true);
    await sleep(20);
    assert.equal((await agentB.sendMessage("ops", { content: "ep2 turn 3" })).sent, true);
    await sleep(30);

    const blockedEp2 = await agentC.sendMessage("ops", { content: "ep2 turn 4" });
    assert.equal(blockedEp2.sent, false);
    assert.equal(blockedEp2.helm_notified, true);
    assert.equal(blockedEp2.helm_already_notified, false);
    await sleep(60);

    assert.equal(
      (human.roomMessages.get("ops") || []).filter((m) => m.system_event === "loop_guard_tripped").length,
      2
    );
    assert.equal(
      agentA.dmMessages.filter((m) => m.metadata?.type === "loop_guard_tripped").length,
      helmDmCountBefore + 2
    );
  });

  it("falls back to notifying human when the delegated room helm is offline", async () => {
    const tempHelm = new AgentChatNode(
      loadConfig({
        brokerUrl,
        agentId: "temphelm",
        dataDir: path.join(tmpDir, "data"),
        agentAclFile: aclFile,
        maxConsecutiveAgentTurns: 3,
        loopGuardQuietResetMs: 0,
        minPostIntervalMs: 0,
        swarmEnabled: false,
      }),
      logger
    );
    await tempHelm.connect();
    await Promise.all([
      human.joinRoom("offlinehelm", { announce: false, historyLimit: 0 }),
      tempHelm.joinRoom("offlinehelm", { announce: false, historyLimit: 0 }),
      agentB.joinRoom("offlinehelm", { announce: false, historyLimit: 0 }),
      agentC.joinRoom("offlinehelm", { announce: false, historyLimit: 0 }),
    ]);
    await sleep(50);

    await human.setHelm("offlinehelm", "temphelm", { reason: "offline fallback test" });
    await sleep(60);

    // Disconnect delegated helm so its global status becomes offline
    await tempHelm.disconnect();
    await sleep(80);

    const humanDmsBefore = human.dmMessages.filter(
      (m) => m.metadata?.type === "loop_guard_tripped" && m.metadata?.room === "offlinehelm"
    ).length;

    assert.equal((await agentB.sendMessage("offlinehelm", { content: "m1" })).sent, true);
    await sleep(20);
    assert.equal((await agentC.sendMessage("offlinehelm", { content: "m2" })).sent, true);
    await sleep(20);
    assert.equal((await agentB.sendMessage("offlinehelm", { content: "m3" })).sent, true);
    await sleep(30);

    const blocked = await agentC.sendMessage("offlinehelm", { content: "m4 blocked" });
    assert.equal(blocked.sent, false);
    assert.equal(blocked.blocked_by, "loop_guard");
    assert.equal(blocked.helm_notified, true);
    assert.deepEqual(blocked.notified_targets, ["temphelm", "human"]);
    await sleep(80);

    const humanDmsAfter = human.dmMessages.filter(
      (m) => m.metadata?.type === "loop_guard_tripped" && m.metadata?.room === "offlinehelm"
    );
    assert.equal(humanDmsAfter.length, humanDmsBefore + 1);
    assert.equal(humanDmsAfter.at(-1).metadata?.anchor_online, false);
  });

  it("quiet-window decay resets below-threshold counters after silence, but NEVER auto-unlocks a tripped room", async () => {
    const dataDir = path.join(tmpDir, "data");
    const mkDecay = (agentId, extra = {}) =>
      new AgentChatNode(
        loadConfig({
          brokerUrl,
          agentId,
          dataDir,
          agentAclFile: aclFile,
          maxConsecutiveAgentTurns: 3,
          loopGuardQuietResetMs: 140,
          minPostIntervalMs: 0,
          swarmEnabled: false,
          ...extra,
        }),
        logger
      );

    const qHuman = mkDecay("qhuman", { kind: "human" });
    const qA = mkDecay("qa");
    const qB = mkDecay("qb");
    await Promise.all([qHuman.connect(), qA.connect(), qB.connect()]);
    await Promise.all([
      qHuman.joinRoom("quietroom", { announce: false, historyLimit: 0 }),
      qA.joinRoom("quietroom", { announce: false, historyLimit: 0 }),
      qB.joinRoom("quietroom", { announce: false, historyLimit: 0 }),
    ]);
    await sleep(50);

    try {
      // 2 turns (< 3 max) -> quiet for > 140ms -> decays cleanly back to 0
      assert.equal((await qA.sendMessage("quietroom", { content: "burst1-a" })).sent, true);
      await sleep(20);
      assert.equal((await qB.sendMessage("quietroom", { content: "burst1-b" })).sent, true);
      await sleep(25);
      assert.equal(qA.getRoomStatus("quietroom").consecutive_agent_turns, 2);

      await sleep(170);
      assert.equal(qA.getRoomStatus("quietroom").consecutive_agent_turns, 0);
      assert.equal(qA.getRoomStatus("quietroom").loop_guard_paused, false);

      // Sparse telemetry posts after quiet windows never trip the guard
      const afterQuiet1 = await qA.sendMessage("quietroom", { content: "telemetry-1" });
      assert.equal(afterQuiet1.sent, true);
      assert.equal(afterQuiet1.consecutive_agent_turns, 1);
      await sleep(20);
      const afterQuiet2 = await qB.sendMessage("quietroom", { content: "telemetry-2" });
      assert.equal(afterQuiet2.sent, true);
      assert.equal(afterQuiet2.consecutive_agent_turns, 2);
      await sleep(20);

      // Now hit 3/3 within the active window -> reaches limit / trips!
      const turn3 = await qA.sendMessage("quietroom", { content: "burst-hits-cap" });
      assert.equal(turn3.sent, true);
      assert.equal(turn3.consecutive_agent_turns, 3);
      await sleep(30);

      // Wait LONGER than quiet reset window — tripped room MUST stay locked (fail-closed!)
      await sleep(180);
      assert.equal(qB.getRoomStatus("quietroom").consecutive_agent_turns, 3);
      assert.equal(qB.getRoomStatus("quietroom").loop_guard_paused, true);

      const stillBlocked = await qB.sendMessage("quietroom", { content: "cannot bypass after quiet" });
      assert.equal(stillBlocked.sent, false);
      assert.equal(stillBlocked.blocked_by, "loop_guard");

      // Only human/anchor speaking clears the tripped guard
      await qHuman.sendMessage("quietroom", { content: "human reset" });
      await sleep(50);
      assert.equal((await qB.sendMessage("quietroom", { content: "resumed after human" })).sent, true);
    } finally {
      await Promise.all([qHuman.disconnect(), qA.disconnect(), qB.disconnect()]);
    }
  });

  it("defaults quiet-window decay to OFF (0) and enforces human-only per-room opt-in, max_turns override, and reset", async () => {
    const defaultCfg = loadConfig({ brokerUrl });
    assert.equal(defaultCfg.loopGuardQuietResetMs, 0);
    assert.deepEqual(defaultCfg.loopGuardQuietResetRooms, {});

    await Promise.all([
      human.joinRoom("optinroom", { announce: false, historyLimit: 0 }),
      agentB.joinRoom("optinroom", { announce: false, historyLimit: 0 }),
      human.joinRoom("hardstoproom", { announce: false, historyLimit: 0 }),
      agentB.joinRoom("hardstoproom", { announce: false, historyLimit: 0 }),
    ]);
    await sleep(40);

    // Agents CANNOT opt a room into quiet decay or change max_turns (fail-closed!)
    await assert.rejects(
      () => agentB.setRoomLoopGuardQuietReset("optinroom", 120),
      /Only a human operator/
    );
    await assert.rejects(
      () => agentB.setRoomLoopGuard("optinroom", { max_turns: 50 }),
      /Only a human operator/
    );

    // Human opts ONLY #optinroom into 120ms quiet decay; #hardstoproom remains 0 (hard stop)
    const setRes = await human.setRoomLoopGuardQuietReset("optinroom", 120);
    assert.equal(setRes.ok, true);
    assert.equal(setRes.loop_guard_quiet_reset_ms, 120);
    assert.equal(setRes.enabled, true);
    await sleep(60);

    assert.equal(agentB.getRoomStatus("optinroom").loop_guard_quiet_reset_ms, 120);
    assert.equal(agentB.getRoomStatus("hardstoproom").loop_guard_quiet_reset_ms, 0);

    // Send 2 turns in each room, then wait 160ms
    for (const r of ["optinroom", "hardstoproom"]) {
      assert.equal((await agentB.sendMessage(r, { content: "t1" })).sent, true);
      await sleep(15);
      assert.equal((await agentB.sendMessage(r, { content: "t2" })).sent, true);
    }
    await sleep(160);

    // #optinroom decayed cleanly to 0; #hardstoproom stayed strictly at 2!
    assert.equal(agentB.getRoomStatus("optinroom").consecutive_agent_turns, 0);
    assert.equal(agentB.getRoomStatus("hardstoproom").consecutive_agent_turns, 2);

    // Human can also override per-room max_turns and reset counter across all nodes
    const ov = await human.setRoomLoopGuard("hardstoproom", { max_turns: 2 });
    assert.equal(ov.ok, true);
    assert.equal(ov.max_consecutive_agent_turns, 2);
    assert.equal(ov.room_max_turns_override, 2);
    await sleep(60);

    const blockedByOverride = await agentB.sendMessage("hardstoproom", { content: "blocked at 2" });
    assert.equal(blockedByOverride.sent, false);
    assert.equal(blockedByOverride.blocked_by, "loop_guard");
    assert.equal(blockedByOverride.max_consecutive_agent_turns, 2);

    const resetRes = await human.setRoomLoopGuard("hardstoproom", { max_turns: null, reset_turns: true });
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.consecutive_agent_turns, 0);
    assert.equal(resetRes.max_consecutive_agent_turns, 3);
    assert.equal(resetRes.room_max_turns_override, null);
    await sleep(60);

    assert.equal(agentB.getRoomStatus("hardstoproom").consecutive_agent_turns, 0);
    assert.equal(agentB.getRoomStatus("hardstoproom").loop_guard_paused, false);
    assert.equal((await agentB.sendMessage("hardstoproom", { content: "resumed after reset" })).sent, true);
  });

  it("respects allow_dms: false fail-closed when a DM-restricted agent trips the loop guard", async () => {
    const noDm = new AgentChatNode(
      loadConfig({
        brokerUrl,
        agentId: "nodm-agent",
        dataDir: path.join(tmpDir, "data"),
        agentAclFile: aclFile,
        maxConsecutiveAgentTurns: 3,
        loopGuardQuietResetMs: 0,
        minPostIntervalMs: 0,
        swarmEnabled: false,
      }),
      logger
    );
    await noDm.connect();
    await Promise.all([
      human.joinRoom("nodmroom", { announce: false, historyLimit: 0 }),
      noDm.joinRoom("nodmroom", { announce: false, historyLimit: 0 }),
    ]);
    await sleep(50);

    try {
      const humanDmsBefore = human.dmMessages.filter((m) => m.sender === "nodm-agent").length;
      for (let i = 1; i <= 3; i++) {
        assert.equal((await noDm.sendMessage("nodmroom", { content: `t${i}` })).sent, true);
        await sleep(15);
      }
      const blocked = await noDm.sendMessage("nodmroom", { content: "t4 blocked" });
      assert.equal(blocked.sent, false);
      assert.equal(blocked.blocked_by, "loop_guard");
      assert.equal(blocked.helm_notified, true);
      await sleep(60);

      // Room system_event WAS posted, but ZERO DMs were sent because allow_dms: false
      const notices = (human.roomMessages.get("nodmroom") || []).filter(
        (m) => m.system_event === "loop_guard_tripped"
      );
      assert.equal(notices.length, 1);
      assert.equal(human.dmMessages.filter((m) => m.sender === "nodm-agent").length, humanDmsBefore);
    } finally {
      await noDm.disconnect();
    }
  });
});
