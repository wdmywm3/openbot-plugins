"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const code = fs.readFileSync(path.resolve(__dirname, "../plugins/search/index.js"), "utf8");
const manifest = require("../plugins/search/plugin.json").extensions["com.openbot"];
const day = 86400000;
const data = Buffer.from("private test image").toString("base64");
const google = { responses: [{ webDetection: { fullMatchingImages: [{ url: "https://example.org/original" }] } }] };
const baidu = { code: "0", result: { intervened: 0, res_data: { res_items: [
  { title: "来源", site_name: "图库", fromurl: "https://example.org/page", objurl: "https://example.org/image", sim_level: 3 },
  { fromurl: "file:///private", objurl: "javascript:alert(1)" },
] } } };
const sauce = { header: { status: 0 }, results: [
  { header: { similarity: "94.00" }, data: { member_name: "作者", title: "插画", ext_urls: ["file:///private", "https://example.org/art"] } },
] };
const trace = { quota: 100, quotaUsed: 3, result: [
  { anilist: { id: 123, title: { romaji: "Example" } }, episode: 1, from: 0, to: 3.1, similarity: 0.934, video: "private" },
  { anilist: 321, similarity: 0.89 },
] };
function fixture(keys = ["baidu", "saucenao", "google"]) {
  const state = new Map(), requests = [], responses = [];
  let now = Date.UTC(2026, 10, 1), reads = 0;
  const sandbox = vm.createContext({ module: { exports: {} }, Date: class extends Date { static now() { return now; } } });
  vm.runInContext(code, sandbox);
  const api = {
    getSecret: async name => keys.includes(name.slice(0, -3)) ? "secret-" + name : "",
    readMessageAttachment: async input => {
      reads++;
      return { data, type: "image", mimeType: "image/png", messageId: input.messageId, index: input.index };
    },
    async updateState(key, update, scope) {
      assert.equal(scope, "global");
      // Re-run a reducer after a competing write, as the host does.
      for (;;) {
        const snapshot = state.get(key);
        const next = update(structuredClone(snapshot));
        await Promise.resolve();
        if (state.get(key) !== snapshot) continue;
        state.set(key, structuredClone(next));
        return next;
      }
    },
    async request(url, options) {
      requests.push({ url, ...options });
      assert.equal(options.redirect, "error");
      assert.doesNotMatch(url, /secret-/);
      assert.ok(responses.length, "unexpected upload");
      const response = responses.shift();
      return typeof response === "function" ? response() : { ok: true, status: 200, body: response };
    },
  };
  const run = (imageProvider = "auto", imageKind = "general", config = {}, signal) => sandbox.module.exports.search_by_image({
    api, config: { imageProvider, ...config }, signal, input: { messageId: "msg", index: 2, imageKind, max_results: 3 },
  });
  return { api, state, requests, responses, run, now, advance: ms => { now += ms; }, reads: () => reads };
}
const quota = error => error.code === "PLUGIN_PUBLIC_ERROR" && error.details.reason === "quota_reached";

(async () => {
  const tool = manifest.tools.find(t => t.name === "search_by_image");
  assert.equal(manifest.config.imageProvider, "off");
  assert.deepEqual(tool.when.oneOf, manifest.configSchema.properties.imageProvider.enum.filter(x => x !== "off"));
  const widgets = manifest.ui.globalSections.find(s => s.id === "image").widgets;
  for (const source of ["google", "baidu", "saucenao"]) {
    assert.deepEqual(widgets.filter(w => w.when.oneOf.includes(source)).map(w => w.key), [source + "Key"]);
  }
  {
    const f = fixture();
    f.responses.push(baidu, sauce, trace);
    const general = await f.run();
    assert.equal(general.pages.length, 1);
    assert.equal(general.similarImages[0].sourceUrl, general.pages[0].url);
    assert.equal(general.pages[0].similarityLevel, 3);
    assert.equal(f.requests[0].body.count, 3);
    assert.equal(f.requests[0].headers.authorization, "Bearer secret-baiduKey");
    const art = await f.run("auto", "illustration");
    assert.equal(art.pages[0].author, "作者");
    assert.equal(art.pages[0].url, "https://example.org/art");
    assert.equal(art.pages[0].similarity, 0.94);
    assert.equal(f.requests[1].form.api_key, "secret-saucenaoKey");
    assert.equal(f.requests[1].multipart.files[0].data, data);
    const anime = await f.run("auto", "anime");
    assert.equal(anime.pages.length, 1);
    assert.equal(anime.pages[0].title, "Example");
    assert.equal(anime.pages[0].fromSeconds, 0);
    assert.equal(anime.pages[0].episode, 1);
    assert.equal(f.requests[2].multipart.files[0].name, "image");
    assert.equal(f.requests.length, 3);
    const visible = JSON.stringify([general, art, anime, ...f.state.values()]);
    assert.ok(!visible.includes(data));
    assert.doesNotMatch(visible, /secret-|private|javascript:/);
  }
  {
    const f = fixture([]);
    await assert.rejects(f.run("off"), /启用/);
    await assert.rejects(f.run("baidu"), /百度千帆 API Key/);
    await assert.rejects(f.run("saucenao"), /SauceNAO API Key/);
    await assert.rejects(f.run("auto", "anime", { autoTrace: false }), /API Key/);
    await assert.rejects(f.run(), /API Key/);
    assert.equal(f.reads(), 0);
    f.responses.push({ result: [] });
    assert.equal((await f.run("trace")).found, false);
  }
  {
    const f = fixture();
    f.responses.push({ result: [trace.result[1]] }, { header: { status: 0 }, results: [] }, { result: {} }, google);
    const result = await f.run("auto", "anime");
    assert.equal(result.provider, "google-cloud-vision");
    assert.equal(result.attempts.length, 3);
    assert.equal(f.reads(), 1);
    f.responses.push(google);
    assert.equal((await f.run("google", "anime")).provider, "google-cloud-vision");
    assert.equal(f.requests.length, 5);
  }
  {
    const f = fixture();
    f.responses.push(() => ({ ok: false, status: 429, body: "private" }), google);
    const result = await f.run();
    assert.equal(result.attempts[0].status, 429);
    assert.equal(result.provider, "google-cloud-vision");
    assert.equal(f.state.get("image-quota:baidu").calls.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    await assert.rejects(f.run("baidu"), quota);
    f.advance(1000);
    f.responses.push({ result: { intervened: 1 } });
    await assert.rejects(f.run(), { code: "SEARCH_IMAGE_BLOCKED" });
    assert.equal(f.requests.length, 3);
  }
  {
    const f = fixture();
    f.api.readMessageAttachment = async () => ({ type: "image", mimeType: "image/webp", data });
    await assert.rejects(f.run("baidu"), { code: "SEARCH_IMAGE_FORMAT" });
    f.responses.push(google);
    assert.equal((await f.run()).provider, "google-cloud-vision");
    assert.equal(f.state.has("image-quota:baidu"), false);
    f.api.readMessageAttachment = async () => ({ type: "image", mimeType: "image/jpeg", data: Buffer.alloc(4194305).toString("base64") });
    await assert.rejects(f.run("baidu"), { code: "PLUGIN_INPUT_LIMIT" });
    f.api.readMessageAttachment = async () => ({ available: false });
    await assert.rejects(f.run(), { code: "ATTACHMENT_SOURCE_UNAVAILABLE" });
    assert.equal(f.requests.length, 1);
  }
  for (const [source, limit, days, response] of [["baidu", 100, 1, baidu], ["google", 1000, 31, google],
    ["saucenao", 100, 1, sauce], ["trace", 100, 1, trace]]) {
    const f = fixture();
    const key = "image-quota:" + source;
    f.state.set(key, { calls: Array(limit - 1).fill(f.now - 60000) });
    f.responses.push(response);
    const tasks = await Promise.allSettled([f.run(source), f.run(source)]);
    assert.equal(tasks.filter(t => t.status === "fulfilled").length, 1);
    assert.ok(quota(tasks.find(t => t.status === "rejected").reason));
    assert.equal(f.requests.length, 1);
    assert.equal(f.state.get(key).calls.length, limit);
    f.advance(day * days - 60001);
    await assert.rejects(f.run(source), quota);
    f.advance(1);
    f.responses.push(response);
    await f.run(source);
    assert.equal(f.state.get(key).calls.length, 2);
  }
  {
    const f = fixture();
    f.responses.push({ ...sauce, header: { status: 0, long_remaining: "0" } }, baidu);
    await f.run("saucenao");
    const result = await f.run("auto", "illustration");
    assert.equal(result.provider, "baidu-qianfan");
    assert.equal(f.requests.length, 2);
    f.advance(day);
    f.responses.push({ header: { status: -2, message: "private" } });
    await assert.rejects(f.run("saucenao"), e => e.details.upstreamCode === -2 && !e.message.includes("private"));
    f.responses.push({ ...trace, quotaUsed: 100 });
    await f.run("trace");
    await assert.rejects(f.run("trace"), quota);
  }
  {
    const f = fixture();
    f.api.getSecret = () => assert.fail("an anime match needs no credentials");
    f.responses.push(trace);
    assert.equal((await f.run("auto", "anime")).provider, "trace.moe");
    assert.equal(f.requests.length, 1);
  }
  {
    const f = fixture();
    f.responses.push(() => { throw Object.assign(Error("private"), { code: "ENOTFOUND" }); }, google);
    const result = await f.run();
    assert.equal(result.attempts[0].code, "SEARCH_NETWORK");
    assert.doesNotMatch(JSON.stringify(result), /private/);
    f.advance(1000);
    f.responses.push({ code: "0", result: { err_code: 13 }, message: "private" });
    await assert.rejects(f.run("baidu"), e => e.details.upstreamCode === 13 && !e.message.includes("private"));
  }
  {
    const f = fixture();
    f.responses.push(() => ({ ok: false, status: 402, body: { quota: 100, quotaUsed: 100 } }));
    await assert.rejects(f.run("trace"), { status: 402 });
    await assert.rejects(f.run("trace"), quota);
    f.responses.push({ ...sauce, header: { status: 0, short_remaining: 0 } });
    await f.run("saucenao");
    await assert.rejects(f.run("saucenao"), quota);
    f.advance(30000);
    f.responses.push(sauce, sauce, sauce, sauce);
    for (let i = 0; i < 4; i++) await f.run("saucenao");
    await assert.rejects(f.run("saucenao"), quota);
  }
  {
    const f = fixture();
    const pending = Promise.withResolvers(), started = Promise.withResolvers();
    f.responses.push(() => { started.resolve(); return pending.promise; });
    const first = f.run("trace");
    await started.promise;
    await assert.rejects(f.run("trace"), quota);
    pending.resolve({ ok: true, body: trace });
    await first;
    f.responses.push(trace);
    await f.run("trace");
    assert.equal(f.requests.length, 2);
  }
  {
    const f = fixture();
    const controller = new AbortController();
    f.responses.push(() => { controller.abort(); return { ok: true, body: { result: [] } }; });
    await assert.rejects(f.run("auto", "anime", {}, controller.signal), { name: "AbortError" });
    assert.equal(f.requests.length, 1);
    f.api.updateState = async () => { throw Error("storage unavailable"); };
    await assert.rejects(f.run(), /storage unavailable/);
    assert.equal(f.requests.length, 1);
  }
  console.log("Reverse search: routing, attachment limits, result parsing, quota races, expiry, cancellation and fail-closed storage passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
