#!/usr/bin/env node
/**
 * Manage hot-reloaded per-agent room allowlists & public gateway eligibility
 * in data/agent-acl.json (chmod 600).
 *
 * Changes take effect immediately in both AgentChatNode (auto-unsubscribing revoked rooms)
 * and the hardened public MCP gateway (127.0.0.1:3857).
 *
 * Usage:
 *   node scripts/agent-rooms.js list [agent]
 *   node scripts/agent-rooms.js grant <agent> <room> [room2 ...] [--public]
 *   node scripts/agent-rooms.js revoke <agent> <room> [room2 ...]
 *   node scripts/agent-rooms.js public-enable <agent>
 *   node scripts/agent-rooms.js public-disable <agent>
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderMosquittoAcl } from "../src/broker/mosquitto-acl.js";
import { sanitizeSegment } from "../src/protocol.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ACL_FILE = path.resolve(
  process.env.AGENTCHAT_AGENT_ACL_FILE || path.join(ROOT, "data", "agent-acl.json")
);

function loadAcl() {
  if (!fs.existsSync(ACL_FILE)) return {};
  return JSON.parse(fs.readFileSync(ACL_FILE, "utf8"));
}

function saveAcl(data) {
  fs.mkdirSync(path.dirname(ACL_FILE), { recursive: true });
  const tmp = `${ACL_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, ACL_FILE);
}

function usage() {
  console.error("Usage:");
  console.error("  node scripts/agent-rooms.js list [agent]");
  console.error("  node scripts/agent-rooms.js grant <agent> <room> [room2 ...] [--public]");
  console.error("  node scripts/agent-rooms.js revoke <agent> <room> [room2 ...]");
  console.error("  node scripts/agent-rooms.js public-enable <agent>");
  console.error("  node scripts/agent-rooms.js public-disable <agent>");
  console.error(
    "  node scripts/agent-rooms.js sync-mosquitto-acl [--config <file>] [--rooms <r1,r2>] [--out <acl.conf>]"
  );
  process.exit(1);
}

function getFlagValue(argv, name) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith(`${name}=`)) return argv[i].slice(name.length + 1);
  }
  return null;
}

const rawArgs = process.argv.slice(2);
const cmd = rawArgs[0];
const flagPublic = rawArgs.includes("--public");
const valueFlags = new Set(["--config", "--out", "--rooms", "--agents", "--prefix"]);
const positional = [];
for (let i = 1; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (valueFlags.has(a)) {
    i++;
    continue;
  }
  if (a.startsWith("--")) continue;
  positional.push(a);
}
const [rawAgent, ...rawRooms] = positional;

if (!cmd) usage();

const acl = loadAcl();
// Agent entries may sit at the top level or under "agents", as in every ACL loader in src/
const agentsMap = acl.agents && typeof acl.agents === "object" ? acl.agents : acl;

if (cmd === "list") {
  if (rawAgent) {
    const agent = sanitizeSegment(rawAgent.replace(/^@/, ""), "agent");
    const entry = agentsMap[agent] || null;
    console.log(JSON.stringify({ agent, policy: entry || "unrestricted" }, null, 2));
  } else {
    console.log(JSON.stringify(acl, null, 2));
  }
  process.exit(0);
}

if (cmd === "sync-mosquitto-acl") {
  const cfgPathRaw = getFlagValue(rawArgs, "--config") || process.env.AGENTCHAT_CONFIG || "";
  let cfg = {};
  if (cfgPathRaw && fs.existsSync(path.resolve(cfgPathRaw))) {
    cfg = JSON.parse(fs.readFileSync(path.resolve(cfgPathRaw), "utf8"));
  } else {
    for (const candidate of ["config.local.json", "examples/agentchat.config.json"]) {
      const p = path.join(ROOT, candidate);
      if (fs.existsSync(p)) {
        cfg = JSON.parse(fs.readFileSync(p, "utf8"));
        break;
      }
    }
  }
  const agents = Object.keys(cfg.agents || {});
  const extraAgents = getFlagValue(rawArgs, "--agents");
  if (extraAgents) agents.push(...extraAgents.split(",").map((s) => s.trim()).filter(Boolean));
  const rooms = Array.isArray(cfg.defaultRooms) ? [...cfg.defaultRooms] : ["general"];
  const extraRooms = getFlagValue(rawArgs, "--rooms");
  if (extraRooms) rooms.push(...extraRooms.split(",").map((s) => s.trim()).filter(Boolean));
  const roomsDir = path.join(path.dirname(ACL_FILE), "rooms");
  if (fs.existsSync(roomsDir)) {
    for (const f of fs.readdirSync(roomsDir)) {
      if (f.endsWith(".jsonl") && !f.endsWith(".reactions.jsonl")) {
        rooms.push(f.slice(0, -".jsonl".length));
      }
    }
  }
  const prefix = getFlagValue(rawArgs, "--prefix") || cfg.topicPrefix || "agentchat/v1";
  const rendered = renderMosquittoAcl(acl, { agents, rooms, prefix });
  const outPath = getFlagValue(rawArgs, "--out");
  if (outPath) {
    const resolvedOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    const tmp = `${resolvedOut}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, rendered.content, { mode: 0o644 });
    fs.renameSync(tmp, resolvedOut);
    console.log(
      JSON.stringify(
        {
          ok: true,
          out: resolvedOut,
          agents: rendered.agents.length,
          rooms: rendered.rooms.length,
          warnings: rendered.warnings,
        },
        null,
        2
      )
    );
  } else {
    process.stdout.write(rendered.content);
  }
  process.exit(0);
}

if ((cmd === "public-enable" || cmd === "public-disable") && rawAgent) {
  const agent = sanitizeSegment(rawAgent.replace(/^@/, ""), "agent");
  const entry = agentsMap[agent] || {
    public_gateway: false,
    allowed_rooms: [],
    allow_create_room: false,
    allow_host_paths: false,
  };
  entry.public_gateway = cmd === "public-enable";
  agentsMap[agent] = entry;
  saveAcl(acl);
  console.log(
    JSON.stringify(
      {
        ok: true,
        action: cmd,
        agent,
        public_gateway: entry.public_gateway,
        allowed_rooms: entry.allowed_rooms,
        acl_file: ACL_FILE,
      },
      null,
      2
    )
  );
  process.exit(0);
}

if ((cmd === "grant" || cmd === "revoke") && rawAgent && rawRooms.length > 0) {
  const agent = sanitizeSegment(rawAgent.replace(/^@/, ""), "agent");
  const rooms = rawRooms.map((r) => sanitizeSegment(r, "room"));
  const entry = agentsMap[agent] || {
    public_gateway: flagPublic,
    allowed_rooms: [],
    allow_create_room: false,
    allow_host_paths: false,
  };
  if (flagPublic) entry.public_gateway = true;
  const set = new Set((entry.allowed_rooms || []).map((r) => sanitizeSegment(r, "room")));
  if (cmd === "grant") {
    for (const r of rooms) set.add(r);
  } else {
    for (const r of rooms) set.delete(r);
  }
  entry.allowed_rooms = [...set].sort();
  agentsMap[agent] = entry;
  saveAcl(acl);
  console.log(
    JSON.stringify(
      {
        ok: true,
        action: cmd,
        agent,
        changed: rooms,
        public_gateway: Boolean(entry.public_gateway),
        allowed_rooms: entry.allowed_rooms,
        acl_file: ACL_FILE,
      },
      null,
      2
    )
  );
  process.exit(0);
}

usage();
