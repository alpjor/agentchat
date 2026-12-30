import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { EventEmitter } from "node:events";
import {
  MqttPacketParser,
  PacketType,
  encodeConnack,
  encodePingresp,
  encodePuback,
  encodePublish,
  encodeSuback,
  encodeUnsuback,
} from "../mqtt/packets.js";
import { readAclFile } from "../acl-file.js";
import { DEFAULT_TOPIC_PREFIX, mqttTopicMatches, sanitizeSegment } from "../protocol.js";

/**
 * Parse an `agent-acl.json` object into normalized lookup maps for broker-level
 * room and DM enforcement.
 */
export function parseBrokerAgentAcl(rawDoc) {
  if (!rawDoc || typeof rawDoc !== "object") return null;
  const agentsMap =
    rawDoc.agents && typeof rawDoc.agents === "object" ? rawDoc.agents : rawDoc;
  const agents = new Map();
  for (const [rawId, entry] of Object.entries(agentsMap)) {
    if (rawId === "room_acls" || !entry || typeof entry !== "object") continue;
    let id;
    try {
      id = sanitizeSegment(rawId, "agent");
    } catch {
      continue;
    }
    let allowedRooms = null;
    if (Array.isArray(entry.allowed_rooms)) {
      allowedRooms = new Set();
      for (const r of entry.allowed_rooms) {
        const s = String(r || "").trim();
        if (!s) continue;
        try {
          allowedRooms.add(sanitizeSegment(s, "room"));
        } catch {
          // skip invalid room name
        }
      }
    }
    agents.set(id, {
      allowedRooms,
      allowDms: entry.allow_dms !== undefined ? Boolean(entry.allow_dms) : true,
    });
  }
  const roomMembers = new Map();
  if (rawDoc.room_acls && typeof rawDoc.room_acls === "object") {
    for (const [rawRoom, cfg] of Object.entries(rawDoc.room_acls)) {
      if (!cfg || typeof cfg !== "object" || !Array.isArray(cfg.allowed_members)) continue;
      let cleanRoom;
      try {
        cleanRoom = sanitizeSegment(rawRoom, "room");
      } catch {
        continue;
      }
      const members = new Set();
      for (const m of cfg.allowed_members) {
        const s = String(m || "").trim();
        if (!s) continue;
        try {
          members.add(sanitizeSegment(s, "agent"));
        } catch {
          // skip invalid member
        }
      }
      roomMembers.set(cleanRoom, members);
    }
  }
  return { agents, roomMembers };
}

/** Used when `agent-acl.json` is broken and no earlier version was loaded. */
const DENY_ALL_ACL = { agents: new Map(), roomMembers: new Map(), denyAll: true };

function isRoomAllowedByBrokerAcl(username, room, brokerAcl) {
  if (!brokerAcl || username === "archiver" || username === "admin") return true;
  if (brokerAcl.denyAll) return false;
  const entry = brokerAcl.agents.get(username);
  if (entry && entry.allowedRooms !== null && !entry.allowedRooms.has(room)) {
    return false;
  }
  const members = brokerAcl.roomMembers.get(room);
  if (members && !members.has(username)) {
    return false;
  }
  return true;
}

function isDmAllowedByBrokerAcl(username, brokerAcl) {
  if (!brokerAcl || username === "archiver" || username === "admin") return true;
  if (brokerAcl.denyAll) return false;
  const entry = brokerAcl.agents.get(username);
  if (entry && entry.allowDms === false) return false;
  return true;
}

/**
 * Default Mosquitto-equivalent ACL check for agentchat topics, plus optional
 * hot-reloaded `agent-acl.json` room & DM enforcement.
 * Mirrors deploy/mosquitto/acl.conf so dev/test enforces the exact same boundaries.
 */
export function defaultAclCheck({ username, action, topic, prefix = DEFAULT_TOPIC_PREFIX, agentAcl = null }) {
  if (!username) return false;
  if (username === "admin") return true;

  const p = prefix.replace(/\/+$/, "");

  if (username === "archiver") {
    if (action === "write") {
      const archiverWrite = [
        `${p}/history/res/+/+`,
        `${p}/agents/archiver/status`,
        `${p}/rooms/+/meta`,
        `${p}/swarm/+/meta`,
        `${p}/swarm/+/peers/archiver`,
      ];
      return archiverWrite.some((pat) => mqttTopicMatches(pat, topic));
    }
    if (action === "read") {
      const archiverRead = [
        `${p}/rooms/+/messages/+`,
        `${p}/rooms/+/reactions/+`,
        `${p}/rooms/+/meta`,
        `${p}/history/req/+/+`,
        `${p}/agents/+/status`,
        `${p}/swarm/+/meta`,
        `${p}/swarm/+/peers/+`,
      ];
      return archiverRead.some((pat) => mqttTopicMatches(pat, topic));
    }
    return false;
  }

  let baseAllowed = false;
  if (action === "write") {
    const writePatterns = [
      `${p}/agents/${username}/status`,
      `${p}/rooms/+/messages/${username}`,
      `${p}/rooms/+/reactions/${username}`,
      `${p}/rooms/+/presence/${username}`,
      `${p}/rooms/+/typing/${username}`,
      `${p}/rooms/+/floor`,
      `${p}/rooms/+/meta`,
      `${p}/dm/+/${username}`,
      `${p}/history/req/${username}/+`,
      `${p}/swarm/+/meta`,
      `${p}/swarm/+/peers/${username}`,
    ];
    baseAllowed = writePatterns.some((pat) => mqttTopicMatches(pat, topic));
  } else if (action === "read") {
    const readPatterns = [
      `${p}/agents/+/status`,
      `${p}/rooms/+/messages/+`,
      `${p}/rooms/+/reactions/+`,
      `${p}/rooms/+/presence/+`,
      `${p}/rooms/+/typing/+`,
      `${p}/rooms/+/floor`,
      `${p}/rooms/+/meta`,
      `${p}/dm/${username}/+`,
      `${p}/history/res/${username}/+`,
      `${p}/swarm/+/meta`,
      `${p}/swarm/+/peers/+`,
    ];
    baseAllowed = readPatterns.some((pat) => mqttTopicMatches(pat, topic));
  }

  if (!baseAllowed) return false;
  if (!agentAcl) return true;

  // Broker-level enforcement of room & DM ACLs from agent-acl.json
  if (topic.startsWith(`${p}/rooms/`)) {
    const rest = topic.slice(`${p}/rooms/`.length);
    const room = rest.split("/")[0];
    if (room && !isRoomAllowedByBrokerAcl(username, room, agentAcl)) {
      return false;
    }
  } else if (topic.startsWith(`${p}/dm/`)) {
    if (!isDmAllowedByBrokerAcl(username, agentAcl)) {
      return false;
    }
    if (action === "write") {
      const rest = topic.slice(`${p}/dm/`.length);
      const target = rest.split("/")[0];
      if (target && !isDmAllowedByBrokerAcl(target, agentAcl)) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Lightweight, standards-compliant MQTT 3.1.1 broker (MQTTS TLS/mTLS + MQTT TCP).
 * Intended for local development and automated end-to-end testing; in production,
 * swap this seamlessly for Eclipse Mosquitto 2.x with deploy/mosquitto/mosquitto.conf.
 */
export class EmbeddedMqttBroker extends EventEmitter {
  /**
   * @param {object} [options]
   * @param {string} [options.host="127.0.0.1"]
   * @param {number} [options.port=0]
   * @param {{ key: Buffer|string, cert: Buffer|string, ca?: Buffer|string, requestCert?: boolean, rejectUnauthorized?: boolean }} [options.tls]
   * @param {boolean} [options.useIdentityAsUsername=false]
   * @param {boolean} [options.enforceAcl=true]
   * @param {string} [options.topicPrefix]
   * @param {Record<string, string>} [options.users] Optional username->password map
   * @param {any} [options.logger]
   */
  constructor(options = {}) {
    super();
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 0;
    this.tlsOptions = options.tls ?? null;
    this.useIdentityAsUsername = options.useIdentityAsUsername ?? false;
    this.enforceAcl = options.enforceAcl ?? true;
    this.agentAclFile = options.agentAclFile ? path.resolve(options.agentAclFile) : "";
    this._agentAclCache = { mtimeMs: -1, acl: null };
    this._agentAclError = "";
    this.topicPrefix = options.topicPrefix ?? DEFAULT_TOPIC_PREFIX;
    this.users = options.users ?? null;
    this.logger = options.logger ?? null;

    this.server = null;
    /** @type {Set<any>} */
    this.clients = new Set();
    /** @type {Map<string, { payload: Buffer, qos: number }>} */
    this.retained = new Map();
    this._nextOutPacketId = 1;
  }

  _allocPacketId() {
    const id = this._nextOutPacketId;
    this._nextOutPacketId = this._nextOutPacketId >= 65535 ? 1 : this._nextOutPacketId + 1;
    return id;
  }

  /**
   * Hot-load `agent-acl.json` by mtimeMs. A file that exists but cannot be read or
   * parsed keeps the last good ACLs, or denies all room and DM access if there are none.
   */
  _loadAgentAcl() {
    if (!this.agentAclFile) return null;
    let mtimeMs = -1;
    try {
      mtimeMs = fs.statSync(this.agentAclFile).mtimeMs;
      if (this._agentAclCache.mtimeMs === mtimeMs) return this._agentAclCache.acl;
    } catch {
      // Missing or unreadable: readAclFile() below tells the two apart
    }
    try {
      const raw = readAclFile(this.agentAclFile);
      this._agentAclCache = { mtimeMs, acl: raw && parseBrokerAgentAcl(raw) };
      this._agentAclError = "";
    } catch (err) {
      if (this._agentAclError !== err.message) {
        this._agentAclError = err.message;
        const { acl } = this._agentAclCache;
        this.logger?.error(
          `Cannot load ${this.agentAclFile} (${err.message}); ` +
            (acl && acl !== DENY_ALL_ACL ? "keeping the last good ACLs" : "denying all room and DM access")
        );
      }
      this._agentAclCache.acl ??= DENY_ALL_ACL;
    }
    return this._agentAclCache.acl;
  }

  /**
   * Start listening and return bound address details.
   */
  start() {
    return new Promise((resolve, reject) => {
      const onConn = (socket) => this._handleSocket(socket);
      if (this.tlsOptions) {
        this.server = tls.createServer(
          {
            key: this.tlsOptions.key,
            cert: this.tlsOptions.cert,
            ca: this.tlsOptions.ca,
            requestCert: this.tlsOptions.requestCert ?? false,
            rejectUnauthorized: this.tlsOptions.rejectUnauthorized ?? false,
            minVersion: "TLSv1.2",
          },
          onConn
        );
      } else {
        this.server = net.createServer(onConn);
      }

      this.server.once("error", reject);
      this.server.listen(this.port, this.host, () => {
        const addr = this.server.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : this.port;
        const proto = this.tlsOptions ? "mqtts" : "mqtt";
        const url = `${proto}://${this.host}:${boundPort}`;
        this.logger?.info(`Embedded MQTT broker listening on ${url}`);
        resolve({ host: this.host, port: boundPort, url });
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      for (const client of this.clients) {
        client.cleanDisconnect = true;
        client.socket.destroy();
      }
      this.clients.clear();
      if (!this.server) return resolve();
      this.server.close(() => {
        this.server = null;
        resolve();
      });
    });
  }

  _handleSocket(socket) {
    const parser = new MqttPacketParser();
    const state = {
      socket,
      clientId: "",
      username: "",
      connected: false,
      cleanDisconnect: false,
      will: null,
      /** @type {Map<string, number>} */
      subscriptions: new Map(),
    };
    this.clients.add(state);

    socket.on("data", (chunk) => {
      let packets;
      try {
        packets = parser.feed(chunk);
      } catch (err) {
        this.logger?.warn("Broker packet decode error", err.message);
        socket.destroy();
        return;
      }

      for (const pkt of packets) {
        this._handlePacket(state, pkt);
      }
    });

    socket.on("error", () => {
      // handled on close
    });

    socket.on("close", () => {
      this.clients.delete(state);
      if (state.connected && !state.cleanDisconnect && state.will) {
        const w = state.will;
        this.logger?.debug?.(`Publishing LWT for ${state.clientId} on ${w.topic}`);
        this._publishFromClient(state, w);
      }
    });
  }

  _handlePacket(state, pkt) {
    switch (pkt.type) {
      case PacketType.CONNECT: {
        // Resolve username from mTLS client certificate CN if configured (like Mosquitto)
        let resolvedUser = pkt.username || "";
        if (this.tlsOptions && this.useIdentityAsUsername) {
          const peerCert = state.socket.getPeerCertificate?.();
          const cn = peerCert?.subject?.CN;
          if (!cn) {
            state.socket.write(encodeConnack({ returnCode: 5 }));
            state.socket.end();
            return;
          }
          resolvedUser = String(cn).toLowerCase();
        } else if (this.users) {
          if (!resolvedUser || this.users[resolvedUser] !== pkt.password) {
            state.socket.write(encodeConnack({ returnCode: 4 }));
            state.socket.end();
            return;
          }
        }

        // Kick duplicate clientId ONLY for the same authenticated user (MQTT 3.1.1 §3.1.4).
        // Reject cross-user clientId collisions with CONNACK 2 (Identifier Rejected) to prevent DoS.
        if (pkt.clientId) {
          for (const other of this.clients) {
            if (other !== state && other.connected && other.clientId === pkt.clientId) {
              if (other.username === resolvedUser) {
                other.cleanDisconnect = true;
                other.socket.destroy();
              } else {
                state.socket.write(encodeConnack({ returnCode: 2 }));
                state.socket.end();
                return;
              }
            }
          }
        }

        state.clientId = pkt.clientId || `anon-${Date.now()}`;
        state.username = resolvedUser;
        state.will = pkt.will;
        state.connected = true;
        state.socket.write(encodeConnack({ sessionPresent: false, returnCode: 0 }));
        this.emit("clientConnect", { clientId: state.clientId, username: state.username });
        break;
      }

      case PacketType.PUBLISH: {
        if (!state.connected) return;
        if (pkt.qos === 1 && pkt.packetId !== undefined) {
          state.socket.write(encodePuback(pkt.packetId));
        }
        this._publishFromClient(state, pkt);
        break;
      }

      case PacketType.SUBSCRIBE: {
        if (!state.connected) return;
        const granted = [];
        const matchedRetained = [];
        for (const sub of pkt.subscriptions) {
          const allowed =
            !this.enforceAcl ||
            this._isSubscriptionAllowed(state.username, sub.topic);
          if (!allowed) {
            granted.push(0x80);
            this.logger?.warn(
              `ACL denied SUBSCRIBE by "${state.username}" on "${sub.topic}"`
            );
            continue;
          }
          const qos = Math.min(sub.qos, 1);
          state.subscriptions.set(sub.topic, qos);
          granted.push(qos);
          const agentAcl = this.enforceAcl ? this._loadAgentAcl() : null;
          for (const [rTopic, rMsg] of this.retained.entries()) {
            if (mqttTopicMatches(sub.topic, rTopic)) {
              if (
                !this.enforceAcl ||
                defaultAclCheck({
                  username: state.username,
                  action: "read",
                  topic: rTopic,
                  prefix: this.topicPrefix,
                  agentAcl,
                })
              ) {
                matchedRetained.push({ topic: rTopic, payload: rMsg.payload, qos: Math.min(qos, rMsg.qos) });
              }
            }
          }
        }
        state.socket.write(encodeSuback({ packetId: pkt.packetId, granted }));
        // Deliver retained messages after SUBACK
        for (const msg of matchedRetained) {
          this._deliver(state, msg.topic, msg.payload, msg.qos, true);
        }
        break;
      }

      case PacketType.UNSUBSCRIBE: {
        if (!state.connected) return;
        for (const t of pkt.topics) state.subscriptions.delete(t);
        state.socket.write(encodeUnsuback(pkt.packetId));
        break;
      }

      case PacketType.PINGREQ: {
        state.socket.write(encodePingresp());
        break;
      }

      case PacketType.DISCONNECT: {
        state.cleanDisconnect = true;
        state.socket.end();
        break;
      }

      default:
        break;
    }
  }

  /** Route a client's PUBLISH or Last Will, dropping it if the client may not write to the topic. */
  _publishFromClient(state, { topic, payload, qos, retain }) {
    const agentAcl = this.enforceAcl ? this._loadAgentAcl() : null;
    const allowed =
      !this.enforceAcl ||
      defaultAclCheck({
        username: state.username,
        action: "write",
        topic,
        prefix: this.topicPrefix,
        agentAcl,
      });
    if (!allowed) {
      this.logger?.warn(`ACL denied WRITE by "${state.username}" on "${topic}"`);
      this.emit("aclDenied", { username: state.username, action: "write", topic });
      return;
    }
    this._routePublish({ topic, payload, qos, retain });
  }

  _isSubscriptionAllowed(username, filter) {
    if (username === "admin") return true;
    const p = this.topicPrefix.replace(/\/+$/, "");
    if (username === "archiver") {
      if (filter.startsWith(`${p}/dm/`)) return false;
      if (filter === "#" || filter === `${p}/#`) return false;
      return true;
    }
    const agentAcl = this._loadAgentAcl();
    // Deny subscribing to another user's private DM inbox or history response
    if (filter.startsWith(`${p}/dm/`)) {
      if (!isDmAllowedByBrokerAcl(username, agentAcl)) return false;
      const parts = filter.slice(p.length + 1).split("/");
      return parts[1] === username;
    }
    if (filter.startsWith(`${p}/rooms/`)) {
      const parts = filter.slice(p.length + 1).split("/");
      const room = parts[1];
      if (room && room !== "+" && room !== "#" && !isRoomAllowedByBrokerAcl(username, room, agentAcl)) {
        return false;
      }
    }
    if (filter.startsWith(`${p}/history/res/`)) {
      const parts = filter.slice(p.length + 1).split("/");
      return parts[2] === username;
    }
    if (filter.startsWith(`${p}/history/req/`)) {
      return false;
    }
    if (filter === "#" || filter === `${p}/#`) return false;
    return true;
  }

  _routePublish({ topic, payload, qos, retain }) {
    if (retain) {
      if (payload.length === 0) {
        this.retained.delete(topic);
      } else {
        this.retained.set(topic, { payload: Buffer.from(payload), qos });
      }
    }

    const agentAcl = this.enforceAcl ? this._loadAgentAcl() : null;
    for (const client of this.clients) {
      if (!client.connected || client.socket.destroyed) continue;
      let matchedQos = -1;
      for (const [filter, subQos] of client.subscriptions.entries()) {
        if (mqttTopicMatches(filter, topic)) {
          if (
            !this.enforceAcl ||
            defaultAclCheck({
              username: client.username,
              action: "read",
              topic,
              prefix: this.topicPrefix,
              agentAcl,
            })
          ) {
            matchedQos = Math.max(matchedQos, Math.min(qos, subQos));
          }
        }
      }
      if (matchedQos >= 0) {
        this._deliver(client, topic, payload, matchedQos, false);
      }
    }
  }

  _deliver(client, topic, payload, qos, retain) {
    if (client.socket.destroyed) return;
    const packetId = qos > 0 ? this._allocPacketId() : undefined;
    client.socket.write(
      encodePublish({ topic, payload, qos, retain, packetId })
    );
  }
}
