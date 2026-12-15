"use strict";
const { hash } = require("./storage.cjs");
const { get } = require("./unified-state.cjs");
const DAY = 86400000;
const IDLE_DAYS = 14, ARCHIVE_DAYS = 30;
const initialized = new WeakSet();
function init(db) {
  if (initialized.has(db)) return;
  db.exec('CREATE TABLE IF NOT EXISTS plus_skills (space TEXT,name TEXT,version INTEGER,status TEXT,pinned INTEGER,activated INTEGER,last_used INTEGER,uses INTEGER,title TEXT,description TEXT,PRIMARY KEY(space,name));'
    + 'CREATE TABLE IF NOT EXISTS plus_skill_methods (space TEXT,name TEXT,version INTEGER,created INTEGER,body TEXT,receipt TEXT,PRIMARY KEY(space,name,version));'
    + 'CREATE TABLE IF NOT EXISTS plus_skill_local_sources (space TEXT,name TEXT,version INTEGER,refs TEXT,PRIMARY KEY(space,name,version));'
    + 'CREATE TABLE IF NOT EXISTS plus_skill_events (seq INTEGER PRIMARY KEY,space TEXT,name TEXT,version INTEGER,at INTEGER,action TEXT,reason TEXT,refs TEXT,turn TEXT);'
    + 'CREATE INDEX IF NOT EXISTS skill_events_recent ON plus_skill_events(space,seq DESC);'
    + 'CREATE INDEX IF NOT EXISTS skill_turn ON plus_skill_events(space,turn) WHERE turn IS NOT NULL;'
    + 'CREATE UNIQUE INDEX IF NOT EXISTS skill_once_per_turn ON plus_skill_events(space,name,turn) WHERE turn IS NOT NULL;');
  initialized.add(db);
}
function atomic(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try { const result = work(); db.exec("COMMIT"); return result; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}
const versionRef = ({ id, version }) => ({ id, version });
async function register(ctx, draft, row, refs) {
  const { receipt } = await ctx.api.registerLearnedSkill({ name: draft.name, description: draft.description,
    revision: (row?.version || 0) + 1, content: draft.content, sources: refs.map(versionRef) });
  return { ...draft, receipt };
}
function skillBinding(storage, scope, caps) {
  const binding = caps?.conversationBinding;
  const group = scope.chatId.includes(":group:");
  if (!caps?.features?.learnedSkills || !binding?.account
    || !(group ? binding.groupChatId === scope.chatId : binding.privateOwner === true && scope.chatId.includes(":private:"))
    || caps.dataRestoreId && caps.dataRestoreId !== get(storage, "plus:restore")) return;
  return { account: binding.account, group };
}
async function openSkills(ctx, storage, scope, caps) {
  const binding = skillBinding(storage, scope, caps || await ctx.api.getCapabilities?.());
  if (!binding) return;
  const { group } = binding;
  // Only reviewed methods share an account namespace. Evidence, progress,
  // feedback and the event log are local to a single conversation.
  const local = hash(JSON.stringify([binding.account, scope.chatId]));
  const space = hash(JSON.stringify([binding.account, "universal-skills-v1"]));
  const { db } = storage;
  init(db);
  const find = name => db.prepare("SELECT * FROM plus_skills WHERE space=? AND name=?").get(space, name);
  function event(action, reason, row = {}, sources = [], turn = null) {
    db.prepare("INSERT INTO plus_skill_events(space,name,version,at,action,reason,refs,turn) VALUES(?,?,?,?,?,?,?,?)")
      .run(local, row.name || "", row.version || 0, Date.now(), action, reason, JSON.stringify(sources.map(versionRef)), turn);
  }
  function transition(row, status, action, reason) {
    db.prepare("UPDATE plus_skills SET status=? WHERE space=? AND name=?").run(status, space, row.name);
    event(action, reason, row);
  }
  function sweep() {
    const now = Date.now();
    const rows = db.prepare("SELECT * FROM plus_skills WHERE space=? AND pinned=0 AND ((status='active' AND max(activated,last_used)<=?) OR (status='idle' AND max(activated,last_used)<=?)) LIMIT 64")
      .all(space, now - IDLE_DAYS * DAY, now - ARCHIVE_DAYS * DAY);
    if (!rows.length) return;
    atomic(db, () => {
      for (const row of rows) {
        const days = Math.floor((now - Math.max(row.last_used, row.activated)) / DAY);
        if (days >= ARCHIVE_DAYS) transition(row, "archived", "archive", "连续 " + days + " 天未使用");
        else if (row.status === "active") transition(row, "idle", "idle", "连续 " + days + " 天未使用");
      }
    });
  }
  function list(offset = 0, limit = 64) {
    return db.prepare("SELECT * FROM plus_skills WHERE space=? ORDER BY status IN ('archived','revoked'),pinned DESC,max(activated,last_used) DESC,name LIMIT ? OFFSET ?")
      .all(space, limit, offset);
  }
  function page(offset = 0) {
    const rows = list(offset, 13);
    return { skills: rows.slice(0, 12).map(({ name, version, status, pinned, uses, title }) => ({ name, version, status, pinned, uses, title })),
      skillsNext: rows.length > 12 ? offset + 12 : null };
  }
  function usedFor(requestId) {
    return db.prepare("SELECT name,version FROM plus_skill_events WHERE space=? AND turn=? AND action='use' LIMIT 8")
      .all(local, hash(requestId));
  }
  function logs(before = Number.MAX_SAFE_INTEGER) {
    const rows = db.prepare("SELECT seq,name,version,at,action,reason,refs FROM plus_skill_events WHERE space=? AND seq<? ORDER BY seq DESC LIMIT 11")
      .all(local, before);
    return { items: rows.slice(0, 10).map(row => ({ ...row, refs: JSON.parse(row.refs) })), next: rows.length > 10 ? rows[9].seq : null };
  }
  function matching(row) {
    const current = find(row.name);
    if (!current || current.version !== row.version || current.status !== row.status || current.pinned !== row.pinned)
      throw Error("技能已变化，请刷新后再试");
    return current;
  }
  async function valid(refs) {
    for (let i = 0; i < refs.length; i += 4) {
      ctx.signal.throwIfAborted();
      const pages = await Promise.all(refs.slice(i, i + 4).map(ref =>
        ctx.api.sources({ action: "read", chatId: scope.chatId, ...versionRef(ref), limit: 1 })));
      if (pages.some(({ item }, j) => !item || item.id !== refs[i + j].id || item.version !== refs[i + j].version
        || item.deleted || item.routeBlocked || item.memoryExcluded)) return false;
    }
    return true;
  }
  function revoke(entries) {
    atomic(db, () => {
      for (const entry of entries) {
        const row = find(entry.name);
        if (row && row.version === entry.revision && row.status !== "revoked")
          transition(row, "revoked", "revoke", "原始依据已失效");
      }
    });
    return { ok: true };
  }
  function version(row) {
    const data = db.prepare("SELECT body AS content,receipt FROM plus_skill_methods WHERE space=? AND name=? AND version=?")
      .get(space, row.name, row.version);
    return data;
  }
  function localSources(row) {
    const data = db.prepare("SELECT refs FROM plus_skill_local_sources WHERE space=? AND name=? AND version=?")
      .get(local, row.name, row.version);
    return data && JSON.parse(data.refs);
  }
  async function verified(row) {
    const v = version(row), refs = localSources(row);
    if (!v || refs && !await valid(refs)) {
      revoke([{ name: row.name, revision: row.version }]);
      return;
    }
    ctx.signal.throwIfAborted();
    return v;
  }
  function write(prior, draft, sources, reason) {
    const now = Date.now(), row = { name: draft.name, version: (prior?.version || 0) + 1 };
    const current = prior ? matching(prior) : null;
    if (current && (current.pinned || !["active","idle","paused"].includes(current.status))) throw Error("技能已变化，请重新整理");
    if (!current && find(row.name)) throw Error("同名技能已存在");
    if (!current && db.prepare("SELECT 1 FROM plus_skills WHERE space=? AND (title=? OR description=?) LIMIT 1")
      .get(space, draft.title, draft.description)) throw Error("已有相同用途的技能");
    if (!/^[a-f0-9]{64}$/.test(draft.receipt)) throw Error("技能缺少核验凭据");
    db.prepare("INSERT INTO plus_skill_methods VALUES(?,?,?,?,?,?)").run(space, row.name, row.version, now, draft.content, draft.receipt);
    db.prepare("INSERT INTO plus_skill_local_sources VALUES(?,?,?,?)").run(local, row.name, row.version, JSON.stringify(sources.map(versionRef)));
    if (current) {
      db.prepare("UPDATE plus_skills SET version=?,status=?,title=?,description=? WHERE space=? AND name=?")
        .run(row.version, current.status === "idle" ? "idle" : "active", draft.title, draft.description, space, row.name);
    } else db.prepare("INSERT INTO plus_skills VALUES(?,?,?,'active',0,?,0,0,?,?)").run(space, row.name, row.version, now, draft.title, draft.description);
    event(prior ? "revise" : "create", reason, row, sources);
  }
  function use(row, requestId) {
    if (!requestId) throw Error("缺少技能调用记录");
    return atomic(db, () => {
      matching(row);
      const turn = hash(requestId);
      if (db.prepare("SELECT 1 FROM plus_skill_events WHERE space=? AND name=? AND turn=?").get(local, row.name, turn)) return { ok: true };
      db.prepare("UPDATE plus_skills SET status='active',last_used=?,uses=uses+1 WHERE space=? AND name=?").run(Date.now(), space, row.name);
      event("use", row.status === "idle" ? "再次使用，恢复正常推荐" : "已加载", row, [], turn);
      return { ok: true };
    });
  }
  async function manage(input) {
    if (input.action === "skillLog") return logs(input.before);
    if (input.action === "skillPage" && Number.isSafeInteger(input.offset) && input.offset >= 0) return page(input.offset);
    const row = find(input.name);
    if (!row) throw Error("技能不存在");
    if (input.action === "skillRead" && Number.isSafeInteger(input.version) && input.version > 0 && input.version <= row.version) {
      const v = await verified({ ...row, version: input.version });
      if (!v) throw Error("技能依据已失效");
      return { content: v.content };
    }
    if (input.version !== row.version) throw Error("技能版本已变化，请刷新后再试");
    if (input.action === "skillRestore" && row.status === "archived") {
      if (!await verified(row)) throw Error("技能依据已失效");
      atomic(db, () => {
        matching(row);
        db.prepare("UPDATE plus_skills SET activated=?,status='active' WHERE space=? AND name=?").run(Date.now(), space, row.name);
        event("restore", "手动恢复", row);
      });
    } else if (["active","idle"].includes(row.status) && input.action === "skillArchive") {
      atomic(db, () => {
        if (row.pinned) throw Error("请先取消固定");
        transition(row, "archived", "archive", "手动归档");
      });
    } else if (["active","idle"].includes(row.status) && input.action === "skillPin" && typeof input.pinned === "boolean") {
      if (!!row.pinned !== input.pinned) atomic(db, () => {
        db.prepare("UPDATE plus_skills SET pinned=?,status='active' WHERE space=? AND name=?").run(+input.pinned, space, row.name);
        event(input.pinned ? "pin" : "unpin", input.pinned ? "手动固定" : "取消固定", row);
      });
    } else throw Error("当前技能状态不支持此操作");
    return { ok: true };
  }
  sweep();
  return { space: local, group, list, page, logs, find, valid, verified, version, localSources, learnedHere: row => !!localSources(row), event, write, use, usedFor, manage, revoke,
    atomic: fn => atomic(db, fn),
    pause(row, reason, refs) {
      matching(row);
      db.prepare("UPDATE plus_skills SET status='paused' WHERE space=? AND name=?").run(space, row.name);
      event("pause", reason, row, refs);
    } };
}

function terms(text) {
  const input = text.toLowerCase();
  const words = new Set(input.match(/[a-z0-9_-]{3,}/g) || []);
  for (const m of input.matchAll(/(?=([\p{Script=Han}]{2}))/gu)) words.add(m[1]);
  return [...words];
}
async function catalog(ctx, storage, scope) {
  const store = await openSkills(ctx, storage, scope);
  if (!store) return [];
  const input = String(ctx.hook.query || "").slice(-4000).toLowerCase();
  const words = terms(input);
  return store.list().filter(row => ["active","idle"].includes(row.status)).map(row => {
    const text = row.description.toLowerCase();
    const hits = words.filter(word => text.includes(word)).length;
    return { row, hits, score: hits + (row.pinned ? 4 : row.status === "active" ? 2 : 0) };
  }).filter(({ row, hits }) => row.status !== "idle" || hits > 0).sort((a,b) => b.score - a.score).slice(0, 8)
    .map(({ row }) => ({ name: row.name, description: row.description, revision: row.version, receipt: store.version(row)?.receipt }));
}
async function load(ctx, storage, scope) {
  if (ctx.hook.action === "catalog") return catalog(ctx, storage, scope);
  const store = await openSkills(ctx, storage, scope), input = ctx.hook;
  if (store && input.action === "revoke") return store.revoke(input.entries);
  const row = store?.find(input.name);
  if (input.action === "export") {
    if (ctx.principal?.source !== "desktop") throw Error("请在整理页面导出技能");
    if (!row) throw Error("技能不存在");
    if (row.version !== input.revision) throw Error("技能版本已变化，请刷新后再试");
    if (row.status === "revoked") throw Error("技能依据已失效");
    if (!["active", "idle"].includes(row.status)) throw Error("只能导出可用的技能");
    const method = store.version(row);
    if (!method) throw Error("技能正文不存在");
    return { description: row.description, content: method.content, receipt: method.receipt };
  }
  if (!row || row.version !== input.revision || !["active","idle"].includes(row.status))
    throw Error("技能已停用，请重新选择");
  if (input.action === "used") return store.use(row, input.requestId);
  if (input.action === "read") {
    const body = { content: store.version(row)?.content };
    if (!store.learnedHere(row)) return body;
    const notes = await require("./research-store.cjs").references(ctx, storage, scope, [{ kind: "skill", id: row.name, revision: row.version }]);
    return notes.length ? { ...body, externalReference: JSON.stringify({ 公开背景: notes }) } : body;
  }
  throw Error("技能操作无效");
}
module.exports = { terms, openSkills, skillBinding, catalog, load, versionRef, register, IDLE_DAYS, ARCHIVE_DAYS };
