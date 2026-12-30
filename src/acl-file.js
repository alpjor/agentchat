import fs from "node:fs";

/**
 * Read `agent-acl.json`. Returns `null` when the file does not exist (no ACLs
 * configured). Throws when it exists but cannot be read or is not a JSON object,
 * so callers can deny access instead of treating a broken file as "no ACLs".
 */
export function readAclFile(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  const doc = JSON.parse(text);
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error("expected a JSON object");
  }
  return doc;
}
