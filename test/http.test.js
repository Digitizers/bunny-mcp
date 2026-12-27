import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createBunnyClient } from "../lib/http.js";

const listen = (handler) =>
  new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
const origin = (server) => `http://127.0.0.1:${server.address().port}`;

describe("createBunnyClient — the key stays on the host it was meant for", () => {
  let api, other, seenByOther, seenByApi;

  before(async () => {
    other = await listen((req, res) => {
      seenByOther = req.headers;
      res.end("{}");
    });
    api = await listen((req, res) => {
      if (req.url === "/away") return res.writeHead(302, { location: `${origin(other)}/x` }).end();
      if (req.url === "/within") return res.writeHead(302, { location: "/final" }).end();
      seenByApi = req.headers;
      res.end("{}");
    });
  });
  after(() => {
    api.close();
    other.close();
  });

  it("sends the key to the API host", async () => {
    await createBunnyClient(origin(api), "dummy-key").get("/direct");
    assert.equal(seenByApi.accesskey, "dummy-key");
  });

  it("drops the key when a redirect leaves the host", async () => {
    seenByOther = undefined;
    await createBunnyClient(origin(api), "dummy-key").get("/away");
    assert.ok(seenByOther, "the redirect was followed");
    assert.equal(seenByOther.accesskey, undefined);
  });

  it("keeps the key when a redirect stays on the host", async () => {
    seenByApi = undefined;
    await createBunnyClient(origin(api), "dummy-key").get("/within");
    assert.equal(seenByApi.accesskey, "dummy-key");
  });

  it("keeps the given timeout, size limit and Accept", () => {
    const { defaults } = createBunnyClient("https://x.test", "k", { accept: "*/*", timeout: 30_000, maxContentLength: 10 });
    assert.equal(defaults.timeout, 30_000);
    assert.equal(defaults.maxContentLength, 10);
    assert.equal(defaults.headers.Accept, "*/*");
  });

  it("is the only way index.js creates a client", () => {
    const source = readFileSync(new URL("../index.js", import.meta.url), "utf8");
    assert.doesNotMatch(source, /from "axios"|axios\.create/);
  });
});
