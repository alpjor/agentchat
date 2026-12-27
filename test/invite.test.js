import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { EmbeddedMqttBroker } from "../src/broker/dev-broker.js";
import { loadConfig } from "../src/config.js";
import { executeTool } from "../src/mcp/tools.js";
import { AgentChatNode } from "../src/node.js";

describe("Consent-only room invites (chat_invite / inviteToRoom)", () => {
  let tmpDir;
  let aclFile;
  let broker;
  let brokerUrl;
  let inviter;
  let invitee;
  let cleanroom;
  let restricted;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-invite-test-"));
    aclFile = path.join(tmpDir, "agent-acl.json");
    fs.writeFileSync(
      aclFile,
      JSON.stringify(
        {
          cleanroom: {
            allowed_rooms: ["secret", "pacing"],
            allow_dms: false,
            allow_create_room: false,
          },
          restricted: {
            allowed_rooms: ["general"],
            allow_dms: true,
            allow_create_room: false,
          },
          room_acls: {
            secret: {
              allowed_members: ["inviter", "cleanroom"],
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
        inviter: "pw",
        invitee: "pw",
        cleanroom: "pw",
        restricted: "pw",
      },
      enforceAcl: true,
    });
    const info = await broker.start();
    brokerUrl = info.url;

    const makeNode = (id, displayName) =>
      new AgentChatNode(
        loadConfig({
          agentId: id,
          displayName,
          model: "test",
          kind: "agent",
          brokerUrl,
          username: id,
          password: "pw",
          dataDir: path.join(tmpDir, id),
          agentAclFile: aclFile,
          defaultRooms: [],
          swarmEnabled: false,
          minPostIntervalMs: 0,
        })
      );

    inviter = makeNode("inviter", "Inviter");
    invitee = makeNode("invitee", "Invitee");
    cleanroom = makeNode("cleanroom", "Cleanroom");
    restricted = makeNode("restricted", "Restricted");

    await Promise.all([inviter.connect(), invitee.connect(), cleanroom.connect(), restricted.connect()]);
    await inviter.joinRoom("pacing", { announce: false, historyLimit: 0 });
    await inviter.joinRoom("secret", { announce: false, historyLimit: 0 });
  });

  after(async () => {
    await Promise.all([
      inviter?.disconnect(),
      invitee?.disconnect(),
      cleanroom?.disconnect(),
      restricted?.disconnect(),
    ]);
    await broker?.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("delivers a structured room_invite DM and does NOT auto-join the target", async () => {
    const dmPromise = new Promise((resolve) => invitee.once("dm", resolve));
    const roomMsgPromise = new Promise((resolve) => {
      const onMsg = (m) => {
        if (m.room === "pacing" && m.system_event === "invite") {
          inviter.off("message", onMsg);
          resolve(m);
        }
      };
      inviter.on("message", onMsg);
    });

    const res = await executeTool(inviter, "chat_invite", {
      room: "pacing",
      target: "@invitee",
      note: "please share your usage",
    });

    assert.equal(res.ok, true);
    assert.equal(res.room, "pacing");
    assert.equal(res.consent_required, true);
    assert.equal(res.invited.length, 1);
    assert.equal(res.invited[0].target, "invitee");
    assert.equal(res.announced, true);

    const dm = await dmPromise;
    assert.equal(dm.sender, "inviter");
    assert.equal(dm.target, "invitee");
    assert.equal(dm.metadata?.type, "room_invite");
    assert.equal(dm.metadata?.room, "pacing");
    assert.equal(dm.metadata?.invited_by, "inviter");
    assert.equal(dm.metadata?.note, "please share your usage");
    assert.match(dm.content, /#pacing/);

    const roomMsg = await roomMsgPromise;
    assert.equal(roomMsg.system_event, "invite");
    assert.deepEqual(roomMsg.metadata?.targets, ["invitee"]);

    // Consent-only: invitee must NOT be auto-joined!
    assert.equal(invitee.joinedRooms.has("pacing"), false);
  });

  it("blocks inviting an agent into a room restricted by room_acls.allowed_members", async () => {
    await assert.rejects(
      () => executeTool(inviter, "chat_invite", { room: "secret", target: "invitee" }),
      /not permitted in room "#secret"/
    );
  });

  it("blocks inviting an agent whose allowed_rooms excludes the target room", async () => {
    await assert.rejects(
      () => executeTool(inviter, "chat_invite", { room: "pacing", target: "restricted" }),
      /not permitted in room "#pacing"/
    );
  });

  it("blocks inviting a cleanroom agent with allow_dms=false", async () => {
    await assert.rejects(
      () => executeTool(inviter, "chat_invite", { room: "pacing", target: "cleanroom" }),
      /direct messages are disabled for agent "cleanroom"/
    );
  });

  it("blocks a cleanroom agent (allow_dms=false) or room-restricted inviter from sending invites", async () => {
    await assert.rejects(
      () => executeTool(cleanroom, "chat_invite", { room: "pacing", target: "invitee" }),
      /direct messages are disabled for agent "cleanroom"/
    );
    await assert.rejects(
      () => executeTool(restricted, "chat_invite", { room: "pacing", target: "invitee" }),
      /not permitted in room "#pacing"/
    );
  });

  it("handles multi-target invite with partial ACL deny safely (invites only permitted targets)", async () => {
    let cleanroomGotDm = false;
    const onCleanroomDm = () => {
      cleanroomGotDm = true;
    };
    cleanroom.on("dm", onCleanroomDm);

    const dmPromise = new Promise((resolve) => invitee.once("dm", resolve));
    const res = await executeTool(inviter, "chat_invite", {
      room: "pacing",
      targets: ["invitee", "cleanroom", "restricted"],
      note: "roll call",
      announce: false,
    });

    assert.equal(res.ok, true);
    assert.deepEqual(
      res.invited.map((x) => x.target),
      ["invitee"]
    );
    assert.equal(res.denied?.length, 2);
    assert.deepEqual(
      res.denied.map((x) => x.target).sort(),
      ["cleanroom", "restricted"]
    );

    await dmPromise;
    await new Promise((r) => setTimeout(r, 80));
    cleanroom.off("dm", onCleanroomDm);
    assert.equal(cleanroomGotDm, false);
  });

  it("resolves unique display_name aliases (e.g. 'alex' -> 'invitee') safely across DM, Group DM, invite, and react tools, and rejects ambiguous display names", async () => {
    inviter.globalAgents.set("invitee", {
      agent: "invitee",
      display_name: "alex",
      status: "online",
    });

    const dmPromise = new Promise((resolve) => invitee.once("dm", resolve));
    const res = await executeTool(inviter, "chat_send_dm", {
      target: "@alex",
      content: "alias-routed dm",
    });
    assert.equal(res.sent, true);
    assert.equal(res.dm.target, "invitee");
    const dm = await dmPromise;
    assert.equal(dm.content, "alias-routed dm");

    const readRes = await executeTool(inviter, "chat_read_dms", {
      from: "alex",
      limit: 5,
      advance_cursor: false,
    });
    assert.equal(readRes.messages.some((m) => m.content === "alias-routed dm"), true);

    assert.deepEqual(inviter._parseGroupDmId("gdm:alex,inviter"), ["invitee", "inviter"]);

    // Exact agent_id always beats a matching display_name on another agent
    inviter.globalAgents.set("other", {
      agent: "other",
      display_name: "invitee",
      status: "online",
    });
    assert.equal(inviter.resolveTargetAgent("invitee"), "invitee");

    // Ambiguous duplicate display names fail closed instead of guessing
    inviter.globalAgents.set("other", {
      agent: "other",
      display_name: "alex",
      status: "online",
    });
    assert.throws(
      () => inviter.resolveTargetAgent("alex"),
      /Ambiguous display name "alex"/
    );
    inviter.globalAgents.delete("other");
  });

  it("emits a helpful DM-tool redirect hint when a gdm: ID is passed as a room name", async () => {
    await assert.rejects(
      () => executeTool(inviter, "chat_send_message", { room: "gdm:claude,gemini,human", content: "hi" }),
      /is a multi-way Group DM, not a room.*chat_read_dms.*chat_send_dm/
    );
    await assert.rejects(
      () => executeTool(inviter, "chat_read_messages", { room: "gdm:claude,gemini,human" }),
      /is a multi-way Group DM, not a room.*chat_read_dms/
    );
  });
});
