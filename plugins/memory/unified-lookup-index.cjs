"use strict";
const { hash } = require("./storage.cjs");
const { lookup, legacyObject } = require("./unified-on-demand.cjs");

const compact = text => String(text || "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "").replace(/什么地方|哪里|哪儿/gu, "哪");
const digest = text => hash(text.slice(0, 16)).slice(0, 24);
function projection(record) {
  const field = lookup(record), fact = record?.attributes?.fact;
  if (field) return { object: field.object, hints: [field.attribute, ...(field.cues || [])] };
  if (record?.kind === "fact" && !record.category && typeof fact?.facet === "string" && typeof fact.value === "string"
    && record.content.includes(fact.value)) return { object: "", hints: [fact.facet.slice(0, 80)] };
}
function embedding(record) {
  const field = projection(record);
  return field ? { ...record, title: [field.object, ...field.hints, ...(record.conditions || [])].join(" ").slice(0, 360) } : record;
}

// 只留短语指纹和版本指针，不复制原话、事实值或保留理由。
function sync(storage, chatId, id, record) {
  const db = storage.db;
  db.prepare("DELETE FROM memory_lookup WHERE chat_id=? AND id=?").run(chatId, id);
  const field = projection(record);
  if (!field) return;
  const insert = db.prepare("INSERT OR IGNORE INTO memory_lookup VALUES (?,?,?,?,?)");
  const object = field.object ? digest(compact(field.object)) : "";
  for (const hint of field.hints.map(compact).filter(Boolean)) insert.run(chatId, id, record.revision, object, digest(hint));
}
function fingerprints(value) {
  const keys = new Set(), text = compact(value).slice(0, 64);
  for (let start = 0; start < text.length; start++) {
    for (let end = start + 1; end <= Math.min(text.length, start + 16); end++) keys.add(digest(text.slice(start, end)));
  }
  return keys;
}
function focus(query) {
  const [line, prior] = query.split("\n", 2), question = compact(line);
  if (!question) return;
  const chars = [...new Set(question.replace(/[我的了有多几什么哪在是吗呢啊个这那还请问]/gu, ""))].slice(0, 32);
  const context = compact(prior);
  return { question, context, chars };
}
function affinity(target, item) {
  const body = compact(item.preview);
  const chars = target.chars.filter(char => body.includes(char)).length;
  const legacy = target.question.includes("哪") && legacyObject(item);
  const condition = (item.conditions || []).some(term => typeof term === "string" && target.question.includes(compact(term)));
  return chars + (condition ? 40 : 0) + (legacy && target.question.includes(compact(legacy)) ? 80 : 0);
}
async function priorities(ctx, storage, scope, target, byId, ranked, options) {
  const ranks = new Map();
  if (!target) return ranks;
  const { chatId } = scope;
  const keys = fingerprints(target.question), prior = fingerprints(target.context);
  const lexical = new Set(ranked.map(row => row.entry.id));
  const mark = (id, revision, object) => {
    const item = byId.get(id);
    if (!item || item.revision !== revision) return;
    const weight = object && keys.has(object) ? 3 : object && prior.has(object) ? 2 : !object && lexical.has(id) ? 1 : 0;
    if (weight) ranks.set(id, weight * 500 + affinity(target, item));
  };
  // 两个方向各取有限的线索，同名属性或同一对象的大量记录不会独占候选。
  const objects = storage.db.prepare("SELECT id,revision,object_key,hint FROM memory_lookup WHERE chat_id=? AND object_key IN (SELECT value FROM json_each(?)) LIMIT 512")
    .all(chatId, JSON.stringify([...keys, ...prior]));
  for (const row of objects) if (keys.has(row.hint)) mark(row.id, row.revision, row.object_key);
  if (!ranks.size) {
    const hints = storage.db.prepare("SELECT id,revision,object_key FROM memory_lookup WHERE chat_id=? AND hint IN (SELECT value FROM json_each(?)) LIMIT 512")
      .all(chatId, JSON.stringify([...keys]));
    for (const row of hints) mark(row.id, row.revision, row.object_key);
  }
  // 新写入还未进入后台索引时，只核对少量可能相关的正式记忆。
  const head = require("./unified-catalog-cache.cjs").head(options.catalog);
  const indexed = head && require("./unified-state.cjs").get(storage, "plus:index:" + chatId);
  const caughtUp = indexed?.lookupVersion === 1 && indexed.after === head.upper && indexed.accessRevision === head.accessRevision;
  if (!ranks.size && !caughtUp) {
    const budget = options.lookupBudget || { left: 8 };
    const pending = [];
    for (const { entry } of ranked) {
      if (!budget.left) break;
      if (entry.tier !== "long_term" || entry.kind !== "fact" || entry.category) continue;
      pending.push(entry); budget.left--;
    }
    for (let at = 0; at < pending.length; at += 2) {
      ctx.signal.throwIfAborted();
      if (options.deadline && options.deadline - Date.now() < 100) break;
      await Promise.all(pending.slice(at, at + 2).map(async entry => {
        let row;
        try { row = (await ctx.api.memory({ action: "read", mode: "current", chatId, id: entry.id, limit: 600 })).item; }
        catch (error) { if (error.code === "MEMORY_NOT_FOUND") return; throw error; }
        if (!row || row.revision !== entry.revision || row.id !== entry.id) return;
        const field = projection(row);
        if (field?.hints.some(hint => keys.has(digest(compact(hint))))) mark(row.id, row.revision, field.object && digest(compact(field.object)));
      }));
    }
  }
  return ranks;
}
module.exports = { focus, affinity, priorities, sync, embedding };
