"use strict";
const { state, hash, get } = require("./unified-state.cjs");
const DAY = 86400000, initialized = new WeakSet();
const active = (storage, scope) => {
  const { settings } = state(storage, scope);
  return settings.enabled && settings.research !== "off";
};
function spaceFor(scope, caps) {
  if (scope.chatId.includes(":private:") && !caps?.conversationBinding?.account) return;
  return hash(JSON.stringify([scope.chatId, caps?.conversationBinding?.account || "", caps?.dataRestoreId || ""]));
}
const parent = item => hash(JSON.stringify([item.kind === "skill" ? "skill" : "memory", item.id, item.revision]));
function storeFor(storage, space) {
  const db = storage.db;
  if (!initialized.has(db)) db.exec("CREATE TABLE IF NOT EXISTS plus_research_events(id INTEGER PRIMARY KEY, space TEXT NOT NULL, at INTEGER NOT NULL, stage TEXT NOT NULL, status TEXT NOT NULL, topic TEXT NOT NULL, detail TEXT NOT NULL);" +
    "CREATE INDEX IF NOT EXISTS plus_research_space ON plus_research_events(space,id);" +
    "CREATE INDEX IF NOT EXISTS plus_research_limits ON plus_research_events(at,stage,status);" +
    "CREATE TABLE IF NOT EXISTS plus_research_notes(space TEXT NOT NULL, parent TEXT NOT NULL, expires INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(space,parent));");
  initialized.add(db);
  function log(stage, status, topic = "", detail = {}) {
    db.prepare("INSERT INTO plus_research_events(space,at,stage,status,topic,detail) VALUES(?,?,?,?,?,?)")
      .run(space, Date.now(), stage, status, topic, JSON.stringify(detail));
  }
  function limit(stage, topic = "") {
    const deep = stage === "deep";
    const tally = db.prepare("SELECT count(*) AS total, sum(space=?) AS local, sum(space=? AND topic=?) AS same FROM plus_research_events WHERE at>? AND stage=? AND status='start'")
      .get(space, space, topic, Date.now() - DAY, stage);
    return tally.same ? "repeated" : tally.local >= (deep ? 1 : 2) ? "chat_limit" : tally.total >= (deep ? 2 : 6) ? "instance_limit" : "";
  }
  function reserveOrReason(stage, topic, parents) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const blocked = limit(stage, topic);
      if (!blocked) log(stage, "start", topic, { parents: parents.map(parent) });
      db.exec("COMMIT");
      return blocked;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  function save(stage, items, note, revised) {
    const expires = note.checkedAt + (note.freshness === "short" ? 3 : 14) * DAY;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM plus_research_notes WHERE space=? AND expires<=?").run(space, note.checkedAt);
      const insert = db.prepare("INSERT OR REPLACE INTO plus_research_notes(space,parent,expires,body) VALUES(?,?,?,?)");
      for (const item of items) insert.run(space, parent(item), expires, JSON.stringify({ ...note, integrated: item.integrated }));
      log(stage, "accepted", note.topic, { parents: items.map(parent), finding: note.finding, sources: note.sources, expires, ...revised });
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  function read(item) {
    const row = db.prepare("SELECT body FROM plus_research_notes WHERE space=? AND parent=? AND expires>?").get(space, parent(item), Date.now());
    return row && JSON.parse(row.body);
  }
  function logs(before = Number.MAX_SAFE_INTEGER) {
    const rows = db.prepare("SELECT id,at,stage,status,topic,detail FROM plus_research_events WHERE space=? AND id<? ORDER BY id DESC LIMIT 11")
      .all(space, Number.isSafeInteger(before) ? before : Number.MAX_SAFE_INTEGER);
    const items = rows.slice(0, 10).map(({ detail, ...event }) => {
      const { finding, sources, code, message, gap, question, expires, memories, skills } = JSON.parse(detail);
      return { ...event, finding, hasSources: !!sources?.length, code, message, gap, question, expires, memories, skills };
    });
    return { items, next: rows.length > 10 ? items.at(-1).id : undefined };
  }
  function citations(id) {
    if (!Number.isSafeInteger(id)) return [];
    const row = db.prepare("SELECT detail FROM plus_research_events WHERE space=? AND id=?").get(space, id);
    return row ? JSON.parse(row.detail).sources || [] : [];
  }
  return { log, limit, reserveOrReason, save, read, logs, citations };
}
async function open(ctx, storage, scope, caps) {
  if (!scope.chatId) return;
  caps ||= await ctx.api.getCapabilities?.();
  if (caps?.dataRestoreId && caps.dataRestoreId !== get(storage, "plus:restore")) return;
  const space = spaceFor(scope, caps);
  if (space) return { space, ...storeFor(storage, space) };
}
// Only receive already authorized, live revisions from recall or useSkill.
// Avoid another capability call on the foreground path until the first note exists.
async function references(ctx, storage, scope, items) {
  if (!items.length || !active(storage, scope) || !storage.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='plus_research_notes'").get()) return [];
  const store = await open(ctx, storage, scope);
  if (!store) return [];
  const result = [];
  for (const item of items) {
    const note = store.read(item);
    if (!note) continue;
    const prior = result.find(found => found.topic === note.topic);
    if (prior) {
      if (prior.memoryIds && !prior.memoryIds.includes(item.id) && prior.memoryIds.length < 3) prior.memoryIds.push(item.id);
      continue;
    }
    const entry = { ...(item.kind !== "skill" ? { memoryIds: [item.id] } : {}), topic: note.topic,
      ...(!note.integrated ? { finding: note.finding } : {}), checkedAt: new Date(note.checkedAt).toISOString().slice(0, 10),
      sources: note.sources.map(s => s.url) };
    if (result.length < 2 && JSON.stringify([...result, entry]).length <= 2450) result.push(entry);
  }
  return result;
}
module.exports = { active, open, references, DAY, spaceFor };
