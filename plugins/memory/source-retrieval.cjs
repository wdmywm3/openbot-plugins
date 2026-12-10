"use strict";
const { get, put, hash } = require("./unified-state.cjs");
const { attachmentFailureCode, sourceImage, imageFailureStore, findSkippedImages, writeImageBatch } = require("./image-indexing.cjs");
const COLLECTION = "chat-sources-v1";
const cursorKey = scope => `plus:source-index:${scope.chatId}`;
const readable = item => item && !item.deleted && !item.routeBlocked && !item.memoryExcluded && item.direction === "in"
  && !["notice", "request", "meta_event"].includes(item.event?.type);
function receipts(storage) {
  storage.db.exec("CREATE TABLE IF NOT EXISTS source_embedding_receipts(chat_id TEXT,id TEXT,version TEXT,model TEXT,ids_json TEXT,retry_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(chat_id,id))");
  storage.db.exec("CREATE TABLE IF NOT EXISTS source_embedding_assets(chat_id TEXT,source_id TEXT,asset_ref TEXT,PRIMARY KEY(chat_id,source_id,asset_ref))");
}
async function index(ctx, storage, scope, { limit = 16 } = {}) {
  if (!ctx.api.sources || !ctx.api.embeddings || !ctx.api.vectorIndex) return { pending: false };
  receipts(storage);
  const model = await ctx.api.embeddings({ action: "status", ...(ctx.config.retrievalModelId ? { modelId: ctx.config.retrievalModelId } : {}) });
  if (!model.ready) return { pending: true };
  const saved = get(storage, cursorKey(scope), {}), after = saved.model === model.version ? saved.after || 0 : 0;
  const page = await ctx.api.sources({ action: "changes", chatId: scope.chatId, after, limit });
  if (!Array.isArray(page.items)) throw Error("资料变更列表无效");
  const retry = storage.db.prepare("SELECT id FROM source_embedding_receipts WHERE chat_id=? AND retry_at>0 AND retry_at<=? ORDER BY retry_at LIMIT 4").all(scope.chatId, Date.now());
  const sweepKey = `plus:source-sweep:${scope.chatId}`, sweepAfter = get(storage, sweepKey, "");
  const sweep = storage.db.prepare("SELECT id FROM source_embedding_receipts WHERE chat_id=? AND id>? ORDER BY id LIMIT 4").all(scope.chatId, sweepAfter);
  const ids = [...new Set([...page.items.map(item => item.id), ...retry.map(item => item.id), ...sweep.map(item => item.id)])];
  const failures = imageFailureStore(storage, scope, ctx.config.skipOversizedSourceImages === true);
  const synchronized = [], completed = [], images = new Map(), skipped = new Set();
  for (const id of ids) {
    ctx.signal.throwIfAborted();
    const item = (await ctx.api.sources({ action: "read", chatId: scope.chatId, id, limit: 32000 })).item;
    const old = storage.db.prepare("SELECT * FROM source_embedding_receipts WHERE chat_id=? AND id=?").get(scope.chatId, id);
    if (readable(item) && old?.version === item.version && old.model === model.version && (!old.retry_at || old.retry_at > Date.now())) continue;
    const records = [], revision = parseInt(hash(item?.version || `removed:${id}`).slice(0, 12), 16);
    const available = readable(item);
    let retryAt = 0;
    if (available) {
      const metadata = { sourceId: id, sourceVersion: item.version, senderId: String(item.sender?.id || ""), at: item.createdAt || 0 };
      if (item.content?.trim()) records.push({ id: `${id}:text`, revision, text: item.content, metadata });
      for (const image of ctx.config?.indexChatImages === true && model.modalities?.includes("image") ? (item.attachments || []).filter(value => value.type === "image") : []) {
        const photo = sourceImage(item, image), imageId = `${id}:image:${image.index}`;
        if (failures.known(photo, model.version)) continue;
        try {
          const asset = await ctx.api.assets({ action: "fromMessage", chatId: scope.chatId, messageId: id, sourceVersion: item.version, index: image.index, kind: "image" });
          if (asset.available === false && asset.reason === "not_retained") {
            failures.record(photo, model.version, "ATTACHMENT_FILE_MISSING");
            continue;
          }
          records.push({ id: imageId, revision, text: model.modalities.includes("joint") ? String(item.content || "").slice(0, 768) : "",
            assetRef: asset.ref, metadata: { ...metadata, imageIndex: image.index } });
          images.set(imageId, { photo, assetRef: asset.ref });
        } catch (error) {
          ctx.signal.throwIfAborted();
          const code = attachmentFailureCode(error);
          if (code) failures.record(photo, model.version, code);
          else retryAt = Date.now() + 300000;
        }
      }
    }
    const live = new Set(records.map(record => record.id));
    for (const stale of JSON.parse(old?.ids_json || "[]")) if (!live.has(stale)) records.push({ id: stale, revision, text: "", metadata: { unavailable: true } });
    synchronized.push(...records);
    completed.push({ id, version: item?.version || "", available, live, retryAt, assetRefs: [...images].filter(([key]) => live.has(key)).map(([, val]) => val.assetRef) });
  }
  const sync = records => ctx.api.vectorIndex({ action: "sync", collection: COLLECTION, chatId: scope.chatId, modelId: model.id, records, complete: false });
  const tombstones = [];
  await writeImageBatch(synchronized, {
    write: sync, signal: ctx.signal, isImage: record => images.has(record.id),
    onIndexed(records) {
      for (const record of records) if (images.has(record.id)) failures.indexed(images.get(record.id).photo);
    },
    onFailure(record, code) {
      failures.record(images.get(record.id).photo, model.version, code);
      skipped.add(record.id);
      tombstones.push({ id: record.id, revision: record.revision, text: "", metadata: { unavailable: true } });
    },
  });
  if (tombstones.length) await sync(tombstones);
  ctx.signal.throwIfAborted();
  const saveReceipt = storage.db.prepare("INSERT OR REPLACE INTO source_embedding_receipts VALUES(?,?,?,?,?,?)");
  const deleteAssets = storage.db.prepare("DELETE FROM source_embedding_assets WHERE chat_id=? AND source_id=?");
  const saveAsset = storage.db.prepare("INSERT OR IGNORE INTO source_embedding_assets VALUES(?,?,?)");
  storage.db.exec("BEGIN IMMEDIATE");
  try {
    for (const { id, version, available, live, retryAt, assetRefs } of completed) {
      saveReceipt.run(scope.chatId, id, version, model.version, JSON.stringify([...live].filter(item => !skipped.has(item))), retryAt);
      deleteAssets.run(scope.chatId, id);
      for (const ref of assetRefs) saveAsset.run(scope.chatId, id, ref);
      failures.prune(id, available ? version : "");
    }
    put(storage, cursorKey(scope), { after: page.items.at(-1)?.seq || Math.max(after, page.upper || 0), model: model.version });
    put(storage, sweepKey, sweep.length === 4 ? sweep.at(-1).id : "");
    storage.db.exec("COMMIT");
  } catch (error) {
    storage.db.exec("ROLLBACK");
    throw error;
  }
  return { pending: page.nextCursor != null, indexed: ids.length };
}
async function search(ctx, scope, query, options = {}) {
  if (!ctx.api.vectorIndex || !ctx.api.embeddings || !ctx.api.sources) return { records: [] };
  try {
    const model = await ctx.api.embeddings({ action: "status", ...(ctx.config.retrievalModelId ? { modelId: ctx.config.retrievalModelId } : {}) });
    if (options.imageOnly && !model.modalities?.includes("image")) return { records: [] };
    const hits = await ctx.api.vectorIndex({ action: "rank", chatId: scope.chatId, collection: COLLECTION, modelId: model.id,
      query: { text: options.imageOnly ? "" : query, ...(options.queryImage && model.modalities?.includes("image") ? { messageImage: options.queryImage } : {}) },
      ...(options.before ? { filter: { at: { lte: options.before - 1 } } } : {}), limit: 24, threshold: Math.max(0.65, ctx.config.semanticThreshold ?? 0.7), timeoutMs: options.timeoutMs ?? 15000 });
    const records = [], seen = new Set();
    for (const hit of hits.matches) {
      const ref = hit.metadata;
      if (!ref?.sourceId || seen.has(ref.sourceId) || options.excludeIds?.includes(ref.sourceId)) continue;
      const item = (await ctx.api.sources({ action: "read", chatId: scope.chatId, id: ref.sourceId, version: ref.sourceVersion,
        offset: ref.imageIndex === undefined ? hit.offset : 0, limit: 768 })).item;
      if (!readable(item) || item.version !== ref.sourceVersion) continue;
      seen.add(item.id);
      records.push({ key: `source:${item.id}:${ref.imageIndex === undefined ? hit.offset : 0}`, source: { id: item.id, version: item.version,
        offset: ref.imageIndex === undefined ? hit.offset : 0, limit: 768 }, ...(ref.imageIndex !== undefined ? { sourceImageIndex: ref.imageIndex } : {}) });
      if (records.length >= (options.limit || 2)) break;
    }
    return { records, mode: hits.mode };
  } catch (error) { ctx.signal.throwIfAborted(); return { records: [], fallbackReason: String(error.message || error) }; }
}
async function searchSkipped(ctx, storage, scope, input) {
  const skippedImages = [];
  for (const row of findSkippedImages(storage, scope, input, ctx.config.skipOversizedSourceImages === true)) {
    ctx.signal.throwIfAborted();
    const { item } = await ctx.api.sources({ action: "read", chatId: scope.chatId, id: row.source_id, version: row.source_version, limit: 768 });
    if (!readable(item) || item.version !== row.source_version) continue;
    const image = item.attachments?.find(attachment => attachment.type === "image" && attachment.index === row.image_index);
    if (!image) continue;
    skippedImages.push({ messageId: item.id, version: item.version, imageIndex: image.index, name: image.name || "",
      content: item.content, createdAt: item.createdAt, reason: "超过图片索引的像素上限" });
  }
  return { searchIn: "skipped_images", skippedImages, count: skippedImages.length };
}
async function clear(ctx, storage, scope = {}) {
  receipts(storage);
  const keepRefs = new Set();
  if (storage.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='embedding_media'").get()) {
    for (const row of storage.db.prepare("SELECT assets_json FROM embedding_media").all()) {
      try {
        for (const item of JSON.parse(row.assets_json || "[]")) if (item?.assetRef) keepRefs.add(item.assetRef);
      } catch { /* Ignore malformed media receipts. */ }
    }
  }
  const chatIds = scope.chatId ? [scope.chatId] : [...new Set([
    ...storage.db.prepare("SELECT DISTINCT chat_id FROM source_embedding_receipts").all().map(r => r.chat_id),
    ...storage.db.prepare("SELECT DISTINCT chat_id FROM source_embedding_assets").all().map(r => r.chat_id),
    ...((await ctx.api.sources?.({ action: "scopes" }).catch(() => ({ scopes: [] })))?.scopes || []).map(s => s.chatId),
  ].filter(Boolean))];
  let clearedChats = 0, releasedAssets = 0;
  for (const chatId of chatIds) {
    ctx.signal?.throwIfAborted();
    if (ctx.api.vectorIndex) {
      await ctx.api.vectorIndex({ action: "clear", chatId, collection: COLLECTION }).catch(() => {});
    }
    clearedChats++;
  }
  if (ctx.api.assets) {
    const trackedRefs = (scope.chatId
      ? storage.db.prepare("SELECT DISTINCT asset_ref FROM source_embedding_assets WHERE chat_id=?").all(scope.chatId)
      : storage.db.prepare("SELECT DISTINCT asset_ref FROM source_embedding_assets").all()).map(r => r.asset_ref);
    const stale = new Set(trackedRefs.filter(ref => ref && !keepRefs.has(ref)));
    if (!scope.chatId || ctx.config?.indexChatImages !== true) {
      let cursor = "";
      for (;;) {
        ctx.signal?.throwIfAborted();
        let page;
        try { page = await ctx.api.assets({ action: "list", ...(scope.chatId ? { chatId: scope.chatId } : {}), ...(cursor ? { cursor } : {}), limit: 200 }); }
        catch { break; }
        for (const item of page?.items || []) {
          if (item?.ref && !item.shared && !item.chats?.length && !keepRefs.has(item.ref)) stale.add(item.ref);
        }
        if (!page?.nextCursor || page.nextCursor === cursor) break;
        cursor = page.nextCursor;
      }
    }
    const list = [...stale];
    for (let offset = 0; offset < list.length; offset += 200) {
      ctx.signal?.throwIfAborted();
      try {
        const res = await ctx.api.assets({ action: "release", ...(scope.chatId ? { chatId: scope.chatId } : {}), refs: list.slice(offset, offset + 200) });
        releasedAssets += Number(res?.removed || 0);
      } catch { break; }
    }
  }
  storage.db.exec("BEGIN IMMEDIATE");
  try {
    if (scope.chatId) {
      storage.db.prepare("DELETE FROM source_embedding_receipts WHERE chat_id=?").run(scope.chatId);
      storage.db.prepare("DELETE FROM source_embedding_assets WHERE chat_id=?").run(scope.chatId);
      storage.db.prepare("DELETE FROM plugin_meta WHERE key IN (?,?)").run(cursorKey(scope), `plus:source-sweep:${scope.chatId}`);
    } else {
      storage.db.exec("DELETE FROM source_embedding_receipts; DELETE FROM source_embedding_assets;");
      storage.db.prepare("DELETE FROM plugin_meta WHERE key LIKE 'plus:source-index:%' OR key LIKE 'plus:source-sweep:%'").run();
    }
    storage.db.exec("COMMIT");
  } catch (error) {
    storage.db.exec("ROLLBACK");
    throw error;
  }
  return { clearedChats, releasedAssets };
}
module.exports = { COLLECTION, cursorKey, index, search, searchSkipped, readable, clear };
