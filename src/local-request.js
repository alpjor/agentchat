/**
 * Helpers for deciding whether an HTTP request that carries no credentials really
 * originates from this machine.
 *
 * A loopback peer address alone is not enough: a reverse proxy relays remote clients
 * from 127.0.0.1, and a web page open in a local browser can send cross-site requests
 * to 127.0.0.1 directly or through DNS rebinding.
 */

export function isLoopbackAddress(ip) {
  const s = String(ip || "").toLowerCase().replace(/^::ffff:/, "");
  return s === "::1" || /^127(?:\.\d{1,3}){3}$/.test(s);
}

export function isLoopbackHostname(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || isLoopbackAddress(h);
}

function hostnameOf(urlString) {
  try {
    return new URL(urlString).hostname;
  } catch {
    return "";
  }
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @returns {boolean} true only for direct, same-machine, non-cross-site requests
 */
export function isTrustedLocalRequest(req) {
  const headers = req?.headers || {};
  if (!isLoopbackAddress(req?.socket?.remoteAddress)) return false;
  if (headers["x-forwarded-for"] || headers["x-forwarded-host"] || headers.forwarded) return false;
  if (!isLoopbackHostname(hostnameOf(`http://${headers.host || ""}`))) return false;
  if (headers.origin !== undefined && !isLoopbackHostname(hostnameOf(headers.origin))) return false;
  if (String(headers["sec-fetch-site"] || "").toLowerCase() === "cross-site") return false;
  return true;
}
