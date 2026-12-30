import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseBrokerAgentAcl } from "../src/broker/dev-broker.js";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts/agent-rooms.js");
const LAYOUTS = {
  "top-level entries": (agents) => ({ ...agents, room_acls: { ops: { allowed_members: ["human"] } } }),
  'entries under "agents"': (agents) => ({ agents, room_acls: { ops: { allowed_members: ["human"] } } }),
};

describe("scripts/agent-rooms.js", () => {
  let tmpDir;
  let aclFile;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentchat-agent-rooms-"));
    aclFile = path.join(tmpDir, "agent-acl.json");
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const run = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [SCRIPT, ...args], {
        encoding: "utf8",
        env: { ...process.env, AGENTCHAT_AGENT_ACL_FILE: aclFile },
      })
    );
  const readAcl = () => JSON.parse(fs.readFileSync(aclFile, "utf8"));
  const effectiveRooms = (agent) => [...parseBrokerAgentAcl(readAcl()).agents.get(agent).allowedRooms].sort();

  for (const [name, layout] of Object.entries(LAYOUTS)) {
    it(`grant, revoke, list and public-enable change the ACLs in effect with ${name}`, () => {
      const original = layout({ bot: { allowed_rooms: ["general", "secret"], allow_dms: false } });
      fs.writeFileSync(aclFile, JSON.stringify(original));

      run("revoke", "bot", "secret");
      assert.deepEqual(effectiveRooms("bot"), ["general"]);
      run("grant", "bot", "workspace");
      assert.deepEqual(effectiveRooms("bot"), ["general", "workspace"]);
      run("grant", "newbot", "general");
      assert.deepEqual(effectiveRooms("newbot"), ["general"]);

      run("public-enable", "bot");
      const { policy } = run("list", "bot");
      assert.equal(policy.public_gateway, true);
      assert.equal(policy.allow_dms, false);

      // Nothing else in the file moves
      assert.deepEqual(Object.keys(readAcl()).sort(), Object.keys(layout({ bot: {}, newbot: {} })).sort());
      assert.deepEqual(readAcl().room_acls, original.room_acls);
    });
  }
});
