import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readdirSync } from "node:fs";
import axios from "axios";
import { z } from "zod";
import { createCache, pathId, storagePath, storageDirPath } from "../lib/helpers.js";

/**
 * No caller-supplied text may change WHICH endpoint a tool calls.
 *
 * An id is interpolated into the request path, and the URL parser then resolves
 * `..`, cuts at `#` and splits at `?`. So `edge_rule_id: "../../../pullzone/5"`
 * turned "delete this edge rule" into `DELETE /pullzone/5`, and a file honestly
 * named `#1.jpg` turned "delete this file" into "delete its directory".
 *
 * Every tool module is loaded and every action of every tool is driven against
 * a real local server, because the defect is only visible in what reaches the
 * wire. The tools are discovered, not listed: one added later is covered on the
 * day it is written.
 */

const TOOLS_DIR = new URL("../lib/tools/", import.meta.url);
const tools = [];
let hits = [];
let server;

before(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits.push(`${req.method} ${req.url}`);
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = axios.create({
    baseURL: `http://127.0.0.1:${server.address().port}`, timeout: 3000, proxy: false,
  });
  const noCache = { ...createCache(), get: () => undefined };

  for (const file of readdirSync(TOOLS_DIR).filter((f) => f.endsWith(".js"))) {
    const mod = await import(new URL(file, TOOLS_DIR));
    for (const [name, register] of Object.entries(mod)) {
      if (!name.startsWith("register")) continue;
      register({
        tool: (tool, _description, schema, _annotations, handler) =>
          tools.push({ name: tool, schema: z.object(schema), handler }),
      }, client, noCache);
    }
  }
});

after(() => {
  server.close();
  server.closeAllConnections?.();
});

/** A valid value for a schema; strings carry their own name so they can be found in a URL. */
function sample(schema, name = "") {
  const def = schema._zod.def;
  if (def.innerType) return sample(def.innerType, name);
  switch (def.type) {
    case "number": return 5;
    case "boolean": return true;
    case "enum": return Object.values(def.entries)[0];
    case "array": return [sample(def.element, name)];
    case "record": return { a: "b" };
    case "object":
      return Object.fromEntries(Object.entries(def.shape).map(([k, v]) => [k, sample(v, k)]));
    default: return name === "url" ? "https://example.com/a" : `MARK${name}`;
  }
}

function innermost(schema) {
  let def = schema._zod.def;
  while (def.innerType) def = def.innerType._zod.def;
  return def;
}

/** One argument set per enum member, so every branch of an action tool is driven. */
function variants(tool) {
  let sets = [sample(tool.schema)];
  for (const [key, field] of Object.entries(tool.schema._zod.def.shape)) {
    const def = innermost(field);
    if (def.type !== "enum") continue;
    sets = sets.flatMap((s) => Object.values(def.entries).map((v) => ({ ...s, [key]: v })));
  }
  return sets;
}

/** What the tool puts on the wire, called the way the MCP SDK calls it. */
async function requests(tool, args) {
  const parsed = tool.schema.safeParse(args);
  if (!parsed.success) return [];
  hits = [];
  await tool.handler(parsed.data, {});
  return hits;
}

const HOSTILE = [
  "../../../pullzone/5", "..", ".", "%2e%2e/%2e%2e/%2e%2e/pullzone/5", "%2e%2e",
  "a/../../b", "..\\..\\b", "#1.jpg", "a#b", "?x=1", "a?b", "a/b", "../../pullzone/5#",
];

test("every tool sends a request when its arguments are valid", async () => {
  assert.ok(tools.length >= 70, `only ${tools.length} tools were discovered`);
  const silent = [];
  for (const tool of tools) {
    for (const args of variants(tool)) {
      if ((await requests(tool, args)).length === 0) silent.push(`${tool.name} ${JSON.stringify(args)}`);
    }
  }
  assert.deepEqual(silent, [], "a tool this test cannot drive is a tool it does not cover");
});

test("no text parameter of any tool can change the endpoint", async () => {
  const escaped = [];
  let checked = 0;

  for (const tool of tools) {
    for (const args of variants(tool)) {
      const honest = [...await requests(tool, args)];
      for (const key of Object.keys(args)) {
        const mark = `MARK${key}`;
        const target = honest.find((h) => h.split("?")[0].includes(mark));
        if (!target) continue;
        checked++;

        for (const value of HOSTILE) {
          // `path` is a path by design: a "/" in it separates, never escapes.
          const segments = key === "path" ? value.split("/") : [value];
          const dots = segments.some((s) => s === "." || s === "..");
          const allowed = target.replace(mark, segments.map(encodeURIComponent).join("/"));
          for (const got of await requests(tool, { ...args, [key]: value })) {
            if (dots || got !== allowed) escaped.push(`${tool.name} ${key}=${value} -> ${got}`);
          }
        }
      }
    }
  }

  assert.ok(checked >= 25, `only ${checked} path parameters were exercised`);
  assert.deepEqual(escaped, []);
});

test("an id that is missing or malformed is refused before any request", async () => {
  const tool = tools.find((t) => t.name === "bunny_manage_edge_rules");
  for (const edge_rule_id of [undefined, "", "../../../pullzone/5"]) {
    hits = [];
    const res = await tool.handler({ pull_zone_id: 5, action: "delete", edge_rule_id }, {});
    assert.deepEqual(hits, []);
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /^Invalid edge_rule_id/);
  }
});

test("deleting a file whose name starts with # does not delete its directory", async () => {
  const tool = tools.find((t) => t.name === "bunny_delete_storage_file");
  assert.deepEqual(
    await requests(tool, { storage_zone: "zone", path: "photos/#1.jpg" }),
    ["DELETE /zone/photos/%231.jpg"],
  );
});

test("deleting the zone root is refused", async () => {
  const tool = tools.find((t) => t.name === "bunny_delete_storage_file");
  for (const path of ["/", "//", "photos/../", ".", "./"]) {
    assert.deepEqual(await requests(tool, { storage_zone: "zone", path }), [], path);
  }
});

test("pathId accepts the ids Bunny issues and nothing else", () => {
  for (const id of ["6f1c9a52-7f0e-4a0b-9a53-0f3a2b1c4d5e", "yEbKp3nZ_x-1", "02-13-2026"]) {
    assert.equal(pathId(id, "id"), id);
  }
  for (const id of ["a\n", " a", "a.b", "é", "", null, undefined, 5]) {
    assert.throws(() => pathId(id, "id"), /Invalid id/);
  }
});

test("storage paths encode names and keep separators", () => {
  assert.equal(storagePath("zone", "css/styles.css"), "/zone/css/styles.css");
  assert.equal(storagePath("zone", "/css/styles.css"), "/zone/css/styles.css");
  assert.equal(storagePath("zone", "photos/"), "/zone/photos/");
  assert.equal(storagePath("zone", "a b/100%/x?.txt"), "/zone/a%20b/100%25/x%3F.txt");
  assert.equal(storageDirPath("zone"), "/zone/");
  assert.equal(storageDirPath("zone", "/"), "/zone/");
  assert.equal(storageDirPath("zone", "photos"), "/zone/photos/");
  assert.equal(storageDirPath("zone", "/photos/"), "/zone/photos/");
  assert.throws(() => storageDirPath("zone", "photos//"), /Invalid path/);

  for (const path of ["", "/", "a//b", "a/./b", "../b", "a\\b"]) {
    assert.throws(() => storagePath("zone", path), /Invalid path/, path);
  }
  for (const zone of ["", "..", "a/b", "a\\b"]) {
    assert.throws(() => storagePath(zone, "x"), /Invalid storage_zone/, zone);
  }
});
