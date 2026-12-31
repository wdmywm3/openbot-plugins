"use strict";

const START_FIELDS = new Set(["source", "source_type", "message_id", "attachment_index", "start_seconds", "end_seconds", "frame_count", "sampling", "timestamps", "crop", "request_id", "mode", "tab_id", "media_id", "audio", "detail"]);
const MEDIA = /\.(mp4|mkv|webm|mov|avi|m4v|flv|wmv|mpg|mpeg|ts|m2ts|ogv|3gp|3g2|mp3|m4a|wav|ogg|opus|flac|aac|aiff|aif)$/i;
const remote = source => typeof source === "string" && /^https?:\/\//i.test(source);
const permissionFailure = error => /授权|审核|权限|撤销|不属于|未声明|禁止|permission|revoked|denied/i.test(String(error.message || ""));
const video = item => ["video", "audio"].includes(item?.type) || /^(video|audio)\//i.test(item?.mimeType || item?.mediaType || "")
  || item?.type === "file" && MEDIA.test(item.name || item.fileName || "");

async function call(ctx, name, args) {
  ctx.signal?.throwIfAborted();
  const response = await ctx.api.callTool({ pluginId: "watch", pluginServer: "watch", name, arguments: args, timeoutMs: 120000 });
  if (response?.isError || response?.success === false) throw serviceFailure(response, "WATCH_TOOL_FAILED", "Watch 读取失败",
    response.content?.find(x => x.type === "text")?.text);
  let value = response?.structuredContent;
  if (!value) {
    try { value = JSON.parse((response?.content || []).find(x => x.type === "text")?.text || "null"); } catch { /* below */ }
  }
  if (!value || typeof value !== "object") throw Object.assign(new Error("Watch 返回了无效结果"), { code: "WATCH_INVALID_RESULT" });
  if (value.status === "failed") throw serviceFailure({ structuredContent: value }, "WATCH_JOB_FAILED", "视频处理失败", value.stage);
  return value;
}

const MAX_HISTORY_SCAN_PAGES = 50;

async function message(ctx, id) {
  const matches = item => String(item?.id || "") === id || String(item?.providerMessageId || "") === id;
  if (matches(ctx.message)) return ctx.message;
  let cursor;
  const seen = new Set();
  for (let page = 0; page < MAX_HISTORY_SCAN_PAGES; page += 1) {
    ctx.signal?.throwIfAborted();
    const history = await ctx.api.readHistory({ limit: 100, ...(cursor ? { cursor } : {}) });
    const found = (history.items || []).find(matches);
    if (found) return found;
    const next = history.nextCursor;
    if (!next) throw new Error("当前聊天中找不到指定的视频消息，请提供消息编号、视频链接或附件");
    if (seen.has(next)) throw new Error("聊天记录分页没有前进");
    seen.add(next); cursor = next;
  }
  throw new Error("在最近 5000 条聊天记录中找不到指定的视频消息，请提供消息编号、视频链接或附件");
}

const LEGACY_INLINE_BYTES = 6 * 1024 * 1024;
const LEGACY_APPEND_BYTES = 36000;

async function importAttachment(ctx, input, selected, index, namespace, limits, paged) {
  const read = options => ctx.api.readMessageAttachment({ messageId: selected.id, index, ...options }).catch(error => {
    ctx.signal?.throwIfAborted();
    if (error?.code === "ATTACHMENT_FILE_MISSING" || error?.message === "附件文件不可用")
      return { available: false, reason: "not_retained" };
    throw error;
  });
  const attachment = await read(paged ? { offset: 0, maxBytes: 1 } : { maxBytes: limits.attachmentInlineBytes || LEGACY_INLINE_BYTES });
  if (attachment.available === false) return attachment;
  const original = selected.media.filter(m => ["image", "file", "audio", "video"].includes(m.type))[index];
  if (!video(original) || !["file", "video", "audio"].includes(attachment.type) || !Number.isSafeInteger(attachment.size) || attachment.size <= 0
    || typeof attachment.data !== "string" || (paged ? !attachment.revision : attachment.data.length !== 4 * Math.ceil(attachment.size / 3)))
    throw new Error("读取到的附件不是可用视频");
  let name = String(original.name || original.fileName || "video.mp4").split(/[\\/]/).at(-1);
  if (!MEDIA.test(name)) name = "video.mp4";
  const begin = await call(ctx, "watch_ingest", { action: "begin", namespace, name, size: attachment.size,
    source_id: `${selected.id}:${index}${paged ? ":" + attachment.revision : ""}`, ...(input.request_id ? { request_id: input.request_id } : {}) });
  if (begin.result) return begin.result.source;
  const advertised = begin.chunk_bytes ?? LEGACY_APPEND_BYTES;
  if (!Number.isSafeInteger(advertised) || advertised < 3) throw new Error("视频导入分块大小无效");
  const maximum = Math.min(advertised, limits.attachmentPageBytes || LEGACY_APPEND_BYTES,
    limits.toolArgumentBytes ? Math.floor((limits.toolArgumentBytes - 1024) / 4) * 3 : LEGACY_APPEND_BYTES);
  const chunk = Math.floor(maximum / 3) * 3;
  let offset = begin.offset;
  if (chunk < 3 || !Number.isSafeInteger(offset) || offset < 0 || offset > attachment.size || !paged && offset < attachment.size && offset % 3)
    throw new Error("附件导入进度无效");
  while (offset < attachment.size) {
    ctx.signal?.throwIfAborted();
    const end = Math.min(attachment.size, offset + chunk);
    let block;
    if (paged) {
      const page = await read({ offset, maxBytes: end - offset, revision: attachment.revision });
      if (page.available === false) {
        await call(ctx, "watch_ingest", { action: "discard", namespace, upload_id: begin.upload_id });
        return page;
      }
      if (page.revision !== attachment.revision || page.size !== attachment.size || page.offset !== offset || page.nextOffset !== (end < attachment.size ? end : null))
        throw new Error("视频附件读取期间已变化");
      block = page.data;
    } else block = attachment.data.slice(offset / 3 * 4, Math.ceil(end / 3) * 4);
    if (typeof block !== "string" || block.length !== 4 * Math.ceil((end - offset) / 3)) throw new Error("视频附件分块长度无效");
    const result = await call(ctx, "watch_ingest", { action: "append", namespace, upload_id: begin.upload_id, offset, base64: block });
    if (result.offset !== end) throw new Error("附件导入进度不一致");
    offset = end;
  }
  return (await call(ctx, "watch_ingest", { action: "finish", namespace, upload_id: begin.upload_id })).source;
}

async function upload(ctx, namespace, kind, sourceId, media, requestId) {
  if (!Number.isInteger(media.size) || media.size <= 0 || typeof media.data !== "string") throw new Error("页面媒体结果无效");
  const begin = await call(ctx, "watch_ingest", { action: "begin", namespace, kind, name: kind === "image" ? "frame.jpg" : "audio.webm",
    source_id: sourceId.slice(0, 300), size: media.size, ...(requestId ? { request_id: requestId } : {}) });
  if (begin.result) return begin.result.asset_id;
  let offset = begin.offset;
  if (!Number.isInteger(offset) || offset < 0 || offset > media.size || offset < media.size && offset % 3) throw new Error("页面媒体导入进度无效");
  while (offset < media.size) {
    const result = await call(ctx, "watch_ingest", { action: "append", namespace, upload_id: begin.upload_id, offset,
      base64: media.data.slice(offset / 3 * 4, offset / 3 * 4 + 48000) });
    if (!Number.isInteger(result.offset) || result.offset <= offset || result.offset > media.size) throw new Error("页面媒体导入未前进");
    offset = result.offset;
  }
  return (await call(ctx, "watch_ingest", { action: "finish", namespace, upload_id: begin.upload_id })).asset_id;
}

async function browserStart(ctx, request, options, namespace) {
  if (!ctx.api.browserMedia) throw new Error("在线读取需要 OpenBot 0.1.78 或更新版本");
  // Validate plugin-owned parameters before opening a page; duration is refined below.
  await call(ctx, "watch_browser", { action: "plan", namespace, request, duration: 7200 });
  const opened = options.tab_id ? { tabId: options.tab_id } : await ctx.api.browserMedia({ action: "open", url: request.source });
  let listed, candidates;
  for (let attempt = 0; attempt < 10; attempt++) {
    try { listed = await ctx.api.browserMedia({ action: "inspect", tabId: opened.tabId }); }
    catch (error) {
      ctx.signal?.throwIfAborted();
      if (options.media_id || attempt >= 9 || error.code !== "BROWSER_MEDIA_STALE") throw error;
      if (ctx.api.sleep) await ctx.api.sleep(500); continue;
    }
    candidates = (listed.media || []).filter(m => ["video", "audio"].includes(m.kind) && m.duration > 0 && m.readyState >= 2);
    if (candidates.length) break;
    if (attempt < 9 && ctx.api.sleep) await ctx.api.sleep(500);
  }
  if (!candidates.length) throw new Error("页面尚未出现可读取的视频，请先在内置浏览器打开播放器或完成登录");
  if (!remote(listed.url)) throw new Error("播放器没有有效的页面来源");
  if (options.tab_id) {
    const expected = await call(ctx, "watch_browser", { action: "plan", namespace, request, duration: 7200 });
    const actual = await call(ctx, "watch_browser", { action: "plan", namespace, request: { ...request, source: listed.url }, duration: 7200 });
    if (expected.request.source !== actual.request.source) throw new Error("页面已变化，地址与本次视频来源不一致");
  }
  request.source = listed.url;
  // The host may refresh media IDs when inspecting; an explicitly selected stale ID is not silently replaced.
  const visible = candidates.filter(m => m.visible).sort((a, b) => b.width * b.height - a.width * a.height);
  const pool = visible.length ? visible : candidates, playing = pool.filter(m => m.paused === false);
  let selected = options.media_id ? candidates.find(m => m.id === options.media_id)
    : playing.length === 1 ? playing[0] : pool.length === 1 ? pool[0]
    : pool[0].width * pool[0].height > 0 && pool[0].width * pool[0].height >= 2 * pool[1].width * pool[1].height ? pool[0] : null;
  if (!selected && !options.media_id) {
    const error = new Error(`页面有多个播放器，请按问题选择后带上 tab_id 和 media_id：${JSON.stringify({ tab_id: opened.tabId, media: pool.slice(0, 6).map(m => ({ media_id: m.id, duration: m.duration, width: m.width, height: m.height })) })}`);
    error.code = "WATCH_MEDIA_SELECTION"; throw error;
  }
  if (!selected) throw new Error("指定播放器已变化，请重新读取页面并选择播放器");
  const target = { tabId: opened.tabId, mediaId: selected.id };
  const planned = await call(ctx, "watch_browser", { action: "plan", namespace, request, duration: selected.duration });
  const captions = await ctx.api.browserMedia({ action: "captions", ...target, start: planned.start, end: planned.end });
  // A quiet focus interval is not a missing caption track. Older hosts return
  // only range-filtered cues, so inspect bounded ranges if they advertise tracks.
  let trackAvailable = Boolean(captions.track_available || captions.segments?.length);
  if (!trackAvailable && selected.tracks?.some(t => ["captions", "subtitles"].includes(t.kind))) {
    for (let start = 0; start < selected.duration && !trackAvailable; start += 600) {
      ctx.signal?.throwIfAborted();
      const track = await ctx.api.browserMedia({ action: "captions", ...target, start, end: Math.min(start + 600, selected.duration) });
      trackAvailable = Boolean(track.track_available || track.segments?.length);
    }
  }
  captions.track_available = trackAvailable;
  const frames = [], audio = [], warnings = [];
  const visual = selected.kind === "video" && (request.detail !== "transcript" || request.timestamps?.length);
  for (const seconds of visual ? planned.points : []) {
    ctx.signal?.throwIfAborted();
    let frame;
    try { frame = await ctx.api.browserMedia({ action: "frame", ...target, seconds }); }
    catch (error) { ctx.signal?.throwIfAborted(); if (permissionFailure(error) || error.code === "BROWSER_MEDIA_STALE") throw error;
      warnings.push(`${seconds} 秒画面读取失败：${String(error.message || "").slice(0, 150)}`); continue; }
    if (!Number.isFinite(frame.timestamp) || frame.timestamp < planned.start - 0.1 || frame.timestamp >= planned.end) {
      warnings.push(`没有取得 ${seconds} 秒附近、位于本次范围内的画面`); continue;
    }
    frames.push({ asset_id: await upload(ctx, namespace, "image", `${opened.tabId}:frame:${seconds}`, frame, request.request_id),
      requested: seconds, timestamp: frame.timestamp, view: frame.view });
  }
  if (visual && !frames.length) warnings.push("播放器未返回所选区间内的画面");
  if (!trackAvailable && options.audio !== "off") {
    const info = await call(ctx, "watch_info", {});
    const available = info.asr?.ready === true || info.asr?.can_prepare === true;
    if (!available && options.audio === "required") warnings.push("本地转写尚未启用或依赖不完整，无法满足所请求的语音读取");
    if (available) {
      for (let start = planned.start; start < planned.end - 0.2;) {
        ctx.signal?.throwIfAborted();
        let clip;
        try { clip = await ctx.api.browserMedia({ action: "audio", ...target, start, seconds: Math.min(20, planned.end - start) }); }
        catch (error) { ctx.signal?.throwIfAborted(); if (options.audio === "required" || permissionFailure(error)) throw error;
          warnings.push(`部分页面音频不可用：${String(error.message || "").slice(0, 150)}`); break; }
        if (!(clip.end > clip.start) || clip.start < start - 0.3 || clip.start > start + 0.5) throw new Error("页面音频时间不一致");
        audio.push({ asset_id: await upload(ctx, namespace, "audio", `${opened.tabId}:audio:${start}`, clip, request.request_id),
          start: clip.start, end: clip.end, leadSeconds: clip.leadSeconds });
        start = clip.end;
      }
    } else warnings.push("没有可用字幕，且本地转写未启用或依赖不完整");
  }
  return call(ctx, "watch_browser", { action: "finish", namespace, request,
    info: { duration: selected.duration, kind: selected.kind, title: listed.title, tab_id: opened.tabId, media_id: selected.id, frames, audio, captions, warnings } });
}

async function startMedia(ctx) {
  const input = ctx.input || {};
  if (Object.keys(input).some(key => !START_FIELDS.has(key)) || Boolean(input.source) === Boolean(input.message_id))
    throw new Error("请提供视频来源或消息编号，二者选择一个");
  if (!input.message_id && input.attachment_index !== undefined) throw new Error("附件序号需要与消息编号一起使用");
  const namespace = ctx.plugin?.scopeNamespace;
  if (typeof namespace !== "string" || !/^[a-f0-9]{64}$/.test(namespace)) throw new Error("当前宿主没有提供视频读取范围，请更新宿主");
  const { message_id, attachment_index, mode = "auto", tab_id, media_id, audio = "auto", ...request } = input;
  if (!["auto", "browser", "download"].includes(mode) || !["auto", "off", "required"].includes(audio)) throw new Error("视频读取方式无效");
  if (input.audio !== undefined) request.audio = audio;
  let options = { mode, tab_id, media_id, audio };
  if (/^watch:[a-f0-9]{32}$/.test(request.source || "")) {
    const prior = await call(ctx, "watch_browser", { action: "source", namespace, job_id: request.source.slice(6) });
    if (prior.browser) {
      request.source = prior.source;
      request.start_seconds ??= prior.start_seconds; request.end_seconds ??= prior.end_seconds;
      options = { ...options, mode: "browser", tab_id: prior.tab_id, media_id: prior.media_id };
    }
  }
  if (message_id) {
    if (typeof message_id !== "string" || !message_id.trim() || message_id.length > 200) throw new Error("视频消息编号无效");
    const selected = await message(ctx, message_id);
    const media = (selected.media || []).filter(m => ["image", "file", "audio", "video"].includes(m.type));
    const index = attachment_index ?? media.findIndex(video);
    if (!Number.isInteger(index) || index < 0 || index >= media.length || !video(media[index])) throw new Error("这条消息没有指定的视频附件");
    const item = media[index];
    const url = [item.url, item.originalUrl].find(remote);
    const limits = (await ctx.api.getCapabilities?.())?.limits || {};
    const local = String(item.assetRef || item.url || "").startsWith("openbot-asset://");
    const paged = local && limits.attachmentPageBytes > 0 && (!item.size || item.size <= limits.attachmentFileBytes);
    if (paged || (item.assetRef || !url) && (!item.size || item.size <= (limits.attachmentInlineBytes || LEGACY_INLINE_BYTES))) {
      const source = await importAttachment(ctx, input, selected, index, namespace, limits, paged);
      if (source?.available === false) return { skipped: true, reason: source.reason };
      request.source = source;
    } else if (url) {
      request.source = url; request.source_type = "direct";
    } else {
      throw new Error("宿主暂未开放这个大小的本地附件读取，请提供视频直链或配置本地视频目录");
    }
  } else if (typeof request.source === "string" && !remote(request.source) && !/^(import|watch):/.test(request.source)) {
    const roots = ctx.config?.localVideoRoots || [];
    const result = await call(ctx, "watch_ingest", { action: "local", namespace, source: request.source, roots,
      ...(input.request_id ? { request_id: input.request_id } : {}) });
    request.source = result.source;
  }
  const page = remote(request.source) && request.source_type !== "direct" && !MEDIA.test(request.source.split(/[?#]/)[0]);
  if (options.mode === "browser" || options.mode === "auto" && page && ctx.api.browserMedia) {
    try { return await browserStart(ctx, request, options, namespace); }
    catch (error) {
      ctx.signal?.throwIfAborted();
      // Permission denial, changed pages, and explicit browser requests never fall through.
      const denied = permissionFailure(error);
      if (options.mode === "browser" || denied || ["BROWSER_MEDIA_STALE", "WATCH_MEDIA_SELECTION"].includes(error.code) || /页面已变化|播放器已变化/.test(error.message || "")) throw error;
      const result = await call(ctx, "watch_start", request);
      return { ...result, notice: "内置浏览器未取得完整资料，已转为下载读取", browser_reason: String(error.message || "").slice(0, 250) };
    }
  }
  return call(ctx, "watch_start", request);
};

async function zoomMedia(ctx) {
  const input = ctx.input || {}, namespace = ctx.plugin?.scopeNamespace;
  if (Object.keys(input).some(k => !["job_id", "cell_id", "frame_count", "crop", "request_id"].includes(k))) throw new Error("补看参数无效");
  const prior = await call(ctx, "watch_browser", { action: "source", namespace, job_id: input.job_id, cell_id: input.cell_id });
  if (!prior.browser) return call(ctx, "watch_zoom", input);
  return startMedia({ ...ctx, input: { source: prior.source, mode: "browser", tab_id: prior.tab_id, media_id: prior.media_id,
    start_seconds: prior.start_seconds, end_seconds: prior.end_seconds, frame_count: input.frame_count || 6,
    ...(input.crop ? { crop: input.crop } : {}), ...(input.request_id ? { request_id: input.request_id } : {}) } });
};

// The MCP service has its own queue. Only the inner terminal state completes
// the host job. The independent MCP API still returns its original job ID.
async function readMedia(ctx, start) {
  const first = await start(ctx);
  if (!(await ctx.api.getCapabilities?.())?.features?.taskResultRouting) return first;
  if (first?.skipped) throw Object.assign(new Error("未能读取视频附件"), { code: "PLUGIN_PUBLIC_ERROR" });
  const job_id = first?.job_id;
  if (!job_id) throw new Error("视频服务未返回任务编号");
  let state = first;
  const deadline = Math.min(ctx.deadlineAt || Infinity, Date.now() + 15 * 60000);
  while (["queued", "running", "cancelling"].includes(state.status)) {
    ctx.signal?.throwIfAborted();
    const wait = Math.min(15000, Math.max(1000, (Number(state.retry_after_seconds) || 5) * 1000));
    if (Date.now() + wait + 2000 >= deadline) {
      throw Object.assign(new Error("视频读取仍未完成，请用 watch_status 核对原任务 " + job_id), { code: "PLUGIN_PUBLIC_ERROR" });
    }
    await ctx.api.sleep(wait);
    state = await module.exports.watch_status({ ...ctx, input: { job_id } });
    if (state.job_id !== job_id) throw new Error("视频任务编号已变化");
  }
  if (state.status !== "ready") throw Object.assign(new Error(state.status === "cancelled" ? "视频读取已取消"
    : state.status === "interrupted" ? "视频读取已中断" : "视频读取状态无效"), { code: "PLUGIN_PUBLIC_ERROR" });
  return { job_id, status: state.status, ...(first.notice && { notice: first.notice }),
    publicResult: { job_id, status: "ready", next: "按原要求用该编号读取分镜、画面或字幕后再回答。" } };
}
module.exports.watch_start = ctx => readMedia(ctx, startMedia);
module.exports.watch_zoom = ctx => readMedia(ctx, zoomMedia);

module.exports.watch_status = async ctx => {
  const result = await call(ctx, "watch_status", { job_id: ctx.input?.job_id });
  if (result.status === "ready" && ctx.api.jobs && ctx.api.vectorIndex && (await ctx.api.getCapabilities?.())?.features?.hybridRetrieval) try {
    const model = await ctx.api.embeddings({ action: "status" });
    if (model.ready) await ctx.api.jobs({ action: "start", actionId: "index_media", requestKey: `index:${ctx.input.job_id}:${model.version}`,
      input: { job_id: ctx.input.job_id } });
  } catch { /* Reading the video remains available while index preparation is retried. */ }
  return result;
};

module.exports.index_media = async ctx => {
  const jobId = String(ctx.input?.job_id || "");
  if (!/^[a-f0-9]{32}$/.test(jobId)) throw Error("视频记录编号无效");
  const model = await ctx.api.embeddings({ action: "status" });
  if (!model.ready) return { pendingModel: true };
  const key = `media-index:${jobId}:${model.version}`, saved = await ctx.api.getState(key, "chat") || {};
  if (saved.done) return saved;
  let offset = saved.offset || 0;
  for (;;) {
    ctx.signal?.throwIfAborted();
    if ((await ctx.api.embeddings({ action: "status", modelId: model.id })).version !== model.version) throw Error("检索模型已变化，请重新建立字幕索引");
    const page = await call(ctx, "watch_transcript", { job_id: jobId, offset, limit: 32 });
    const records = (page.segments || []).map((segment, i) => ({ id: `${jobId}:${offset + i}`, revision: 1, text: String(segment.text || "").slice(0, 6000),
      metadata: { job_id: jobId, segment: offset + i, start: Number(segment.start || 0), end: Number(segment.end || 0), original: String(segment.text || "").slice(0, 6000) } }));
    if (records.length) await ctx.api.vectorIndex({ action: "sync", collection: "transcripts", modelId: model.id, records, complete: false });
    const next = page.next_offset;
    if (next != null && next <= offset) throw Error("字幕索引断点未推进");
    const progress = { offset: next ?? offset + records.length, done: next == null };
    await ctx.api.setState(key, progress, "chat");
    if (progress.done) return progress;
    offset = next;
  }
};

module.exports.watch_search = async ctx => {
  if (!(await ctx.api.getCapabilities?.())?.features?.hybridRetrieval) throw Error("请更新 OpenBot 以使用语义检索");
  const query = String(ctx.input?.query || "").trim(); if (!query || query.length > 4000) throw Error("请输入要查找的内容");
  const jobId = ctx.input?.job_id;
  if (jobId && !/^[a-f0-9]{32}$/.test(jobId)) throw Error("视频记录编号无效");
  const found = await ctx.api.vectorIndex({ action: "rank", collection: "transcripts", query, limit: 12, threshold: 0.7,
    ...(jobId ? { filter: { job_id: jobId } } : {}), timeoutMs: 15000 });
  const matches = [], pages = new Map(), failures = new Set(), checked = new Set();
  const candidates = (found.matches || []).map(hit => hit.metadata).filter(meta =>
    /^[a-f0-9]{32}$/.test(meta?.job_id) && (!jobId || meta.job_id === jobId) && Number.isInteger(meta.segment) && meta.segment >= 0);
  let unavailable = 0;
  for (const meta of candidates) {
    ctx.signal?.throwIfAborted();
    const key = meta.job_id + ":" + meta.segment;
    if (failures.has(key) || checked.has(key)) continue;
    checked.add(key);
    const batch = candidates.filter(row => row.job_id === meta.job_id && row.segment >= meta.segment && row.segment < meta.segment + 32);
    try {
      if (!pages.has(key)) {
        const end = Math.max(...batch.map(row => row.segment));
        const page = await call(ctx, "watch_transcript", { job_id: meta.job_id, offset: meta.segment, limit: end - meta.segment + 1 });
        if (!Array.isArray(page.segments) || (page.job_id && page.job_id !== meta.job_id)
          || (page.offset != null && page.offset !== meta.segment)) throw Error("字幕回执与请求不符");
        // Large subtitles can end a page early. Only cache the returned range.
        for (const [i, segment] of page.segments.entries()) pages.set(meta.job_id + ":" + (meta.segment + i), segment);
      }
      const segment = pages.get(key);
      if (segment && String(segment.text || "").slice(0, 6000) === meta.original)
        matches.push({ job_id: meta.job_id, start: segment.start, end: segment.end, text: segment.text });
      else unavailable++;
    } catch (error) {
      ctx.signal?.throwIfAborted();
      if (error.name === "AbortError" || permissionFailure(error)) throw error;
      for (const row of batch) {
        const entry = row.job_id + ":" + row.segment;
        if (!pages.has(entry)) failures.add(entry);
      }
    }
    if (matches.length >= 6) break;
  }
  return { matches, retrieval: found.mode,
    ...(failures.size ? { failed: failures.size, warning: `${failures.size} 条候选字幕读取失败。` } : {}),
    ...(unavailable ? { unverified: unavailable } : {}),
    instruction: "结果来自已核对的字幕或转写。需要确认画面时按时间补看。未核实的片段不能排除相关内容。" };
};

// BEGIN SHARED TOOL ERRORS
// Only bundled workers may supply a human-readable explanation. External
// services have no control over the message or the plugin's error code.
function serviceFailure(response, code, title, workerText = "") {
  const error = response?.structuredContent?.error;
  const details = {}, reasons = [];
  const status = error?.status, upstream = error?.code, param = error?.param;
  const http = Number.isInteger(status) && status >= 400 && status <= 599;
  const sensitive = value => /\bgh[pousr]_[a-z0-9_]{12,}/i.test(value);
  if (http) reasons.push("HTTP " + status);
  if (Number.isSafeInteger(upstream) || typeof upstream === "string" && /^[a-z][a-z0-9_]{0,99}$/i.test(upstream) && !sensitive(upstream)) {
    details.upstreamCode = upstream;
    reasons.push("错误码 " + upstream);
  }
  if (typeof param === "string" && param.length <= 160 && /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*|\[\d{0,6}\])*$/i.test(param) && !sensitive(param)) {
    details.upstreamParam = param;
    reasons.push("参数 " + param);
  }
  const explanation = typeof workerText === "string" && workerText.trim().slice(0, 600);
  const message = explanation || title + (reasons.length ? "（" + reasons.join("，") + "）。" : "。");
  return Object.assign(new Error(message), { code, ...(http ? { status } : {}), ...(reasons.length ? { details } : {}) });
}
// END SHARED TOOL ERRORS
