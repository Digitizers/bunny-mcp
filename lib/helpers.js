/**
 * Helper functions for bunnycdn-mcp server.
 */

import { z } from "zod";

// ─── Cache ─────────────────────────────────────────────────────────────────

const DEFAULT_TTL = 3 * 60 * 1000;
const MAX_ENTRIES = 300;

export function createCache(opts = {}) {
  const ttl = opts.ttl ?? DEFAULT_TTL;
  const max = opts.max ?? MAX_ENTRIES;
  const store = new Map();
  return {
    get(key) {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (Date.now() - entry.ts > ttl) { store.delete(key); return undefined; }
      return entry.data;
    },
    set(key, data) {
      if (store.size >= max) {
        const oldest = store.keys().next().value;
        store.delete(oldest);
      }
      store.set(key, { data, ts: Date.now() });
    },
    get size() { return store.size; },
    clear() { store.clear(); },
  };
}

// ─── Query String ──────────────────────────────────────────────────────────

export function buildQueryString(params) {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null);
  if (entries.length === 0) return "";
  return "?" + entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
}

// ─── Request Paths ─────────────────────────────────────────────────────────
//
// Text that goes into a request path must pass through one of these. The URL
// parser resolves `..` (also as `%2e%2e`), cuts at `#` and splits at `?`, so
// raw text could move a call to another endpoint: an edge rule id of
// `../../../pullzone/5` deleted the pull zone, and a file named `#1.jpg`
// deleted its directory. test/path-params.test.js holds every tool to this.

export class InvalidPathError extends Error {}

/** An id for use as one path segment. Throws unless it is a plain token. */
export function pathId(value, label) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new InvalidPathError(`Invalid ${label}: expected letters, digits, "-" and "_" only.`);
  }
  return value;
}

function encodeSegment(segment, label) {
  if (segment === "" || segment === "." || segment === ".." || /[/\\]/.test(segment)) {
    throw new InvalidPathError(`Invalid ${label}: empty, "." and ".." names and backslashes are not allowed.`);
  }
  return encodeURIComponent(segment);
}

/**
 * The request path of a file or directory in a storage zone.
 *
 * Names are taken literally, as the listing returns them, and encoded here.
 * A leading slash is ignored; a trailing one is kept, since it marks a
 * directory. The zone root has no name and is refused.
 */
export function storagePath(zone, path) {
  const base = encodeSegment(zone, "storage_zone");
  const inner = path.replace(/^\/+/, "");
  const names = inner.replace(/\/$/, "").split("/").map((s) => encodeSegment(s, "path"));
  return `/${base}/${names.join("/")}${inner.endsWith("/") ? "/" : ""}`;
}

/** The request path of a directory listing. No path means the zone root. */
export function storageDirPath(zone, path) {
  const inner = (path ?? "").replace(/^\/+/, "");
  if (!inner) return `/${encodeSegment(zone, "storage_zone")}/`;
  return storagePath(zone, inner.endsWith("/") ? inner : `${inner}/`);
}

// ─── Response Formatters ───────────────────────────────────────────────────

export function formatResponse(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

export function formatError(msg) {
  return {
    content: [{ type: "text", text: msg }],
    isError: true,
  };
}

export function handleToolError(err) {
  if (err instanceof InvalidPathError) return formatError(err.message);
  if (err.response) {
    const body = err.response.data;
    const detail = body?.Message ?? body?.ErrorKey ?? "";
    return formatError(`BunnyCDN API error: ${err.response.status}${detail ? ` — ${detail}` : ""}`);
  }
  return formatError(`Network error: ${err.message}`);
}

// ─── Reusable Zod Parameters ───────────────────────────────────────────────

export function pageParam() {
  return z.number().min(1).optional().describe("Page number. Default: 1");
}

export function perPageParam() {
  return z.number().min(1).max(1000).optional().describe("Items per page. Default: 1000");
}

export function dateFromParam() {
  return z.string().optional().describe("Start date (YYYY-MM-DD or ISO 8601)");
}

export function dateToParam() {
  return z.string().optional().describe("End date (YYYY-MM-DD or ISO 8601)");
}

export function idParam(label) {
  return z.number().int().positive().describe(`${label} ID`);
}

// BUNNY_API_KEY_FILE lets the key live in a mode-0600 file instead of client
// config, where every MCP client persists it in plain text. The env var wins
// when both are set, so existing setups keep working unchanged.
export function loadApiKey(env, readFile) {
  if (env.BUNNY_API_KEY) return env.BUNNY_API_KEY;
  if (env.BUNNY_API_KEY_FILE) {
    let raw;
    try {
      raw = readFile(env.BUNNY_API_KEY_FILE, "utf-8");
    } catch {
      return null;
    }
    const key = raw.trim();
    return key === "" ? null : key;
  }
  return null;
}
