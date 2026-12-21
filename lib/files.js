import { isForbiddenPath } from "./secret.js";

// Minimal path helpers shared by the database explorer's file routes. The
// database plugin has no file browser of its own; only SQL-file access needs
// these checks.

export class FsError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/** Relative path segments, or null when `rel` escapes or is absolute. */
export function splitRel(rel) {
  if (typeof rel !== "string" || rel.includes("\0")) return null;
  let text = rel.replace(/\\/g, "/");
  if (text.startsWith("/") || /^[A-Za-z]:/.test(text)) return null;
  if (text.endsWith("/")) text = text.slice(0, -1);
  if (text === "" || text === ".") return [];
  const parts = text.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  if (parts.join("/").length > 1024) return null;
  return parts;
}

function forbidden(rel) {
  return isForbiddenPath(String(rel).replace(/\\/g, "/"));
}

export { forbidden };
