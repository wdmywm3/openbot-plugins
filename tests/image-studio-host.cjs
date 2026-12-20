"use strict";
// Test-only dependency on a host checkout; shipped plugin code uses only ctx.api.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const host = path.resolve(process.argv[2] || process.env.OPENBOT_HOST_ROOT || path.join(__dirname, "../../openbot"));
const hostRequire = require("node:module").createRequire(path.join(host, "package.json"));
const fromHost = name => hostRequire("./electron/lib/" + name);
const { createPluginCommands } = fromHost("commands/extensions/plugin-commands.cjs");
const { createChannelPluginRegistryService } = fromHost("features/channels/channel-plugin-registry-service.cjs");
const { createChannelPluginRuntimeService, shutdownPluginWorkers } = fromHost("features/channels/channel-plugin-runtime-service.cjs");
const { pluginAuthorization, decidePluginAuthorization } = fromHost("plugins/plugin-authorization.cjs");
const { sessionAssetWritePath, sessionAssetRef } = fromHost("context/session-asset-paths.cjs");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-image-host-")); let runtime, pluginData;
  const diagnostics = fromHost("app/runtime-diagnostics.cjs"), rows = [];
  const reportRuntimeError = diagnostics.reportRuntimeError;
  let upstreamRejection;
  diagnostics.reportRuntimeError = (error, context) => {
    if (error.status === 400) upstreamRejection = error.details;
    return reportRuntimeError(error, context);
  };
  diagnostics.setRuntimeDiagnostics({ record(level, event, { code, message, upstreamCode, upstreamParam }) {
    rows.push({ level, event, code, message, upstreamCode, upstreamParam });
  } });
  try {
    const channel = { id: "images", enabled: true, config: { ownerUsers: ["owner"], modelId: "signed-in" } };
    const store = { root, data: { channels: [channel], models: [{ id: "signed-in", name: "Logged-in model", provider: "codex", modelName: "gpt-6.1-terra", codexProfileId: "profile-fixture", enabled: true }],
      sessions: [{ id: "session", channelId: channel.id, channelChatId: "chat" }] }, save() {}, async flush() {} };
    const arrays = name => store.data[name] ||= [];
    const installer = createPluginCommands({ fs, path, getStore: () => store, getCommands: () => ({}), ensureStoreArray: arrays });
    const installed = await installer.importPluginFromPath({ pluginPath: path.resolve(__dirname, "../plugins/image-studio") });
    assert.equal(installed.authorization.status, "pending");
    const registry = createChannelPluginRegistryService({ store, ensureStoreArray: arrays, scheduleSave() {} }), saved = store.data.plugins.find(p => p.id === "image-studio");
    decidePluginAuthorization(saved, pluginAuthorization(saved).fingerprint, true);
    saved.globalSecrets = { openaiKey: { encrypted: "fixture" }, compatibleKey: { encrypted: "fixture" } };
    const binding = channel.config.botPlugins.find(p => p.id === "image-studio");
    const plugin = { ...binding, authorization: pluginAuthorization(saved), config: { ...binding.config, provider: "openai-images",
      openaiImageModel: "gpt-image-2.6-flare", instanceHourlyDefault: 1000, instanceDailyDefault: 1000, globalHourly: 1000, globalDaily: 1000 } };
    pluginData = fromHost("plugins/plugin-data-store.cjs").createPluginDataStore({ rootFor: (channelId, pluginId) => path.join(root, "data", channelId, pluginId) }).background;
    const png = await hostRequire("sharp")({ create: { width: 16, height: 16, channels: 3, background: "blue" } }).png().toBuffer();
    const smallGif = Buffer.from("R0lGODlhAgABAIEAAExpcQD/AP8AAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFCgAAACwAAAAAAgABAAACAlQKACH5BAUPAAAALAAAAAACAAEAgUxpcf//AAAA/wAAAAICVAoAOw==", "base64");
    const block = Buffer.concat([Buffer.from([255]), Buffer.alloc(255, 65)]);
    const comment = Buffer.concat([Buffer.from([33, 254]), ...Array(4600).fill(block), Buffer.from([0])]);
    const gif = Buffer.concat([smallGif.subarray(0, -1), comment, smallGif.subarray(-1)]);
    assert.equal((await hostRequire("sharp")(gif, { animated: true }).metadata()).pages, 2);
    const large = Buffer.concat([png, Buffer.alloc(950000, 11)]), encoded = large.toString("base64");
    const sourceFile = sessionAssetWritePath({ path, root, sessionId: "session", kind: "images", fileName: "source.png" }); fs.writeFileSync(sourceFile, png);
    const message = { id: "reference", chatId: "chat", media: [{ type: "image", assetRef: sessionAssetRef("session", "images", "source.png") }] };
    const requests = [], nativeCalls = []; let slowStarted = false, slowCanceled = false, nativeStarted = false, nativeCanceled = false;
    const completionMessages = [];
    runtime = createChannelPluginRuntimeService({ fs, path, store, ensureStoreArray: arrays, resolveChannel: id => id === channel.id ? channel : null,
      toolCompletions: {
        scope: (_channel, _plugin, _principal, ctx, previous) => ctx.requestId === "drawing-error-receipt" ? previous || { requestMessageId: "draw-request" } : null,
        notify: async job => { completionMessages.push(job); },
      },
      botPluginsFor: () => [plugin], makeId: () => "fixture-" + Math.random().toString(16).slice(2), safeError: String,
      pluginData: { database: (...args) => pluginData.database(...args) },
      isNapCatOneBotChannel: () => false, getPluginState: registry.getPluginState, setPluginState: registry.setPluginState, pluginStateScopeId: registry.pluginStateScopeId,
      channelEventByReference: (_channel, chat, id) => chat === "chat" && id === "reference" ? message : null,
      secretStore: { isSecretEnvelope: value => value?.encrypted === "fixture", decryptSecret: () => "\ufeff Bearer fixture-key\r\n" },
      requestPluginModel: async ({ request, signal, assertActive }) => {
        assertActive(); signal.throwIfAborted(); nativeCalls.push(request);
        assert(!("token" in request)); assert(!("headers" in request)); assert(!("model" in request));
        assert.equal(request.tools[0].type, "image_generation");
        if (request.input[0].content[0].text === "native slow") {
          nativeStarted = true;
          await new Promise((resolve, reject) => signal.addEventListener("abort", () => { nativeCanceled = true; reject(signal.reason); }, { once: true }));
        }
        return { modelId: "signed-in", output: [{ type: "image_generation_call", status: "completed",
          result: (request.tools[0].output_format === "gif" ? gif : png).toString("base64") }] };
      },
      readResponseBytes: async (response, max) => { const bytes = Buffer.from(await response.arrayBuffer()); assert(bytes.length <= max); return bytes; },
      guardedFetch: async (url, options) => {
        if (String(url).endsWith("/models")) {
          assert.equal(options.method, "GET"); assert.equal(options.headers.authorization, "Bearer fixture-key");
          return Response.json({ data: [{ id: "gpt-image-2.6-flare" }, { id: "conversation" }] });
        }
        const body = options.body ? JSON.parse(options.body) : null; requests.push({ url: String(url), body, headers: options.headers });
        assert.equal(options.headers.authorization, "Bearer fixture-key");
        if (body.prompt === "slow") {
          slowStarted = true;
          return new Response(new ReadableStream({ cancel() { slowCanceled = true; } }), { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        if (body.prompt === "denied") return Response.json({ error: { message: "fixture-key" } }, { status: 429 });
        if (body.prompt === "rejected size") return Response.json({ error: { code: "unsupported_value", param: "size", message: "fixture-key" } }, { status: 400 });
        if (body.prompt === "stream failure") return new Response(
          'data: {"type":"error","code":"image_generation_user_error","param":"images[0].image_url","message":"fixture-key"}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } });
        if (body.prompt === "animated") {
          assert.equal(body.model, "gpt-image-2.6-flare"); assert.equal(body.output_format, "gif");
          assert.equal(body.frame_count, 2); assert(!("stream" in body)); assert(!("partial_images" in body));
          return Response.json({ data: [{ b64_json: gif.toString("base64") }] });
        }
        if (body.prompt === "edit") assert.equal(body.images[0].image_url, "data:image/png;base64," + png.toString("base64"));
        const response = body.input
          ? { type: "response.completed", response: { status: "completed", output: [{ type: "image_generation_call", status: "completed", result: encoded }] } }
          : { type: body.images ? "image_edit.completed" : "image_generation.completed", b64_json: encoded };
        const payload = Buffer.from("data: " + JSON.stringify(response) + "\n\n"), chunks = [];
        for (let i = 0; i < payload.length; i += 49123) chunks.push(payload.subarray(i, i + 49123));
        return new Response(new ReadableStream({ pull(controller) { if (chunks.length) controller.enqueue(chunks.shift()); else controller.close(); } }),
          { status: 200, headers: { "content-type": "text/event-stream" } });
      } });
    const catalogAction = plugin.actions.find(action => action.id === "model_catalog");
    const models = await runtime.runPluginAction(channel, plugin, catalogAction, { source: "openai", target: "image" });
    assert.deepEqual(models.models.map(item => item.id), ["gpt-image-2.6-flare"]);
    const context = { requestId: "draw", purpose: "chat", channelPrincipal: { source: "channel", channelId: channel.id, chatId: "chat", senderId: "member", messageType: "group" } };
    const { effectiveSkills } = fromHost("plugins/plugin-skill-upload.cjs");
    const builtin = plugin.skills;
    plugin.skills = effectiveSkills(builtin, plugin.ui, null);
    const primary = plugin.skills.find(skill => skill.name === "image-studio:imagegen");
    const guide = await runtime.readPluginSkillForModel(primary.id, {}, context);
    assert.match(guide.skillContext, /未明确指定新图的画面时[,，]自行设计一幕/);
    assert.match(guide.skillContext, /在主体或整体构图上产生一眼可见的变化/);
    assert((await runtime.readPluginSkillForModel(primary.id, { resource: "references/prompting.md" }, context)).success);
    plugin.skills = effectiveSkills(builtin, plugin.ui, { target: "imagegen", content: "自定义正文", revision: "fixture",
      resources: { "references/light.md": "杯沿反射窗外的暖光。" } });
    assert.match((await runtime.readPluginSkillForModel(primary.id, {}, context)).skillContext, /自定义正文/);
    assert.match((await runtime.readPluginSkillForModel(primary.id, { resource: "references/light.md" }, context)).skillContext, /杯沿反射窗外的暖光/);
    await assert.rejects(runtime.readPluginSkillForModel(primary.id, { resource: "references/prompting.md" }, context), /没有这个参考文件/);
    const tool = "plugin__image-studio__draw_image";
    const drawTool = runtime.pluginToolSchemas(context).find(t => t.function.name === tool);
    assert.ok(drawTool);
    const promptDescription = drawTool.function.parameters.properties.prompt.description;
    assert.match(promptDescription, /用户未指定新图画面时自行设计/);
    assert.match(promptDescription, /动作、视角或主体布局上明显不同的新构思/);
    assert.match(promptDescription, /复刻、修复和局部编辑按用户指定范围/);
    plugin.skills = builtin;
    async function finish(input, requestKey, expectedStatus = "completed", actor = context, toolName = tool) {
      let job = await runtime.runNativePluginTool(toolName, { action: "start", requestKey, input }, actor);
      for (let i = 0; job.status === "running" && i < 200; i++) { await delay(25); job = await runtime.runPluginTool({ action: "status", pluginId: plugin.id, jobId: job.id }, actor); }
      assert.equal(job.status, expectedStatus, job.error); return job;
    }
    assert.equal(plugin.config.allowNonOwnerDrawing, false);
    for (const mode of ["image", "selfie"]) {
      const blocked = await finish({ mode, prompt: "blocked" }, `blocked-${mode}`, "failed");
      assert.match(blocked.error, /只允许主人画图/);
    }
    assert.equal(requests.length, 0);
    const owner = { ...context, channelPrincipal: { ...context.channelPrincipal, senderId: "owner" } };
    let last = Date.now(), maxGap = 0;
    const heartbeat = setInterval(() => { const now = Date.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 5);
    let drawn;
    try {
      drawn = await finish({ prompt: "large" }, "single", "completed", owner);
      assert.equal(drawn.result.images[0].mimeType, "image/png"); assert(!JSON.stringify(drawn.result).includes(encoded));
      assert(drawn.result.images[0].url.startsWith("openbot-"), "host publishes its opaque media URL");
      const again = await finish({ prompt: "large" }, "single", "completed", owner); assert.equal(again.id, drawn.id); assert.equal(requests.length, 1, "same request key never resubmits chargeable API");
      const previous = { channelId: channel.id, chatId: "chat", pluginId: plugin.id, authorization: "previous-grant" };
      const mediaStore = fromHost("plugins/plugin-assets.cjs").createPluginAssets({ root });
      const { url: originalUrl } = await mediaStore.call(previous, { action: "publish", ref: drawn.result.images[0].assetRef,
        shareable: true, metadata: { generated: true, purpose: "image", reusable: false } });
      const recover = "plugin__image-studio__recover_image";
      const sendImage = url => runtime.resolvePluginMedia(channel, "chat", [{ type: "image", data: { file: url } }]);
      await assert.rejects(sendImage(originalUrl), /授权已变更/);
      const deniedRecovery = await finish({ url: originalUrl }, "recover-denied", "failed", context, recover);
      assert.match(deniedRecovery.error, /只允许主人/);
      const recovered = await finish({ url: originalUrl }, "recover", "completed", owner, recover);
      assert.notEqual(recovered.result.images[0].url, originalUrl);
      assert.equal((await sendImage(recovered.result.images[0].url))[0].data.file, "base64://" + encoded);
      assert.equal(requests.length, 1, "recovering an existing drawing makes no new generation request");
      assert.equal(nativeCalls.length, 0);
      plugin.config.allowNonOwnerDrawing = true;
      await finish({ prompt: "edit", references: [{ messageId: "reference" }] }, "edit");
      assert.equal(requests.at(-1).url, "https://api.openai.com/v1/images/edits");
      const scoped = { ...context, requestId: "drawing-ref", channelPrincipal: { ...context.channelPrincipal, messageId: message.id } };
      const priorCalls = requests.length;
      const mismatch = await finish({ prompt: "edit", references: [{ messageId: message.id },
        { assetRef: sessionAssetRef("session", "images", "other.png") }] }, "mismatch", "failed", scoped);
      assert.match(mismatch.error, /不匹配.*messageId.*index/);
      assert.equal(mismatch.errorCode, "PLUGIN_PUBLIC_ERROR");
      for (const references of [undefined, [{ messageId: message.id }]]) {
        const retry = await finish({ prompt: "retry", ...(references ? { references } : {}) }, "retry-" + (references?.length || 0), "failed", scoped);
        assert.match(retry.error, /保留全部 2 张/);
      }
      assert.equal(requests.length, priorCalls);
      await finish({ prompt: "edit", references: [{ messageId: message.id }, { assetRef: message.media[0].assetRef }] }, "corrected", "completed", scoped);
      assert.equal(requests.at(-1).body.images.length, 2);
      assert.equal(requests.at(-1).body.images[1].image_url, "data:image/png;base64," + png.toString("base64"));
      const animated = await finish({ prompt: "animated", format: "gif", frameCount: 2 }, "animated");
      assert.equal(animated.result.images[0].mimeType, "image/gif");
      const delivered = await runtime.resolvePluginMedia(channel, "chat", [{ type: "image", data: { file: animated.result.images[0].url } }]);
      assert.equal(delivered[0].data.file, "base64://" + gif.toString("base64"), "delivery preserves every GIF frame");
      plugin.config.provider = "compatible-responses"; plugin.config.compatibleBaseUrl = "https://images.example/v1";
      plugin.config.compatibleTextModel = "text-fixture"; plugin.config.compatibleImageModel = "image-fixture";
      await finish({ prompt: "response" }, "responses"); assert.equal(requests.at(-1).body.tools[0].model, "image-fixture");
      assert(maxGap < 500, `large streamed image blocked host event loop for ${maxGap} ms`);
    } finally { clearInterval(heartbeat); }
    const sent = [{ type: "image", data: { file: drawn.result.images[0].url } }];
    const resolved = await runtime.resolvePluginMedia(channel, "chat", sent); assert.equal(resolved[0].data.file, "base64://" + encoded);
    await assert.rejects(runtime.resolvePluginMedia(channel, "other-chat", sent), /不可用|当前范围没有可读取的这项媒体/);
    plugin.config.provider = "codex"; plugin.config.codexModelId = "signed-in";
    await finish({ prompt: "native", references: [{ messageId: "reference" }] }, "native");
    assert.equal(nativeCalls.length, 1); assert.equal(nativeCalls[0].modelId, "signed-in");
    assert(!("responseModel" in nativeCalls[0])); assert(!("model" in nativeCalls[0].tools[0]));
    plugin.config.provider = "auto"; plugin.config.codexModelId = "";
    await finish({ prompt: "auto Codex" }, "auto-codex");
    assert.equal(nativeCalls.length, 2); assert(!("modelId" in nativeCalls[1]));
    assert(!("responseModel" in nativeCalls[1]), "the configured Terra model controls the default request");
    plugin.config.provider = "codex"; plugin.config.codexModelId = "signed-in";
    const nativeGif = await finish({ prompt: "native animated", format: "gif", frameCount: 2 }, "native-gif");
    assert.equal(nativeCalls.length, 3); assert.equal(nativeCalls[2].tools[0].model, "gpt-image-2.6-flare");
    assert.equal(nativeCalls[2].tools[0].frame_count, 2); assert.equal(nativeGif.result.images[0].mimeType, "image/gif");
    const nativeDelivery = await runtime.resolvePluginMedia(channel, "chat", [{ type: "image", data: { file: nativeGif.result.images[0].url } }]);
    assert.equal(nativeDelivery[0].data.file, "base64://" + gif.toString("base64"));
    const permissions = [...plugin.permissions];
    async function permissionFailure(missing, key) {
      plugin.permissions = permissions.filter(p => p !== missing);
      let job = await runtime.runNativePluginTool(tool, { action: "start", requestKey: key, input: { prompt: "native" } }, context);
      for (let i = 0; job.status === "running" && i < 100; i++) { await delay(10); job = await runtime.runPluginTool({ action: "status", pluginId: plugin.id, jobId: job.id }, context); }
      assert.equal(job.status, "failed"); assert.match(job.error, new RegExp(missing));
      plugin.permissions = [...permissions];
    }
    await permissionFailure("model:request", "without-request"); await permissionFailure("model:select", "without-select");
    assert.equal(nativeCalls.length, 3, "missing permission never dispatches a model request");
    const nativeSlow = await runtime.runNativePluginTool(tool, { action: "start", requestKey: "native-slow", input: { prompt: "native slow" } }, context);
    for (let i = 0; !nativeStarted && i < 100; i++) await delay(10);
    assert(nativeStarted);
    await runtime.runPluginTool({ action: "cancel", pluginId: plugin.id, jobId: nativeSlow.id }, context);
    for (let i = 0; !nativeCanceled && i < 100; i++) await delay(10);
    assert(nativeCanceled, "cancel interrupts the native model before image publication");
    plugin.config.provider = "openai-images";
    const count = requests.length;
    const slow = await runtime.runNativePluginTool(tool, { action: "start", requestKey: "slow", input: { prompt: "slow" } }, context);
    for (let i = 0; !slowStarted && i < 500; i++) await delay(10);
    assert(slowStarted, JSON.stringify(await runtime.runPluginTool({ action: "status", pluginId: plugin.id, jobId: slow.id }, context))); assert.equal(slow.status, "running");
    const duringDraw = await finish({ url: drawn.result.images[0].url }, "recover-during-draw", "completed", owner,
      "plugin__image-studio__recover_image");
    assert.ok(duringDraw.result.images[0].url);
    await runtime.runPluginTool({ action: "cancel", pluginId: plugin.id, jobId: slow.id }, context);
    for (let i = 0; !slowCanceled && i < 100; i++) await delay(10);
    assert(slowCanceled, "cancel closes the underlying HTTP response"); assert.equal(requests.length, count + 1);
    const receiptContext = { ...owner, requestId: "drawing-error-receipt" };
    const failed = await finish({ prompt: "rejected size" }, "rejected-size", "failed", receiptContext);
    const failureText = "画图服务不接受本次 size 的取值（HTTP 400）。";
    assert.equal(failed.error, failureText, "the submitter sees the original plugin failure");
    assert.deepEqual(upstreamRejection, { upstreamCode: "unsupported_value", upstreamParam: "size" });
    const result = await runtime.runPluginTool({ action: "result", pluginId: plugin.id, jobId: failed.id }, receiptContext);
    assert.equal(result.error, failureText, "the model's result query receives the diagnostic");
    runtime.startCompletionNotifications();
    for (let i = 0; i < 200 && !completionMessages.some(job => job.id === failed.id); i++) await delay(25);
    const receipt = completionMessages.find(job => job.id === failed.id);
    assert.equal(receipt?.cardError, failureText);
    assert.equal(receipt?.publicError, failureText, "the chat event and desktop card receive the same safe reason");
    await runtime.stopCompletionNotifications();
    const streamFailure = await finish({ prompt: "stream failure" }, "stream-failure", "failed", owner);
    assert.equal(streamFailure.error, "画图服务返回了失败状态。");
    assert(rows.some(row => row.code === "PLUGIN_PUBLIC_ERROR" && row.upstreamCode === "image_generation_user_error"
      && row.upstreamParam === "images[0].image_url" && !row.message.includes("fixture-key")));
    let denied = await runtime.runNativePluginTool(tool, { action: "start", requestKey: "denied", input: { prompt: "denied" } }, context);
    for (let i = 0; denied.status === "running" && i < 500; i++) { await delay(20); denied = await runtime.runPluginTool({ action: "status", pluginId: plugin.id, jobId: denied.id }, context); }
    assert.equal(denied.status, "failed"); assert(!JSON.stringify(denied).includes("fixture-key"));
    assert(rows.some(row => row.level === "warn" && row.message === "上游服务限制了本次请求（HTTP 429）。"));
    plugin.config.provider = "codex";
    fs.writeFileSync(sourceFile, gif); // QQ can preserve a PNG-looking filename for GIF bytes.
    const motionRefs = [{ messageId: "reference" }, { assetRef: drawn.result.images[0].assetRef },
      { url: nativeGif.result.images[0].url }];
    let ticks = 0;
    const duringDecode = setInterval(() => ticks++, 5);
    try {
      await finish({ prompt: "match motion", references: motionRefs }, "motion-refs", "completed", owner);
    } finally { clearInterval(duringDecode); }
    assert(ticks > 0);
    const [instruction, first, still, otherFirst, sheet, otherSheet] = nativeCalls.at(-1).input[0].content;
    assert.equal(nativeCalls.at(-1).input[0].content.length, 6);
    assert.match(instruction.text, /图4是图1的动作参考/);
    assert.match(instruction.text, /图5是图3的动作参考/);
    assert.equal(still.image_url, "data:image/png;base64," + encoded);
    for (const image of [first, otherFirst, sheet, otherSheet]) assert.match(image.image_url, /^data:image\/png;base64,/);
    assert.notEqual(first.image_url, sheet.image_url);
    fs.writeFileSync(sourceFile, Buffer.from("unsupported"));
    const invalid = await finish({ prompt: "invalid", references: [{ messageId: "reference" }] }, "bad-reference", "failed", owner);
    assert.match(invalid.error, /图片格式不受支持，请使用 PNG、JPEG、WebP 或 GIF/);
    plugin.config.instanceHourly = 1;
    const beforeQuota = requests.length;
    const limited = await finish({ prompt: "quota" }, "over-quota", "failed", { ...owner, requestId: "new-request" });
    assert.equal(requests.length, beforeQuota);
    assert(rows.some(row => row.level === "info" && row.code === "PLUGIN_PUBLIC_ERROR" && row.message === limited.error));
    plugin.enabled = false;
    await assert.rejects(Promise.resolve().then(() => runtime.runNativePluginTool(tool, { prompt: "revoked" }, context)), /不可用/);
    console.log(`Image studio host: installed/authorized; >1 MiB SSE; reference edit; Responses/native models; permission denial; dedup; scoped media; 429; cancellation; heartbeat ${maxGap} ms passed`);
  } finally {
    diagnostics.reportRuntimeError = reportRuntimeError;
    diagnostics.setRuntimeDiagnostics(null);
    runtime?.clearChannelPluginPollTimers?.({ id: "images" }); await runtime?.pauseForDataSnapshot(); await pluginData?.pause(); shutdownPluginWorkers();
    const resolved = path.resolve(root); assert(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith("openbot-image-host-"));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
