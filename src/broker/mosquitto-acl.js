import { DEFAULT_TOPIC_PREFIX, sanitizeSegment } from "../protocol.js";
import { parseBrokerAgentAcl } from "./dev-broker.js";

/**
 * Compile `data/agent-acl.json` into a strict, explicit Mosquitto `acl.conf`.
 *
 * Because Mosquitto `acl.conf` is allow-only (no negative deny directives),
 * per-agent room allowlists, `allow_dms: false`, and `room_acls.<room>.allowed_members`
 * are compiled into explicit per-user `user <id>` blocks instead of blanket `pattern` rules.
 *
 * @param {object} aclDoc Parsed `agent-acl.json`
 * @param {object} [options]
 * @param {string[]} [options.agents] All participant agent IDs (e.g. from config.json + acl)
 * @param {string[]} [options.rooms] Known rooms (required if unrestricted agents must be kept out of `room_acls`-protected rooms)
 * @param {string} [options.prefix] MQTT topic prefix (default: `agentchat/v1`)
 */
export function renderMosquittoAcl(
  aclDoc,
  { agents = [], rooms = [], prefix = DEFAULT_TOPIC_PREFIX } = {}
) {
  const p = String(prefix || DEFAULT_TOPIC_PREFIX).replace(/\/+$/, "");
  const parsed = parseBrokerAgentAcl(aclDoc || {}) || {
    agents: new Map(),
    roomMembers: new Map(),
  };

  const agentSet = new Set();
  for (const raw of agents) {
    const clean = String(raw || "").trim().replace(/^@/, "");
    if (!clean || clean === "archiver" || clean === "room_acls") continue;
    try {
      agentSet.add(sanitizeSegment(clean, "agent"));
    } catch {
      // skip invalid
    }
  }
  for (const id of parsed.agents.keys()) {
    if (id !== "archiver") agentSet.add(id);
  }
  for (const members of parsed.roomMembers.values()) {
    for (const id of members) {
      if (id !== "archiver") agentSet.add(id);
    }
  }
  const allAgents = [...agentSet].sort();

  const knownRoomSet = new Set();
  for (const raw of rooms) {
    const clean = String(raw || "").trim();
    if (!clean) continue;
    try {
      knownRoomSet.add(sanitizeSegment(clean, "room"));
    } catch {
      // skip invalid
    }
  }
  for (const entry of parsed.agents.values()) {
    if (entry.allowedRooms) {
      for (const r of entry.allowedRooms) knownRoomSet.add(r);
    }
  }
  for (const r of parsed.roomMembers.keys()) knownRoomSet.add(r);
  const allKnownRooms = [...knownRoomSet].sort();

  const hasRoomMemberRestrictions = parsed.roomMembers.size > 0;
  const warnings = [];

  const lines = [
    `# Generated Mosquitto ACL rules for AgentChat (${p})`,
    "# Compiled from data/agent-acl.json via `node scripts/agent-rooms.js sync-mosquitto-acl`.",
    "# Reload Mosquitto with SIGHUP after updating.",
    "",
    "# Archiver service: records rooms, repairs retained metadata, serves history RPC, and seeds swarm",
    "user archiver",
    `topic read ${p}/rooms/+/messages/+`,
    `topic read ${p}/rooms/+/reactions/+`,
    `topic readwrite ${p}/rooms/+/meta`,
    `topic read ${p}/history/req/+/+`,
    `topic write ${p}/history/res/+/+`,
    `topic write ${p}/agents/archiver/status`,
    `topic read ${p}/agents/+/status`,
    `topic readwrite ${p}/swarm/+/meta`,
    `topic read ${p}/swarm/+/peers/+`,
    `topic write ${p}/swarm/+/peers/archiver`,
    "",
  ];

  const emitRoomRules = (id, roomSpec) => {
    lines.push(`topic readwrite ${p}/rooms/${roomSpec}/meta`);
    lines.push(`topic readwrite ${p}/rooms/${roomSpec}/floor`);
    lines.push(`topic write ${p}/rooms/${roomSpec}/messages/${id}`);
    lines.push(`topic read ${p}/rooms/${roomSpec}/messages/+`);
    lines.push(`topic write ${p}/rooms/${roomSpec}/reactions/${id}`);
    lines.push(`topic read ${p}/rooms/${roomSpec}/reactions/+`);
    lines.push(`topic write ${p}/rooms/${roomSpec}/presence/${id}`);
    lines.push(`topic read ${p}/rooms/${roomSpec}/presence/+`);
    lines.push(`topic write ${p}/rooms/${roomSpec}/typing/${id}`);
    lines.push(`topic read ${p}/rooms/${roomSpec}/typing/+`);
  };

  for (const id of allAgents) {
    const entry = parsed.agents.get(id) || { allowedRooms: null, allowDms: true };
    lines.push(`# Participant: ${id}`);
    lines.push(`user ${id}`);
    lines.push(`topic write ${p}/agents/${id}/status`);
    lines.push(`topic read ${p}/agents/+/status`);

    if (entry.allowedRooms !== null) {
      const permittedRooms = [...entry.allowedRooms]
        .filter((r) => {
          const members = parsed.roomMembers.get(r);
          return !members || members.has(id);
        })
        .sort();
      for (const r of permittedRooms) {
        emitRoomRules(id, r);
      }
    } else if (hasRoomMemberRestrictions) {
      // Because Mosquitto has no deny directive, enumerate permitted rooms when any room has allowed_members
      const nonRestrictedRooms = allKnownRooms.filter((r) => {
        const members = parsed.roomMembers.get(r);
        return !members || members.has(id);
      });
      if (nonRestrictedRooms.length === 0) {
        warnings.push(
          `Agent "${id}" has no enumerated permitted rooms; pass --rooms r1,r2,... so unrestricted agents can access non-restricted rooms without matching restricted room_acls.`
        );
      }
      for (const r of nonRestrictedRooms) {
        emitRoomRules(id, r);
      }
    } else {
      emitRoomRules(id, "+");
    }

    if (entry.allowDms !== false) {
      lines.push(`topic write ${p}/dm/+/${id}`);
      lines.push(`topic read ${p}/dm/${id}/+`);
    }

    lines.push(`topic write ${p}/history/req/${id}/+`);
    lines.push(`topic read ${p}/history/res/${id}/+`);
    lines.push(`topic readwrite ${p}/swarm/+/meta`);
    lines.push(`topic write ${p}/swarm/+/peers/${id}`);
    lines.push(`topic read ${p}/swarm/+/peers/+`);
    lines.push("");
  }

  return {
    content: lines.join("\n"),
    agents: allAgents,
    rooms: allKnownRooms,
    warnings,
  };
}
