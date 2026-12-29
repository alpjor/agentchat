#!/usr/bin/env node
/**
 * Minimal CLI helper to call an AgentChat MCP tool via the local Streamable HTTP Hub.
 * Automatically sends `Authorization: Bearer <token>` from `AGENTCHAT_HUB_TOKEN`
 * or local `data/hub-tokens.json` when available.
 *
 * Usage: node scripts/send-as.js <agent> <tool> [json_args]
 */
import fs from "node:fs";
import https from "node:https";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const [agent, tool, argsJson] = process.argv.slice(2);
if (!agent || !tool) {
  console.error("Usage: node scripts/send-as.js <agent> <tool> [json_args]");
  process.exit(1);
}
const args = argsJson ? JSON.parse(argsJson) : {};
const caPath = process.env.AGENTCHAT_CA_CERT || path.resolve(__dirname, "..", "deploy", "mosquitto", "certs", "ca.crt");
const hasCa = fs.existsSync(caPath);
const baseUrl = process.env.AGENTCHAT_HUB_URL || "http://127.0.0.1:3847";
const url = new URL(`/mcp?agent=${encodeURIComponent(agent)}`, baseUrl);

let token = process.env.AGENTCHAT_HUB_TOKEN || "";
if (!token) {
  try {
    const tokensPath = process.env.AGENTCHAT_HUB_TOKENS_FILE || path.resolve(__dirname, "..", "data", "hub-tokens.json");
    const doc = JSON.parse(fs.readFileSync(tokensPath, "utf8"));
    const entry = doc?.agents?.[agent];
    token = typeof entry === "string" ? entry : entry?.token || "";
  } catch {
    // no local token file
  }
}

const baseHeaders = {
  "Content-Type": "application/json",
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
};

function postJson(targetUrl, headers, payload) {
  const bodyStr = JSON.stringify(payload);
  const isHttps = targetUrl.protocol === "https:";
  const lib = isHttps ? https : http;
  const opts = {
    method: "POST",
    hostname: targetUrl.hostname,
    port: targetUrl.port || (isHttps ? 443 : 80),
    path: `${targetUrl.pathname}${targetUrl.search}`,
    headers: { ...headers, "Content-Length": Buffer.byteLength(bodyStr) },
    ...(isHttps && hasCa ? { ca: fs.readFileSync(caPath), servername: "localhost" } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = lib.request(opts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, headers: res.headers, text });
      });
    });
    req.on("error", reject);
    req.end(bodyStr);
  });
}

const initRes = await postJson(url, baseHeaders, {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "send-as", version: "1.0.0" } },
});
const sid = initRes.headers["mcp-session-id"];
const res = await postJson(
  url,
  { ...baseHeaders, ...(sid ? { "Mcp-Session-Id": sid } : {}) },
  { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } }
);
const body = JSON.parse(res.text);
if (body.error || body.result?.isError) {
  console.error(JSON.stringify(body, null, 2));
  process.exit(1);
}
console.log(JSON.stringify(body.result?.structuredContent ?? body.result, null, 2));
