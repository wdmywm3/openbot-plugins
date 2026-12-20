"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../plugins/image-studio/index.js"), "utf8");
const { defaults, mockDatabase } = require("./image-studio-test-helpers.cjs");
const sandbox = vm.createContext({ module: { exports: {} } }); vm.runInContext(source, sandbox);
const draw = sandbox.module.exports.draw_image;
const ownRef = "pa_" + "a".repeat(64);
const publishedUrl = "openbot-asset://plugin-media/" + "b".repeat(64) + "/image";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=";
const gif = "R0lGODlhAgABAIEAAExpcQD/AP8AAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFCgAAACwAAAAAAgABAAACAlQKACH5BAUPAAAALAAAAAACAAEAgUxpcf//AAAA/wAAAAICVAoAOw==";
const plain = value => JSON.parse(JSON.stringify(value));
function fixture(config = {}, input = {}) {
  const controller = new AbortController(), requests = [], closes = [], stored = [], publications = [], streams = new Map(); let serial = 0;
  const fx = { controller, requests, closes, stored, publications, payload: { data: [{ b64_json: png }] }, chunks: null, status: 200 };
  const ctx = { config: { ...defaults, openaiImageModel: "gpt-image-2.6-sunburst", openaiTextModel: "fixture-chat", ...config },
    input: { prompt: "雨中的猫", ...input }, principal: { source: "channel", role: "owner", senderId: "owner", channelId: "fixture" },
    signal: controller.signal, deadlineAt: Date.now() + 60000, api: {
    async getConfig() { return plain(ctx.config); },
    async listModels() { return config.provider === "codex" ? [{ id: config.codexModelId || "signed-in", provider: "codex", primary: !config.codexModelId, loginConfigured: true }] : []; },
    database: mockDatabase(),
    sleep(ms) { return new Promise(resolve => setTimeout(resolve, Math.min(1000, Math.max(0, Number(ms) || 0)))); },
    async getSecret(key) { assert(["openaiKey", "compatibleKey"].includes(key)); return "fixture-secret"; },
    async openStream(url, options) {
      requests.push({ url, options: plain(options) });
      const id = "s" + ++serial, body = fx.chunks || [JSON.stringify(fx.payload)]; streams.set(id, [...body]);
      return { id, status: fx.status, headers: { "content-type": "application/json" } };
    },
    async readStream({ id }) { controller.signal.throwIfAborted(); const parts = streams.get(id), data = parts.shift() || ""; return { done: parts.length === 0, data }; },
    async closeStream({ id }) { closes.push(id); },
    async readMessageAttachment({ messageId, maxBytes }) { assert.equal(messageId, "reference"); assert.equal(maxBytes, 600 * 1024); return { data: png, mimeType: "image/png" }; },
    async assets(request) {
      if (request.action === "put") { stored.push(plain(request)); return { ref: ownRef }; }
      if (request.action === "publish") { publications.push(plain(request)); return { url: publishedUrl }; }
      if (request.action === "fromPublished") { assert.equal(request.url, publishedUrl); return { ref: ownRef }; }
      if (request.action === "info") return { bytes: Buffer.from(png, "base64").length, mimeType: "image/png" };
      if (request.action === "read") return { data: png, done: true };
      throw Error(request.action);
    },
    async getCapabilities() { return { features: { nativeModelRequests: true, modelResponseSelection: true } }; },
    async modelRequest(request) { requests.push({ modelRequest: plain(request) }); return { modelId: "codex-test", output: [{ type: "image_generation_call", status: "completed", result: png }] }; },
  } };
  return { ...fx, ctx, state: fx };
}
(async () => {
  const artwork = "图1窗台上的蓝杯子，杯身写着“给阿棠”，侧后方的暖光落在杯沿。";
  let fx = fixture({}, { prompt: artwork }); let result = await draw(fx.ctx);
  assert.equal(fx.requests[0].options.body.prompt, artwork, "the provider receives the image description, including requested lettering");
  assert.equal(fx.requests[0].url, "https://api.openai.com/v1/images/generations");
  assert.equal(fx.requests[0].options.body.model, "gpt-image-2.6-sunburst");
  assert.equal(fx.requests[0].options.body.n, 1); assert.equal(fx.requests[0].options.body.stream, true);
  assert.equal(fx.stored[0].data, png); assert.equal(result.images[0].mimeType, "image/png");
  assert(!JSON.stringify(result).includes(png)); assert(!JSON.stringify(result).includes("fixture-secret")); assert.equal(fx.closes.length, 1);
  assert.equal(fx.publications[0].shareable, true); assert.equal(fx.publications[0].metadata.reusable, false);
  fx = fixture({}, { purpose: "sticker", format: "gif" }); fx.state.payload = { data: [{ b64_json: gif }] };
  await draw(fx.ctx);
  assert.deepEqual(fx.publications[0].metadata, { generated: true, purpose: "sticker", reusable: false });
  assert.equal(fx.publications[0].compact, true); assert.equal(fx.stored[0].data, gif);
  fx = fixture({}, { purpose: "sticker", draft: true }); await draw(fx.ctx);
  assert.equal(fx.publications[0].metadata.reusable, false, "drafts are not marked as reusable outputs");
  fx = fixture({}, { references: [{ url: publishedUrl }] }); await draw(fx.ctx);
  assert.equal(fx.requests[0].url, "https://api.openai.com/v1/images/edits", "editing can adopt another plugin's published image");
  const chatRef = "openbot-asset://channel-media-example/images/example.png";
  fx = fixture({}, { references: [{ assetRef: chatRef }] });
  fx.ctx.principal.messageId = "reference";
  let pending;
  fx.ctx.api.getState = async () => pending;
  fx.ctx.api.updateState = async (_, update) => { pending = plain(update(pending)); };
  await assert.rejects(draw(fx.ctx), { code: "PLUGIN_PUBLIC_ERROR", message: /messageId.*index/ });
  fx.ctx.input.references = [];
  await assert.rejects(draw(fx.ctx), /保留全部 1 张/);
  assert.equal(fx.requests.length, 0);
  assert(!JSON.stringify(pending).includes(chatRef));
  const separate = fixture();
  separate.ctx.principal.messageId = "other-message";
  separate.ctx.api.getState = fx.ctx.api.getState;
  await draw(separate.ctx);
  assert.equal(separate.requests.length, 1, "a new source message can still generate without references");
  fx.ctx.input.references = [{ messageId: "reference" }];
  await draw(fx.ctx);
  assert.equal(fx.requests[0].options.body.images.length, 1);
  assert.deepEqual(pending, []);
  for (const ref of [{ url: "https://example.invalid/x" }, { assetRef: "pa_invalid" },
    { assetRef: ownRef, messageId: "reference" }, { url: publishedUrl, index: 1 }]) {
    const bad = fixture({}, { references: [ref] });
    await assert.rejects(draw(bad.ctx), { code: "PLUGIN_PUBLIC_ERROR" });
    assert.equal(bad.requests.length, 0);
  }
  const absent = fixture({}, { references: [{ messageId: "reference" }] });
  absent.ctx.api.readMessageAttachment = async () => ({ available: false, reason: "not_retained" });
  assert.equal((await draw(absent.ctx)).skipped, true);
  assert.equal(absent.requests.length, 0, "do not generate a different image when the required reference is gone");
  fx = fixture({}, { references: [{ messageId: "reference", index: 0 }] }); await draw(fx.ctx);
  assert.equal(fx.requests[0].url, "https://api.openai.com/v1/images/edits");
  assert.equal(fx.requests[0].options.body.images[0].image_url, "data:image/png;base64," + png);
  // Insert a valid, non-compressed PNG text chunk before IEND to exercise real file bytes.
  const original = Buffer.from(png, "base64");
  const chunk = Buffer.concat([Buffer.from("tEXtComment\0"), Buffer.alloc(6 * 1024 * 1024, 97)]);
  const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
  length.writeUInt32BE(chunk.length - 4); checksum.writeUInt32BE(require("node:zlib").crc32(chunk));
  const largePng = Buffer.concat([original.subarray(0, -12), length, chunk, checksum, original.subarray(-12)]).toString("base64");
  fx = fixture({}, { references: [{ messageId: "reference" }] });
  fx.ctx.api.getCapabilities = async () => ({ limits: { assetBytes: 16777216, attachmentInlineBytes: 16777216,
    nativeModelResultBytes: 25165824, httpBodyBytes: 25165824 } });
  fx.ctx.api.readMessageAttachment = async ({ maxBytes }) => {
    assert.equal(maxBytes, 16777216); return { mimeType: "image/png", data: largePng };
  };
  fx.state.chunks = [...Array(2001).fill("data: {}\n\n"), "data: " + JSON.stringify({ type: "image_generation.completed", b64_json: largePng }) + "\n\n"];
  await draw(fx.ctx);
  assert.equal(fx.requests[0].options.body.images[0].image_url, "data:image/png;base64," + largePng);
  assert.equal(fx.stored[0].data, largePng);
  fx = fixture({ openaiImageModel: "" });
  await assert.rejects(draw(fx.ctx), /选择画图模型/); assert.equal(fx.requests.length, 0);
  fx = fixture({ provider: "openai-responses", openaiTextModel: "" });
  await assert.rejects(draw(fx.ctx), /选择对话模型/); assert.equal(fx.requests.length, 0);
  fx = fixture(); fx.ctx.api.getSecret = async () => "fixture\u200b-secret";
  fx.ctx.api.database = async () => { throw Error("invalid key must not use drawing quota"); };
  await assert.rejects(draw(fx.ctx), /OpenAI API Key 格式无效/); assert.equal(fx.requests.length, 0);
  fx = fixture(); fx.ctx.principal.interactionOrigin = { requesterIds: ["owner", "member"] };
  await assert.rejects(draw(fx.ctx), /只允许主人画图/); assert.equal(fx.requests.length, 0);
  fx = fixture({ provider: "openai-images" }, { format: "gif", frameCount: 2, frameDurationMs: 150 });
  fx.state.payload = { data: [{ b64_json: gif }] }; result = await draw(fx.ctx);
  let body = fx.requests[0].options.body;
  assert.equal(body.model, "gpt-image-2.6-sunburst"); assert.equal(body.output_format, "gif");
  assert.equal(body.size, "auto"); assert.equal(body.frame_count, 2); assert.equal(body.frame_duration_ms, 150);
  assert(!("stream" in body)); assert(!("partial_images" in body));
  assert.equal(fx.stored[0].mimeType, "image/gif"); assert.equal(fx.stored[0].data, gif); assert.equal(result.images[0].mimeType, "image/gif");
  fx = fixture({ provider: "openai-images" }, { format: "gif", references: [{ messageId: "reference" }] });
  fx.state.payload = { data: [{ b64_json: gif }] }; await draw(fx.ctx);
  assert.equal(fx.requests[0].url, "https://api.openai.com/v1/images/edits"); assert.equal(fx.requests[0].options.body.images[0].image_url, "data:image/png;base64," + png);
  fx = fixture({ provider: "compatible-images", compatibleBaseUrl: "https://image.example/v1", compatibleImageModel: "custom" }, { format: "gif" });
  fx.state.payload = { data: [{ b64_json: gif }] }; await draw(fx.ctx);
  assert.equal(fx.requests[0].url, "https://image.example/v1/images/generations"); assert(!("stream" in fx.requests[0].options.body));
  fx = fixture({ provider: "codex" }, { format: "gif", frameCount: 2, frameDurationMs: 150 });
  fx.ctx.api.getSecret = async () => { throw Error("unexpected paid service"); };
  fx.ctx.api.modelRequest = async request => { fx.requests.push({ modelRequest: plain(request) });
    return { output: [{ type: "image_generation_call", status: "completed", result: gif }] }; };
  result = await draw(fx.ctx); body = fx.requests[0].modelRequest.tools[0];
  assert.equal(body.model, "gpt-image-2.6-flare"); assert.equal(body.output_format, "gif");
  assert.equal(body.frame_count, 2); assert.equal(body.frame_duration_ms, 150); assert.equal(result.images[0].mimeType, "image/gif");
  fx = fixture({ provider: "codex", codexImageModel: "gpt-image-2.6-sunburst" }, { format: "gif" });
  fx.ctx.api.getSecret = async () => { throw Error("Codex failure must not switch services"); };
  fx.ctx.api.modelRequest = async request => { fx.requests.push({ modelRequest: plain(request) }); throw Error("GIF unavailable"); };
  await assert.rejects(draw(fx.ctx), /GIF unavailable/); assert.equal(fx.requests.length, 1);
  assert.equal(fx.requests[0].modelRequest.tools[0].model, "gpt-image-2.6-sunburst");
  fx = fixture({ provider: "openai-responses" }, { format: "gif", frameCount: 2 });
  fx.state.payload = { status: "completed", output: [{ type: "image_generation_call", status: "completed", result: gif }] };
  await draw(fx.ctx); body = fx.requests[0].options.body;
  assert.equal(body.stream, true); assert.equal(body.tools[0].model, "gpt-image-2.6-sunburst");
  assert.equal(body.tools[0].output_format, "gif"); assert.equal(body.tools[0].frame_count, 2); assert(!("partial_images" in body.tools[0]));
  fx = fixture({ provider: "openai-images" }, { format: "gif" }); fx.state.payload = { data: [{ b64_json: png }] };
  await assert.rejects(draw(fx.ctx), /没有返回所请求的 GIF/); assert.equal(fx.stored.length, 0);
  fx = fixture({ provider: "openai-images" }, { format: "gif" });
  fx.state.payload = { data: [{ b64_json: "R0lGODlhAgABAIAAAExpcf8AACH5BAUAAAAALAAAAAACAAEAAAICTAoAOw==" }] };
  await assert.rejects(draw(fx.ctx), /静态图片/); assert.equal(fx.stored.length, 0);
  fx = fixture({ provider: "openai-images" }, { format: "gif" });
  fx.state.payload = { data: [{ b64_json: Buffer.from(gif, "base64").subarray(0, -2).toString("base64") }] };
  await assert.rejects(draw(fx.ctx), /有效的 GIF/); assert.equal(fx.stored.length, 0);
  for (const input of [{ format: "gif", frameCount: 17 }, { format: "gif", frameDurationMs: 19 }, { frameCount: 2 },
    { format: "gif", background: "transparent" }]) {
    fx = fixture({ provider: "openai-images" }, input); await assert.rejects(draw(fx.ctx)); assert.equal(fx.requests.length, 0);
  }
  fx = fixture({ provider: "openai-responses" });
  fx.state.payload = { status: "completed", output: [{ type: "image_generation_call", status: "completed", result: png }] }; await draw(fx.ctx);
  assert.equal(fx.requests[0].url, "https://api.openai.com/v1/responses");
  assert.equal(fx.requests[0].options.body.tools[0].type, "image_generation"); assert.equal(fx.requests[0].options.body.tool_choice.type, "image_generation");
  fx = fixture({ provider: "codex", codexModelId: "signed-in" }, { references: [{ assetRef: ownRef }] }); await draw(fx.ctx);
  const native = fx.requests[0].modelRequest;
  assert.equal(native.modelId, "signed-in"); assert.equal(native.tools[0].action, "edit");
  assert.equal(native.input[0].content[1].type, "input_image"); assert(!("headers" in native)); assert(!("model" in native));
  assert(!("responseModel" in native)); assert(!("model" in native.tools[0]));
  fx = fixture({ provider: "auto" }); fx.ctx.api.listModels = async () => [{ id: "logged-in", provider: "codex", primary: true, loginConfigured: true }];
  fx.ctx.api.getSecret = async () => { throw Error("auto Codex must not ask for a paid API key"); };
  await draw(fx.ctx); assert(!("responseModel" in fx.requests[0].modelRequest));
  assert(!("modelId" in fx.requests[0].modelRequest), "current chat's primary connection is reused");
  fx = fixture({ provider: "auto", codexResponseModel: "gpt-6-astra" });
  fx.ctx.api.listModels = async () => [{ id: "logged-in", provider: "codex", fallback: true, loginConfigured: true }];
  fx.ctx.api.getSecret = async () => { throw Error("Codex failure must not switch to a paid API key"); };
  fx.ctx.api.modelRequest = async request => { fx.requests.push({ modelRequest: plain(request) }); throw Error("provider unavailable"); };
  await assert.rejects(draw(fx.ctx), /provider unavailable/); assert.equal(fx.requests.length, 1);
  assert.equal(fx.requests[0].modelRequest.modelId, "logged-in");
  assert.equal(fx.requests[0].modelRequest.responseModel, "gpt-6-astra");
  fx = fixture({ provider: "codex" }); fx.ctx.api.getCapabilities = async () => ({ features: {} });
  await assert.rejects(draw(fx.ctx), /更新宿主/); assert.equal(fx.requests.length, 0);
  fx = fixture({ provider: "codex" }, { background: "transparent" });
  await draw(fx.ctx); assert.equal(fx.requests[0].modelRequest.tools[0].background, "transparent");
  fx = fixture({ provider: "compatible-images", compatibleBaseUrl: "https://image.example/v1", compatibleImageModel: "custom", compatibleStream: false }); await draw(fx.ctx);
  assert.equal(fx.requests[0].url, "https://image.example/v1/images/generations"); assert(!("stream" in fx.requests[0].options.body));
  fx = fixture({ provider: "compatible-images", compatibleBaseUrl: "https://image.example/v1", compatibleImageModel: "custom" }, { references: [{ messageId: "reference" }] });
  await assert.rejects(draw(fx.ctx), /JSON 参考图/); assert.equal(fx.requests.length, 0);
  fx.ctx.config.compatibleJsonEdits = true; await draw(fx.ctx); assert(fx.requests[0].options.body.images.length);
  fx = fixture({ provider: "compatible-responses", compatibleBaseUrl: "https://image.example/v1", compatibleImageModel: "image", compatibleTextModel: "text" });
  const event = { type: "response.completed", response: { status: "completed", output: [{ type: "image_generation_call", status: "completed", result: png }] } };
  const sse = "event: response.created\ndata: {\"type\":\"response.created\"}\n\nevent: response.completed\ndata: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n";
  fx.state.chunks = [sse.slice(0, 42), sse.slice(42, 140), sse.slice(140)]; await draw(fx.ctx);
  assert.equal(fx.requests[0].options.body.model, "text"); assert.equal(fx.requests[0].options.body.tools[0].model, "image");
  fx = fixture(); fx.state.chunks = ["data: " + JSON.stringify({ type: "image_generation.completed", b64_json: png }) + "\n\n"];
  await draw(fx.ctx); assert.equal(fx.stored[0].data, png);
  fx = fixture(); fx.state.payload = { data: [{ url: "https://cdn.example/image.png" }] };
  const open = fx.ctx.api.openStream;
  fx.ctx.api.openStream = async (url, options) => {
    if (url.startsWith("https://cdn")) { fx.state.chunks = [Buffer.from(png, "base64").subarray(0, 17).toString("base64"), Buffer.from(png, "base64").subarray(17).toString("base64")]; }
    return open(url, options);
  };
  await draw(fx.ctx); assert.equal(fx.stored[0].data, png); assert.equal(fx.requests[1].options.headers, undefined, "CDN never receives provider auth");
  fx = fixture(); fx.state.status = 429; await assert.rejects(draw(fx.ctx), error => error.status === 429 && /HTTP 429/.test(error.message)); assert.equal(fx.requests.length, 1); assert.equal(fx.closes.length, 1);
  for (const [chunks, message, details] of [
    [['{"error":{"code":"unsupported_value",', '"param":"tools[0].size","message":"fixture-secret"}}'],
      "画图服务不接受本次 size 的取值（HTTP 400）。", { upstreamCode: "unsupported_value", upstreamParam: "tools[0].size" }],
    [[JSON.stringify({ error: { code: "image_generation_user_error", param: "images[0].image_url", message: "fixture-secret" } })],
      "画图请求失败（HTTP 400）。", { upstreamCode: "image_generation_user_error", upstreamParam: "images[0].image_url" }],
    [[JSON.stringify({ error: { message: "Unknown parameter: 'quality'. fixture-secret" } })], "画图服务不支持参数 quality（HTTP 400）。"],
    [[JSON.stringify({ error: { code: "model_not_found" } })], "画图服务未找到所选模型（HTTP 400）。", { upstreamCode: "model_not_found" }],
    [[JSON.stringify({ error: { code: null, param: "output_format" } })], "画图服务拒绝了参数 output_format（HTTP 400）。", { upstreamParam: "output_format" }],
    [[JSON.stringify({ error: { code: "fixture-secret", param: "data:image/gif;base64,fixture-secret", message: "fixture-secret" } })], "画图请求失败（HTTP 400）。"],
    [["upstream HTML fixture-secret"], "画图请求失败（HTTP 400）。"],
    [["x".repeat(8193)], "画图请求失败（HTTP 400）。"],
  ]) {
    fx = fixture(); fx.state.status = 400; fx.state.chunks = chunks;
    await assert.rejects(draw(fx.ctx), error => {
      assert.deepEqual(error.details && plain(error.details), details);
      return error.code === "PLUGIN_PUBLIC_ERROR" && error.status === 400 && error.message === message;
    });
    assert.equal(fx.requests.length, 1); assert.equal(fx.closes.length, 1);
  }
  fx = fixture(); fx.state.status = 403; fx.ctx.api.readStream = async () => { throw Error("upstream read failed"); };
  await assert.rejects(draw(fx.ctx), error => error.code === "PLUGIN_PUBLIC_ERROR" && error.message === "画图服务拒绝访问（HTTP 403）。");
  assert.equal(fx.closes.length, 1);
  fx = fixture(); fx.state.chunks = ["data: {\"type\":\"response.failed\",\"error\":{\"message\":\"fixture-secret\"}}\n\n"];
  await assert.rejects(draw(fx.ctx), error => error.code === "PLUGIN_PUBLIC_ERROR" && error.message === "画图服务返回了失败状态。"); assert.equal(fx.requests.length, 1);
  fx = fixture(); fx.state.chunks = ['data: {"type":"response.failed","response":{"error":{"code":"insufficient_quota"}}}\n\n'];
  await assert.rejects(draw(fx.ctx), error => error.code === "PLUGIN_PUBLIC_ERROR" && error.message === "画图服务报告可用额度不足。");
  const failure = "画图服务返回了失败状态。";
  const rejected = { code: "image_generation_user_error", param: "images[0].image_url", message: "fixture-secret" };
  const diagnostic = { upstreamCode: rejected.code, upstreamParam: rejected.param };
  for (const [payload, message, details] of [
    [{ type: "error", ...rejected }, failure, diagnostic],
    [{ type: "response.failed", response: { error: rejected } }, failure, diagnostic],
    [{ status: "failed", error: rejected }, failure, diagnostic],
    [{ type: "error", error: { code: "moderation_blocked", param: "prompt" } },
      "画图服务因内容策略拒绝了请求。", { upstreamCode: "moderation_blocked", upstreamParam: "prompt" }],
    [{ type: "error", error: { code: "content_policy_violation", param: "prompt" } },
      "画图服务因内容策略拒绝了请求。", { upstreamCode: "content_policy_violation", upstreamParam: "prompt" }],
    [{ type: "error", code: "fixture-secret", param: "data:image/png;base64,fixture-secret" }, failure, undefined],
    [{ status: "failed" }, failure, undefined],
  ]) {
    fx = fixture();
    const raw = JSON.stringify(payload);
    fx.state.chunks = payload.type ? ["data: " + raw.slice(0, 12), raw.slice(12) + "\n\n"] : [raw];
    await assert.rejects(draw(fx.ctx), error => {
      assert.deepEqual(error.details && plain(error.details), details);
      return error.code === "PLUGIN_PUBLIC_ERROR" && error.message === message;
    });
    assert.equal(fx.requests.length, 1); assert.equal(fx.closes.length, 1); assert.equal(fx.stored.length, 0);
  }
  fx = fixture({ provider: "compatible-images", compatibleBaseUrl: "https://image.example/v1", compatibleImageModel: "custom" });
  fx.state.payload = { status: "failed", error: rejected };
  await assert.rejects(draw(fx.ctx), error => error.message === failure && error.details === undefined);
  fx = fixture(); fx.state.chunks = ["x".repeat(8 * 1024 * 1024 + 1)]; await assert.rejects(draw(fx.ctx), /过大/); assert.equal(fx.closes.length, 1);
  fx = fixture(); fx.state.payload = { data: [{ b64_json: "AAAA" }] }; await assert.rejects(draw(fx.ctx), /有效/); assert.equal(fx.stored.length, 0);
  fx = fixture(); const tooManyPixels = Buffer.from(png, "base64"); tooManyPixels.writeUInt32BE(100000, 16); tooManyPixels.writeUInt32BE(100000, 20);
  fx.state.payload = { data: [{ b64_json: tooManyPixels.toString("base64") }] }; await assert.rejects(draw(fx.ctx), /尺寸/); assert.equal(fx.stored.length, 0);
  fx = fixture(); fx.state.payload = { data: [{ b64_json: png }, { b64_json: png }] }; await assert.rejects(draw(fx.ctx), /数量/);
  fx = fixture({ provider: "compatible-images", compatibleBaseUrl: "https://user:password@example.org/v1", compatibleImageModel: "custom" });
  await assert.rejects(draw(fx.ctx), /HTTPS/); assert.equal(fx.requests.length, 0);
  fx = fixture(); fx.state.chunks = ["data: {\"type\":\"response.created\"}\n\n"];
  await assert.rejects(draw(fx.ctx), /没有收到完成/); assert.equal(fx.stored.length, 0);
  fx = fixture({ provider: "codex" }); fx.ctx.api.modelRequest = async () => {
    fx.controller.abort(Error("late canceled")); return { output: [{ type: "image_generation_call", result: png }] };
  };
  await assert.rejects(draw(fx.ctx), /late canceled/); assert.equal(fx.stored.length, 0, "late model result cannot publish after cancellation");
  fx = fixture({}, { background: "transparent", format: "jpeg" }); await assert.rejects(draw(fx.ctx), /PNG/); assert.equal(fx.requests.length, 0);
  fx = fixture(); fx.ctx.api.readStream = async () => { fx.controller.abort(Error("cancel fixture")); throw fx.controller.signal.reason; };
  await assert.rejects(draw(fx.ctx), /cancel fixture/); assert.equal(fx.closes.length, 1); assert.equal(fx.stored.length, 0);
  console.log("Image studio: isolated VM; five adapters; JSON edits; SSE/binary chunks; scoped assets; no retry/auth leakage; limits and cancellation passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
