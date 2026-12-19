"use strict";
const { versionRef } = require("./skill-store.cjs");
const { human, delivered, localKnowledge } = require("./unified-material-policy.cjs");
const { containsSecret } = require("./unified-dream.cjs");
const memory = require("./skill-memory.cjs");
const { signals } = memory;
const sensitive = text => containsSecret(text) || /\[已隐藏\]|data:\S+;base64,|(?:bearer|cookie|authorization)\s*[:= ]\s*[\w.-]{8,}/i.test(text);
const statement = row => row?.kind === "主人" || row?.kind === "群成员";
const ref = row => ({ ...versionRef(row), seq: row.seq, ...(row.teaching?.tool ? { emphasis: row.teaching.tool } : {}) });
const requester = (row, owner) => owner ? row.sender?.id === owner && owner
  : row.provenance?.requestMessageId && row.provenance?.requesterId;
const sender = (row, owner) => human(row) && row.sender?.id && (!owner || row.sender.id === owner);

function material(row, owner) {
  if (!row?.id || row.id.length > 220 || !/^[a-f0-9]{64}$/.test(row.version) || row.deleted || row.routeBlocked
    || row.memoryExcluded || row.forwarded || !row.content?.trim() || sensitive(row.content)) return;
  if (sender(row, owner)) return { kind: owner ? "主人" : "群成员", text: row.content, speakerId: row.sender.id,
    speakerName: row.sender.name || row.sender.nickname || "" };
  if (delivered(row)) return { kind: "已送达", text: row.content };
  const proof = row.provenance;
  if (row.source !== "tool_result" || !requester(row, owner) || proof?.kind !== "tool_result" || !proof.requestId
    || !proof.tool || /(?:secret|token|credential|password|memory|recall|useSkill|butler|web_search|web_fetch|read_webpage|plugin__search__|(?:qq|wechat|feishu|lark|chat|channel)(?:Send|Reply))/i.test(proof.tool)) return;
  try {
    const envelope = JSON.parse(row.content);
    if (envelope.tool !== proof.tool) return;
    let result = envelope.result;
    if (typeof result === "string") try { result = JSON.parse(result); } catch { /* free text is not proof */ }
    if (result?.status === "completed" && result.result && typeof result.result === "object") result = result.result;
    const success = proof.ok === true && envelope.ok === true && result && !result.error && result.ok !== false
      && result.success !== false && !/^(failed|error|pending|running|canceled)$/i.test(result.status || "")
      && (result.ok === true || result.success === true || result.outcome === "completed");
    return { kind: success ? "操作成功" : proof.ok === false || result?.error ? "操作失败" : "操作未核实", text: owner ? row.content : proof.tool,
      ...(!owner ? { requesterId: proof.requesterId, requestMessageId: proof.requestMessageId } : {}),
      ...(success ? { receipt: proof.requestId } : {}) };
  } catch { return; }
}

// Keep references, never a second copy of the conversation. Reread matching
// cases under the current account and source versions before comparing them.
function related(cases, text) {
  const query = new Set(signals(text));
  const ranked = cases.map(entry => ({ entry, hits: entry.words.filter(word => query.has(word)).length }))
    .reverse().sort((a,b) => b.hits - a.hits);
  const refs = [];
  for (const {entry,hits} of ranked) {
    if (!hits) break;
    if (refs.length + entry.refs.length <= 16) refs.push(...entry.refs);
  }
  return refs;
}

// Only mark the original speaker’s statement. A write receipt is neither a new
// task nor evidence that the method it describes worked.
function memoryReceipt(row, owner) {
  const p = row?.provenance;
  if (row?.source !== "tool_result" || p?.kind !== "tool_result" || p.tool !== "memory" || !p.ok
    || !requester(row, owner) || row.forwarded || row.deleted || row.routeBlocked || row.memoryExcluded || row.hasMore) return;
  try {
    const { arguments: args, result, ok } = JSON.parse(row.content);
    if (!ok || result?.ok !== true || typeof result.id !== "string" || !Number.isSafeInteger(result.revision)) return;
    const focus = args?.action === "remember" ? "明确要求记住" : args?.action === "revise" && args.changeType === "correction"
      ? "纠正旧记忆" : args?.action === "create" && args.record?.tier === "long_term" && args.record.status === "active" ? "当场保存" : "";
    if (focus) return { id: result.id, revision: result.revision, focus, requestId: p.requestId, tool: ref(row), speakerId: requester(row, owner), messageId: !owner && p.requestMessageId };
  } catch { /* An incomplete receipt cannot mark evidence. */ }
}
async function markDirect(ctx, scope, head, receipts, home, isNewSource) {
  if (!ctx.api.memory || ctx.api.memorySpace && !home) return;
  for (const ref of receipts.slice(-8)) {
    ctx.signal.throwIfAborted();
    const item = await memory.read(ctx, scope, ref.id, 1);
    if (!item || item.revision !== ref.revision || item.status !== "active" || item.tier !== "long_term"
      || home && (item.spaceId !== home || !localKnowledge(item, home)) || item.updatedBy !== "user:" + ref.speakerId
      || item.sources?.some(r => r.chatId !== scope.chatId)) continue;
    for (const source of item.sources || []) {
      const row = head.get(source.id);
      if (!statement(row) || row.speakerId !== ref.speakerId || row.version !== source.version
        || ref.messageId && row.id !== ref.messageId) continue;
      row.focus = ref.focus;
      if (ref.requestId && item.id === ref.id && ["fact","experience"].includes(item.kind) && !item.subjectRefs?.length
        && !item.activityId && !item.category?.includes("profile") && !item.profileInfo && !row.partial) {
        row.teaching = ref;
        if (ref.tool && isNewSource?.(ref.tool)) row.fresh = true;
      }
    }
  }
}

async function collect(ctx, scope, previous, start, store, eligible) {
  const owner = store.group ? null : scope.chatId.split(":private:")[1], after = Math.max(previous.after || 0, start);
  const page = await ctx.api.sources({ action: "changes", chatId: scope.chatId, after, limit: 24 });
  const recent = new Map(page.items.map(row => [row.id, row]));
  const through = page.nextCursor ?? page.upper ?? page.items.at(-1)?.seq ?? after;
  // A memory or a saved case can point beyond the page currently being scanned.
  const isNewSource = row => row.seq > after && row.seq <= through
    && recent.get(row.id)?.seq === row.seq && recent.get(row.id)?.version === row.version;
  const query = [...recent.values()].filter(row => sender(row, owner) && !row.forwarded && !sensitive(row.content))
    .map(row => row.content.slice(0, 240)).join(" ");
  const hints = await memory.scan(ctx, scope, previous, query, sensitive);
  if (!page.items.length && !hints.changed) return;
  const cases = (previous.cases || []).filter(entry => entry.refs.every(row => row.seq > start && !recent.has(row.id)));
  const tail = new Map((previous.tail || []).filter(row => row.seq > start && row.seq <= after && !recent.has(row.id))
    .map(row => [row.id, row]));
  const items = new Map(), head = new Map(), receipts = [];
  const select = row => {
    if (!row || row.seq <= start) return;
    const memory = memoryReceipt(row, owner);
    if (memory) { receipts.push(memory); return; }
    // A useSkill receipt is a routing clue, never proof of a good outcome.
    if (row?.provenance?.kind === "tool_result" && row.provenance.tool === "useSkill"
      && row.provenance.ok === true && row.provenance.requestId && requester(row, owner)
      && !row.forwarded && !row.deleted && !row.memoryExcluded && !row.routeBlocked) {
      const used = store.usedFor(row.provenance.requestId);
      if (used.length) head.set(row.id, { ...ref(row), kind: "调用技能", fresh: isNewSource(row),
        text: used.map(r => r.name + " v" + r.version).join(", ") });
      return;
    }
    const entry = material(row, owner);
    if (entry) head.set(row.id, { ...ref(row), ...entry, fresh: isNewSource(row), partial: !!row.hasMore });
  };
  const read = async r => {
    const { item } = await ctx.api.sources({ action: "read", chatId: scope.chatId, ...versionRef(r), limit: 32000 });
    if (item?.id === r.id && item.version === r.version) select(item);
  };
  const reads = new Map();
  for (const row of recent.values()) {
    if (row.hasMore && !row.deleted && !row.memoryExcluded && !row.routeBlocked) reads.set(row.id, row);
    else select(row);
  }
  let hintCount = 0, loaded = 0;
  async function load(refs, notes) {
    for (const row of refs) {
      if (!recent.has(row.id)) reads.set(row.id, row);
      const tool = row.emphasis;
      if (tool && tool.seq > start && !recent.has(tool.id)) reads.set(tool.id, tool);
    }
    for (const note of notes) for (const r of note.sources) {
      if (hintCount < 16 && !recent.has(r.id) && !reads.has(r.id)) {
        hintCount++; reads.set(r.id, r);
      }
    }
    const pending = [...reads.values()].slice(loaded);
    loaded = reads.size;
    for (let i = 0; i < pending.length; i += 4) {
      ctx.signal.throwIfAborted();
      await Promise.all(pending.slice(i, i + 4).map(read));
    }
    await markDirect(ctx, scope, head, receipts.splice(0), hints.home, isNewSource);
  }
  // Only this page, its rolling tail and newly saved teachings can open a
  // learning task. An old example must never supply its own triggering reply.
  const freshNotes = hints.records.filter(r => r.fresh);
  await load(tail.values(), freshNotes);
  if (freshNotes.length) memory.link(freshNotes, head);
  const local = row => isNewSource(row) || tail.get(row.id)?.seq === row.seq;
  const initial = [...head.values()].sort((a,b) => a.seq - b.seq);
  const next = { ...hints.next, after: through, pending: page.nextCursor != null || hints.pending,
    cases, tail: initial.filter(local).slice(-12).map(ref) };
  const evidence = initial.filter(row => local(row) || row.fresh && row.teaching);
  if (!eligible(evidence)) return { next };

  const topic = evidence.filter(statement).sort((a,b) => +b.fresh - +a.fresh).map(r => r.text.slice(0,240)).join(" ");
  await load(related(cases, topic), hints.records);
  next.cases = cases.filter(entry => entry.refs.every(r => !reads.has(r.id) || head.has(r.id)));
  const ordered = [...head.values()].sort((a,b) => a.seq - b.seq);
  const speakers = new Map();
  for (const row of ordered) {
    if (store.group && row.speakerId) {
      if (!speakers.has(row.speakerId)) speakers.set(row.speakerId, "成员" + (speakers.size + 1));
      row.speaker = speakers.get(row.speakerId);
    }
    items.set(items.size + 1, row);
  }
  const { notes, pointers } = memory.link(hints.records, items);
  return { items, notes, pointers, home: hints.home, next };
}
function present(items, width, focusExtra = 0) {
  return [...items].map(([n, row]) => {
    const piece = memory.excerpt(row.text, width + (row.focus ? focusExtra : 0));
    return { n, kind: row.kind, ...(row.speaker ? { speaker: row.speaker } : {}), fresh: row.fresh,
      ...(row.focus ? { focus: row.focus } : {}), ...(row.teaching ? { teaching: true } : {}),
      ...piece, ...(row.partial ? { partial: true } : {}) };
  });
}
module.exports = { sensitive, statement, ref, material, markDirect, collect, present };
