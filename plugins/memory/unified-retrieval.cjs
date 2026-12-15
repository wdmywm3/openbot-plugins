"use strict";
const { get, put, readMemory, catalog } = require("./unified-state.cjs");
const { createRetrieval } = require("./retrieval.cjs");
const { lexicalRanks, memoryApplicability } = require("./lib/features/channels/channel-memory-retrieval.cjs");
const { profileInfo } = require("./lib/features/channels/channel-member-memory-statement.cjs");
const searchable = item => item.category === "profile" ? [item.profileInfo?.subjectName, ...(item.subjectRefs || []), item.profileInfo?.facet, item.preview].filter(Boolean).join(" ") : item.preview;
const { searchTokens } = require("./lib/features/channels/channel-memory-policy.cjs");
function applicable(record, options) {
  if (record.category === "followup_handoff") return false;
  const subjects = (record.subjectRefs || []).filter(value => typeof value === "string");
  if (subjects.length && options.subjectIds?.length && !subjects.some(id => options.subjectIds.includes(id))) return false;
  const content = record.content || record.preview || "";
  return memoryApplicability({ ...record, content, fact: { contentHash: require("./lib/features/channels/channel-memory-write.cjs").digest(content), subjectId: subjects[0] || "", conditions: record.conditions || [] } }, options).allowed;
}
const hints = require("./unified-lookup-index.cjs");
const COLLECTION = "unified-memory";
async function remove(ctx, storage, scope, id) {
  const row = storage.db.prepare("SELECT chunk_ids FROM embedding_receipts WHERE chat_id=? AND collection=? AND id=?").get(scope.chatId, COLLECTION, id);
  if (!row) return;
  const ids = JSON.parse(row.chunk_ids);
  for (let offset = 0; offset < ids.length; offset += 256) await ctx.api.vectorIndex({ action: "delete", chatId: scope.chatId, collection: COLLECTION, ids: ids.slice(offset, offset + 256) });
  storage.db.prepare("DELETE FROM embedding_receipts WHERE chat_id=? AND collection=? AND id=?").run(scope.chatId, COLLECTION, id);
  if (storage.db.prepare("SELECT 1 FROM sqlite_master WHERE name='embedding_media'").get()) storage.db.prepare("DELETE FROM embedding_media WHERE chat_id=? AND collection=? AND id=?").run(scope.chatId, COLLECTION, id);
  if (storage.db.prepare("SELECT 1 FROM sqlite_master WHERE name='embedding_media_retry'").get()) storage.db.prepare("DELETE FROM embedding_media_retry WHERE chat_id=? AND collection=? AND id=?").run(scope.chatId, COLLECTION, id);
}
async function index(ctx, storage, scope) {
  const key = `plus:index:${scope.chatId}`;
  let configured, modelError;
  if (ctx.api.embeddings && ctx.api.vectorIndex) try {
    configured = await ctx.api.embeddings({ action: "status", ...(ctx.config.retrievalModelId ? { modelId: ctx.config.retrievalModelId } : {}) });
  } catch (error) { ctx.signal.throwIfAborted(); modelError = error; }
  const vectors = !!configured?.ready, model = vectors ? configured : { version: null };
  const mediaKey = `plus:media-index:${scope.chatId}`;
  if (model.modalities?.includes("image") && !get(storage, mediaKey) && (await ctx.api.getCapabilities?.())?.features?.sourceAttachments) {
    storage.db.prepare("UPDATE embedding_receipts SET complete=0,cursor=0 WHERE chat_id=? AND collection=?").run(scope.chatId, COLLECTION);
    put(storage, key, { after: 0, version: model.version }); put(storage, mediaKey, true);
  }
  const old = get(storage, key, { after: 0 });
  const start = old.lookupVersion === 1 && old.version === model.version ? old.after : 0;
  const changes = after => ctx.api.memory({ action: "changes", chatId: scope.chatId, after, limit: 20, includeAccessRevision: true });
  let page = await changes(start);
  if (start && (old.accessRevision || 0) !== (page.accessRevision || 0)) page = await changes(0);
  const checkpoint = { lookupVersion: 1, version: model.version, accessRevision: page.accessRevision || 0 };
  for (const change of page.items) {
    ctx.signal.throwIfAborted();
    let record;
    try { record = await readMemory(ctx, scope, change.id, { complete: vectors }); }
    catch (error) { if (error.code !== "MEMORY_NOT_FOUND") throw error; }
    hints.sync(storage, scope.chatId, change.id, record);
    if (vectors && record && record.category !== "followup_handoff") {
      const result = await createRetrieval(ctx, storage, scope).index(COLLECTION, [hints.embedding(record)], { completeSet: false });
      if (result.pending || result.pendingModel) return { pending: true, version: model.version };
    } else if (vectors) await remove(ctx, storage, scope, change.id);
    put(storage, key, { ...checkpoint, after: change.seq });
  }
  if (page.nextCursor === null) put(storage, key, { ...checkpoint, after: page.upper });
  // Source revocation and expiry need not emit a memory edit. Sweep a bounded part of the derived index too.
  const cursorKey = `plus:sweep:${scope.chatId}`, afterId = get(storage, cursorKey, "");
  const stale = storage.db.prepare("SELECT id FROM embedding_receipts WHERE chat_id=? AND collection=? AND id>? UNION SELECT id FROM memory_lookup WHERE chat_id=? AND id>? ORDER BY id LIMIT 20")
    .all(scope.chatId, COLLECTION, afterId, scope.chatId, afterId);
  for (const row of stale) {
    ctx.signal.throwIfAborted();
    let current; try { current = await readMemory(ctx, scope, row.id, { complete: false }); } catch (error) { if (error.code !== "MEMORY_NOT_FOUND") throw error; }
    const indexed = storage.db.prepare("SELECT revision FROM memory_lookup WHERE chat_id=? AND id=? LIMIT 1").get(scope.chatId, row.id);
    if (indexed?.revision !== current?.revision) hints.sync(storage, scope.chatId, row.id, current);
    if (!vectors) continue;
    if (!current) await remove(ctx, storage, scope, row.id);
    else if (storage.db.prepare("SELECT 1 FROM sqlite_master WHERE name='embedding_media_retry'").get()
      && storage.db.prepare("SELECT 1 FROM embedding_media_retry WHERE chat_id=? AND collection=? AND id=? AND retry_at<=?").get(scope.chatId, COLLECTION, row.id, Date.now())) {
      const full = await readMemory(ctx, scope, row.id);
      storage.db.prepare("UPDATE embedding_receipts SET complete=0,cursor=0 WHERE chat_id=? AND collection=? AND id=?").run(scope.chatId, COLLECTION, row.id);
      await createRetrieval(ctx, storage, scope).index(COLLECTION, [hints.embedding(full)], { completeSet: false });
    }
  }
  put(storage, cursorKey, stale.length === 20 ? stale.at(-1).id : "");
  if (stale.length < 20) put(storage, `plus:sweepAt:${scope.chatId}`, Date.now());
  if (modelError) throw modelError;
  if (configured && !vectors && page.items.length) {
    await ctx.api.embeddings({ action: "ensure", modelId: configured.id });
    return { mode: "text", pending: true };
  }
  return { pending: page.nextCursor != null, ...(vectors ? { version: model.version } : { mode: "text" }) };
}
async function search(ctx, storage, scope, query, limit = 8, options = {}) {
  if (!String(query || "").trim()) return { records: [], mode: "text" };
  const byId = new Map((await (options.catalog || catalog(ctx, scope))).filter(item => applicable(item, options)).map(item => [item.id, item]));
  // The catalog preview is not the full body. Ask the host for bounded full-text hits too.
  const target = !options.imageOnly && hints.focus(query);
  const terms = [...new Set([String(query).trim(), ...searchTokens(query)])].filter(term => term && term.length <= 500).slice(0, 8);
  for (const term of [...byId.values()].some(item => item.preview?.length >= 600) ? terms : []) {
    ctx.signal.throwIfAborted();
    const matches = await ctx.api.memory({ action: "search", chatId: scope.chatId, query: term, limit: 100 });
    for (const item of matches.items || []) {
      if (!applicable(item, options)) continue;
      const previous = byId.get(item.id);
      const score = value => lexicalRanks(query, [{ ...value, content: searchable(value) }], Date.now())[0].lexicalScore;
      const gain = target && previous ? hints.affinity(target, item) - hints.affinity(target, previous) : 0;
      if (!previous || previous.revision !== item.revision || gain > 0 || !gain && score(item) > score(previous)) byId.set(item.id, item);
    }
  }
  const entries = [...byId.values()];
  const ranked = options.imageOnly ? [] : lexicalRanks(query, entries.map(item => ({ ...item, content: searchable(item) })), Date.now()).filter(row => row.lexicalScore > 0);
  const scores = new Map(ranked.map((row, index) => [row.entry.id, 0.35 / (61 + index)]));
  const priority = await hints.priorities(ctx, storage, scope, target, byId, ranked, options);
  for (const id of priority.keys()) if (!scores.has(id)) scores.set(id, 0.35 / (61 + ranked.length));
  let mode = "text", fallbackReason = "";
  if (ctx.api.embeddings && ctx.api.vectorIndex) try {
    const model = await ctx.api.embeddings({ action: "status", ...(ctx.config.retrievalModelId ? { modelId: ctx.config.retrievalModelId } : {}) });
    if (!model.ready) throw Error("检索模型尚未就绪");
    if (options.imageOnly && !model.modalities?.includes("image")) throw Error("当前检索模型不支持图片查询");
    const owners = new Map(), candidates = [];
    for (const receipt of storage.db.prepare("SELECT * FROM embedding_receipts WHERE chat_id=? AND collection=? ORDER BY id").all(scope.chatId, COLLECTION)) {
      if (byId.get(receipt.id)?.revision !== receipt.revision || receipt.version !== model.version) continue;
      for (const id of JSON.parse(receipt.chunk_ids)) { candidates.push({ id, revision: receipt.revision }); owners.set(id, receipt.id); }
    }
    const semantic = new Map();
    for (let offset = 0; offset < candidates.length; offset += 20000) {
      const result = await ctx.api.vectorIndex({ action: "search", chatId: scope.chatId, collection: COLLECTION, modelId: model.id,
        candidates: candidates.slice(offset, offset + 20000), query: { text: options.imageOnly ? "" : query,
          ...(options.queryImage && model.modalities?.includes("image") ? { messageImage: options.queryImage } : {}) }, limit: 100, timeoutMs: options.timeoutMs ?? 15000 });
      for (const hit of result.matches) if (hit.score >= (ctx.config.semanticThreshold ?? 0.45)) semantic.set(owners.get(hit.id), Math.max(semantic.get(owners.get(hit.id)) || 0, hit.score));
    }
    [...semantic].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).forEach(([id], index) => scores.set(id, (scores.get(id) || 0) + 0.65 / (61 + index)));
    if (semantic.size) mode = "hybrid";
  } catch (error) { fallbackReason = String(error.message || error); }
  for (const [id, score] of scores) {
    const usage = get(storage, `plus:score:${id}:${byId.get(id)?.revision}`);
    const feedback = usage ? Math.max(0.5, Math.min(1.2, 1 + (usage.used - 2 * usage.misapplied) / Math.max(10, usage.selected))) : 1;
    // A direct long-term write breaks close matches, never creates a match.
    scores.set(id, score * feedback * (byId.get(id)?.direct ? 1.025 : 1));
  }
  if (target && mode === "text") for (const id of scores.keys()) {
    if (!priority.has(id) && byId.has(id)) priority.set(id, hints.affinity(target, byId.get(id)));
  }
  const selected = [...scores].sort((a, b) => (priority.get(b[0]) || 0) - (priority.get(a[0]) || 0)
    || b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit + 4), groups = [], seen = new Set();
  for (const [id] of selected) {
    if (groups.length >= limit) break;
    ctx.signal.throwIfAborted();
    if (!byId.has(id) || seen.has(id)) continue;
    let record;
    try { record = await readMemory(ctx, scope, id, { complete: false }); } catch (error) { if (error.code !== "MEMORY_NOT_FOUND") throw error; }
    if (!record || !applicable(record, options)) continue;
    const hit = byId.get(id);
    if (hit.revision !== record.revision) continue;
    if (hit.previewOffset > 0) {
      const offset = Math.floor((hit.previewOffset + 120) / 512) * 512;
      const page = (await ctx.api.memory({ action: "read", chatId: scope.chatId, id, revision: record.revision, offset, limit: 768 })).item;
      if (!page) continue;
      record = { ...record, recallExcerpt: page.content, recallOffset: offset };
    }
    const group = [record]; seen.add(id);
    // Expand explicitly linked progress with current reads; never inject an old question alone after dropping its resolution to meet a budget.
    for (const link of record.relations || []) {
      if (seen.has(link.id) || group.length >= 5) continue;
      let related; try { related = await readMemory(ctx, scope, link.id, { complete: false }); } catch (error) { if (error.code !== "MEMORY_NOT_FOUND") throw error; }
      if (related && applicable(related, options)) { group.push(related); seen.add(link.id); }
    }
    groups.push(group);
  }
  if (options.raw === true) return { records: groups.flat().slice(0, limit), mode, fallbackReason };
  const records = []; let used = 0;
  for (const group of groups) {
    const values = group.map(row => { const { id, revision, kind, subtype, content, conditions, progress, validFrom, validTo, recallExcerpt, recallOffset, nextOffset } = row;
      return { id, revision, kind, subtype, ...(row.category === "profile" ? { category: "profile", subjectRefs: row.subjectRefs, profileInfo: row.profileInfo || profileInfo(row) } : {}),
      content: recallExcerpt || content.slice(0, 768), truncated: !!recallOffset || content.length > 768 || nextOffset != null,
      conditions, progress, validFrom, validTo, read: { action: "read", id, revision, offset: recallOffset || 0, limit: 768 } }; });
    const size = JSON.stringify(values).length; if (used + size > 3500) continue; used += size; records.push(...values);
  }
  // Keep relevance order for the shared per-utterance budget. Ties were resolved by ID above.
  return { records, mode, fallbackReason };
}
module.exports = { index, search, remove, COLLECTION };
