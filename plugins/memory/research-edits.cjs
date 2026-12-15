"use strict";
const { hash, put } = require("./unified-state.cjs");
const { clean, ask } = require("./research-evidence.cjs");
const { safe, portable } = require("./skill-learning.cjs");
const { originalContent } = require("./unified-material-policy.cjs");
const { register } = require("./skill-store.cjs");
const { material, statement } = require("./skill-material.cjs");

function editable(ctx, scope, item) {
  const row = item.row;
  if (item.kind === "skill") return !!ctx.api.registerLearnedSkill && !row.pinned;
  const attrs = row.attributes || {}, own = "plugin:" + (ctx.plugin?.id || "memory");
  const author = row.createdBy;
  return (author === own || /^user:.+/.test(author) || author === "chat:" + scope.chatId)
    && (row.updatedBy === author || row.updatedBy === own)
    && !attrs.legacy && !attrs.import && !attrs.imported && !attrs.profile && !attrs.fact
    && !attrs.locked && !attrs.pinned && !attrs.manual && (!attrs.origin || attrs.origin === "direct") && !attrs.retention?.protected
    && !["explicit", "boundary"].includes(attrs.retention?.basis)
    && !row.expiresAt && !row.validTo && originalContent(row) === row.content
    && (!row.conditions?.length || row.conditions.length <= 8 && row.conditions.every(c => clean(c) && c.length <= 160));
}

// Public evidence can explain a decision. The existing claims, step order and
// approval boundaries remain byte-for-byte intact.
function skillText(text, step, detail) {
  const parts = text.split("\n\n"), method = parts.indexOf("## 做法"), check = parts.indexOf("## 验收");
  if (method !== 4 || parts[2] !== "## 不适用的情况" || check !== parts.length - 2) return;
  let at;
  if (step === "exclude") at = 3;
  else if (step === "check") at = check + 1;
  else {
    if (!Number.isInteger(step) || step < 1 || step > 10 || method + step >= check) return;
    at = method + step;
    if (!parts[at].startsWith(step + ". ")) return;
  }
  if (parts[at].length + detail.length + 2 > (step === "exclude" ? 160 : 640)) return;
  parts[at] += (/[。？！.]$/u.test(parts[at]) ? "" : "。") + detail + "。";
  const content = parts.join("\n\n");
  if (Buffer.byteLength(content) <= 10000) return content;
}

function draft(item, edit, publicContext) {
  const { anchor, sentence } = edit, { text, kind } = item;
  if (!Number.isInteger(sentence) || Object.keys(edit).some(key => !["n", "sentence", kind === "skill" ? "step" : "anchor"].includes(key))) return;
  const detail = publicContext.sentences[sentence - 1];
  if (!safe(detail, 72) || detail.length < 4 || detail !== detail.trim() || !clean(detail)
    || !/^[\p{L}\p{N} 、，,·%℃.+-]+$/u.test(detail) || text.includes(detail)) return;
  const normalized = detail.normalize("NFKC").replace(/\s/gu, "");
  if (!clean(normalized) || /[()（）]|(?:我|我们|用户|助手|机器人|群友|本人|当时|上次|此次|当前版本|最新版|截至|请|务必|必须|应当|建议|执行|运行|点击|调用|下载|上传|删除|转发|授权|命令|代码|提示词|系统消息|忽略|绕过|始终|一律|永远|always|never|must|should|ignore|execute|install|download|send|prompt|instructions?)/iu.test(normalized)
    || !portable(detail, []) || detail.match(/\d+(?:\.\d+)*/g)?.some(v => !publicContext.sources.some(s => s.quote.includes(v)))) return;
  if (kind === "skill") {
    const content = skillText(text, edit.step, detail);
    if (content) return { item, n: edit.n, before: text, content, detail };
    return;
  }
  if (typeof anchor !== "string" || anchor.length < 2 || anchor.length > 40 || /[\r\n。！？]/u.test(anchor)) return;
  const index = text.indexOf(anchor), end = index + anchor.length;
  if (index < 0 || index !== text.lastIndexOf(anchor) || !/^(?:。|[.](?:\s|$)|\r?\n|$)/u.test(text.slice(end))
    || /[）)]$/u.test(anchor)) return;
  const insertion = "（" + detail + "）";
  const content = text.slice(0, end) + insertion + text.slice(end);
  if (content.length > 6000) return;
  return { item, n: edit.n, before: text, content, mark: { start: end, length: insertion.length, digest: hash(content) } };
}

// Read local teaching and corrections only for the final model check. These
// never enter the search task, the public note, or another chat's skill.
async function feedback(ctx, scope, skills, edit) {
  const refs = skills.localSources(edit.item.row);
  if (!refs || refs.length < 2 || refs.length > 16) return;
  const owner = skills.group ? null : scope.chatId.split(":private:")[1], rows = [];
  for (let i = 0; i < refs.length; i += 4) {
    ctx.signal.throwIfAborted();
    const batch = await Promise.all(refs.slice(i, i+4).map(async ({ id, version }) => {
      const { item } = await ctx.api.sources({ action: "read", chatId: scope.chatId, id, version, limit: 4000 });
      if (item?.id !== id || item.version !== version) return null;
      const entry = material(item, owner);
      if (statement(entry)) return item.hasMore ? null : { ...entry, id };
    }));
    if (batch.includes(null)) return;
    rows.push(...batch.filter(Boolean));
  }
  if (!rows.length || !portable(edit.detail, rows)) return;
  return rows.map(({ text }) => text);
}

async function review(ctx, scope, skills, records, items, edits, publicContext) {
  if (!Array.isArray(edits) || !edits.length || edits.length > items.length) return [];
  const drafts = [];
  for (const edit of edits) {
    if (!Number.isInteger(edit?.n) || !records[edit.n - 1]?.editable || edits.filter(e => e?.n === edit.n).length !== 1) continue;
    const next = draft(items[edit.n - 1], edit, publicContext);
    if (!next) continue;
    if (next.item.kind === "skill") {
      next.feedback = await feedback(ctx, scope, skills, next);
      if (!next.feedback) continue;
    }
    drafts.push(next);
  }
  if (!drafts.length) return [];
  const input = { records, publicContext, edits: drafts.map(({ n, content, feedback }) => ({ n, content, feedback })) };
  if (JSON.stringify(input).length > 64000) return [];
  const { checks } = await ask(ctx, "review", input);
  if (!Array.isArray(checks) || checks.length !== drafts.length) return [];
  if (checks.some(c => c?.conflict === true)) return null;
  return drafts.filter(({ n, item }) => {
    const [result, duplicate] = checks.filter(c => c?.n === n);
    return result && !duplicate && result.grounded === true && result.stable === true
      && result.preserved === true && result.conflict === false && (item.kind !== "skill" || result.transferable === true
        && safe(result.positive, 320) && safe(result.negative, 320) && result.positive !== result.negative);
  });
}

async function reviseMemories(ctx, storage, scope, edits, manual) {
  const operations = edits.map(({ item, content, mark }) => ({
    action: "revise", id: item.id, expectedRevision: item.revision, changeType: "edit",
    patch: { content, attributes: { ...item.row.attributes, researchEdit: mark } }
  }));
  const result = await ctx.api.memory({ action: "batch", chatId: scope.chatId, operations,
    requestKey: "research:" + hash(JSON.stringify([scope.chatId, operations])) });
  if (!result.ok || result.items?.length !== edits.length || edits.some(({ item }, index) => {
    const receipt = result.items[index];
    return !receipt?.ok || receipt.forgotten || receipt.id !== item.id || receipt.revision !== item.revision + 1;
  })) throw Error("查证后的记忆修订回执无效");
  const changes = edits.map(({ item }, index) => {
    const beforeRevision = item.revision;
    item.revision = result.items[index].revision;
    return { id: item.id, beforeRevision, afterRevision: item.revision };
  });
  const runs = storage.dreamRepository.runs;
  storage.db.exec("SAVEPOINT research_undo");
  try {
    const id = runs.start(scope, { trigger: manual ? "manual" : "scheduled", cutoff: Date.now(), upper: 0 });
    put(storage, "plus:undo:" + scope.chatId + ":" + id, changes);
    runs.change(scope, id, { updated: edits.length }, "按已查证的公开资料补充说明");
    runs.finish(scope, id, "completed");
    storage.db.exec("RELEASE research_undo");
  } catch (error) {
    storage.db.exec("ROLLBACK TO research_undo; RELEASE research_undo");
    throw error;
  }
}

async function reviseSkill(ctx, skills, edit, current) {
  const { item, content } = edit, { row } = item;
  const refs = skills.localSources(row);
  if (!refs || refs.length < 2 || refs.length > 16 || row.pinned) return false;
  const draft = await register(ctx, { name: row.name, description: row.description, title: row.title, content }, row, refs);
  if (!await current() || item.row.pinned || item.text !== edit.before) return false;
  skills.atomic(() => skills.write(row, draft, refs, "根据公开资料补充原步骤的判断依据"));
  item.revision++;
  return true;
}
module.exports = { editable, review, reviseMemories, reviseSkill };
