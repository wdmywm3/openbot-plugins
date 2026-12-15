"use strict";
const { hash } = require("./unified-state.cjs");
const { terms } = require("./skill-store.cjs");
const { localKnowledge, originalContent } = require("./unified-material-policy.cjs");
const signals = text => terms(text).slice(0, 96).map(word => hash(word).slice(0, 12));

function excerpt(text, width) {
  if (text.length <= width) return { text };
  const first = Math.floor(width * 0.45);
  return { text: text.slice(0, first) + "\n[…省略…]\n" + text.slice(first - width), partial: true };
}
async function read(ctx, scope, id, limit = 1800, continuation) {
  ctx.signal.throwIfAborted();
  try {
    return (await ctx.api.memory({ action: "read", chatId: scope.chatId, mode: "current", id, limit, ...continuation })).item;
  } catch (error) {
    if (error.code !== "MEMORY_NOT_FOUND") throw error;
  }
}
async function eachBatch(entries, fn) {
  const rows = [];
  for (let i = 0; i < entries.length; i += 4) rows.push(...await Promise.all(entries.slice(i,i+4).map(fn)));
  return rows.filter(Boolean);
}

// Only the current chat's own memory space can suggest evidence. Persist
// bounded search keys and pointers, never copies of the original text.
async function scan(ctx, scope, prior, query, sensitive) {
  const empty = { next: {}, records: [], pending: false };
  if (!ctx.api.memorySpace || !ctx.api.memory) return empty;
  const { chatId } = scope;
  const spaces = await ctx.api.memorySpace({ action: "list", chatId });
  const home = spaces.spaces?.find(s => s.kind === "chat" && s.ownerId === chatId)?.id;
  if (!home) return empty;
  const after = prior.memoryAfter || 0;
  const page = await ctx.api.memory({ action: "changes", spaceId: home, chatId, after, limit: 6 });
  const changes = new Map((page.items || []).filter(r => r.spaceId === home).map(r => [r.id, r]));
  const index = (prior.memoryIndex || []).filter(r => !changes.has(r.id));
  const load = async pointer => {
    if (pointer.kind === "forget") return;
    let item = await read(ctx, scope, pointer.id);
    if (item?.attributes?.researchEdit && item.nextOffset != null) item = await read(ctx, scope, pointer.id, 6000);
    if (!localKnowledge(item, home) || item.id !== pointer.id || item.revision !== pointer.revision
      || !item.content?.trim() || sensitive(item.content) || !item.sources?.length
      || item.sources.length > 8 || !item.sources.every(r => r.chatId === chatId && r.id && r.version)) return;
    let text = originalContent(item);
    const explained = text !== item.content;
    if (item.nextOffset != null) {
      if (!Number.isSafeInteger(item.contentLength) || item.contentLength <= item.nextOffset) return;
      const offset = Math.max(item.nextOffset, item.contentLength - 720);
      const last = await read(ctx, scope, item.id, 720, { offset, revision: item.revision });
      if (last?.spaceId !== home || last.id !== item.id || last.revision !== item.revision || last.nextOffset != null
        || sensitive(last.content) || (await read(ctx, scope, item.id, 1))?.revision !== item.revision) return;
      text += (offset > item.nextOffset ? "\n[…省略…]\n" : "") + last.content;
    }
    const writer = explained ? item.createdBy : item.updatedBy;
    const direct = item.tier === "long_term" && writer?.startsWith("user:");
    return { id: item.id, revision: item.revision, kind: item.kind, text, sources: item.sources,
      author: direct ? writer.slice(5) : "", fresh: !explained && changes.has(item.id), home };
  };
  const fresh = await eachBatch([...changes.values()], load);
  const keys = new Set([...signals(query), ...fresh.flatMap(r => signals(r.text))]);
  const related = index.slice().reverse().map(r => ({ ...r, hits: r.words.filter(k => keys.has(k)).length }))
    .filter(r => r.hits).sort((a,b) => b.hits - a.hits).slice(0,4);
  const records = [...fresh, ...await eachBatch(related, load)].sort((a,b) => +!!b.author - +!!a.author);
  for (const r of fresh) {
    const words = new Set([...signals(r.text).slice(0,24), ...signals(r.text.slice(-96)).slice(-24)]);
    index.push({ id: r.id, revision: r.revision, words: [...words] });
  }
  const next = { memoryAfter: page.nextCursor ?? page.upper ?? after, memoryIndex: index.slice(-128) };
  return { next, home, pending: page.nextCursor != null, changed: changes.size > 0 || next.memoryAfter !== after, records };
}

// A summary only points back to live messages. Its text cannot be cited as
// a second case or stand in for a missing statement, delivery or result.
function link(records, items) {
  const lookup = new Map([...items].map(([n,r]) => [r.id, { n,r }]));
  const notes = [], pointers = [];
  for (const record of records) {
    const rows = record.sources.map(s => lookup.get(s.id));
    if (rows.some((v,i) => !v || v.r.version !== record.sources[i].version || v.r.partial)
      || !rows.some(v => v.r.speakerId)) continue;
    const own = rows.filter(({r}) => record.author && r.speakerId === record.author);
    // A newly saved rule is evidence once. Incidental references only explain it.
    if (own.length === 1) {
      const {r} = own[0];
      if (record.fresh) r.fresh = true;
      r.focus ||= "当场保存";
      r.teaching ||= { id: record.id, revision: record.revision, focus: r.focus,
        requestId: "statement:" + r.id, speakerId: r.speakerId, home: record.home };
    }
    notes.push({ kind: record.kind === "experience" ? "经验" : "事实", ...excerpt(record.text,480),
      ...(own.length ? { direct: true } : {}), refs: rows.map(v => v.n) });
    pointers.push(record);
  }
  return { notes, pointers };
}
async function unchanged(ctx, scope, pointers) {
  const checked = await eachBatch(pointers, async p => {
    const item = await read(ctx, scope, p.id, 1);
    return localKnowledge(item, p.home) && item.id === p.id && item.revision === p.revision;
  });
  return checked.length === pointers.length;
}
module.exports = { signals, scan, link, unchanged, read, excerpt };
