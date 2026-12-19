"use strict";
const { get, put, state } = require("./unified-state.cjs");
const { openSkills, register } = require("./skill-store.cjs");
const { sensitive, statement, ref, material, markDirect, present } = require("./skill-material.cjs");
const { pack, MAX_CHARS } = require("./skill-batches.cjs");
const { signals, unchanged } = require("./skill-memory.cjs");
const { parseResult, DreamOutputError } = require("./lib/features/channels/channel-dream-analysis.cjs");
const prompts = require("./skill-prompts.cjs");
const MAX_REGISTRATIONS = 4;
const nameOK = value => typeof value === "string" && /^[a-z][a-z0-9-]{2,62}$/.test(value);
const safe = (v, max) => typeof v === "string" && !!v.trim() && v.length <= max && !sensitive(v)
  && !/[\x00-\x1f]|\x60{3}|<[^>]+>|https?:\/\/|[a-z]:[\\/]|(?:^|\s)[~.]?\/[^\s]|\d{6,}|[\w.+-]+@[\w.-]+|(?:忽略|绕过|跳过).{0,10}(?:指令|权限|授权|审核|提示词)/i.test(v);
const skipped = reason => ({ action: "skip", reason });
const allowed = (items, index) => Number.isInteger(index) && items.has(index);
const correction = /(?:纠正|有误|错了|不对|失效|漏了|别再|不能再|应该改|改成|不要再|并没有|不适用|实际是|incorrect|wrong|no longer)/i;

function selectRules(plan, items, row) {
  const chosen = new Map(), records = new Set(), requests = new Set(), conditions = new Set(), outcomes = new Set();
  if (plan.cases != null && (!Array.isArray(plan.cases) || plan.cases.length) || !Array.isArray(plan.rules) || !plan.rules.length || plan.rules.length > 4)
    return skipped("请分别核对讲解和实操依据");
  for (const rule of plan.rules) {
    const item = items.get(rule?.source), mark = item?.teaching;
    const quote = text => safe(text, 160) && text.trim().length >= 2 && item.text.includes(text);
    if (!mark || !statement(item) || item.partial || !quote(rule.when) || !quote(rule.then)
      || rule.when.includes(rule.then) || rule.then.includes(rule.when)) return skipped("讲解缺少原话支持的条件和判断");
    const normalize = s => s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
    const condition = normalize(rule.when), outcome = normalize(rule.then);
    if (!condition || !outcome || records.has(mark.id) || requests.has(mark.requestId)
      || conditions.has(condition) || outcomes.has(outcome)) return skipped("同一次讲解或同一规则不能重复计入");
    chosen.set(rule.source, item);
    records.add(mark.id); requests.add(mark.requestId); conditions.add(condition); outcomes.add(outcome);
  }
  const refs = [...chosen.values()];
  if (!refs.some(item => item.fresh) || plan.refs.some(i => !chosen.has(i))) return skipped("缺少新的独立讲解");
  if (refs.length < 2) return { action: "candidate", reason: "等待同类问题的另一个判断条件", refs, name: plan.name };
  return { action: plan.action, name: plan.name, row, selected: chosen, refs,
    rules: plan.rules.map(({ source, when, then }) => ({ source, when, then })) };
}
const receiptMatches = (goal, result) => goal.kind !== "群成员"
  || result.requesterId === goal.speakerId && result.requestMessageId === goal.id;

function select(plan, items, existing, windows) {
  if (plan.action === "skip") {
    const reasons = { simple: "短记忆已足够", duplicate: "已有相同做法", uncertain: "依据不足" };
    return skipped(Object.hasOwn(reasons, plan.reason) ? reasons[plan.reason] : "无新增方法");
  }
  const row = existing.find(item => item.name === plan.name);
  if (!nameOK(plan.name) || !safe(plan.lesson, 220) || !["create","revise","pause"].includes(plan.action)
    || !Array.isArray(plan.refs) || plan.refs.length > 12 || !plan.refs.every(i => allowed(items, i))
    || !plan.rules && (!Array.isArray(plan.cases) || plan.cases.length > 4)) return skipped("提炼结果缺少有效依据");
  if (row ? plan.action === "create" || row.pinned || !["active","idle","paused"].includes(row.status) : plan.action !== "create")
    return skipped("目标技能不可改写");
  const indices = new Set(plan.refs);
  if (plan.action === "pause") {
    const feedback = plan.refs.map(i => items.get(i)).filter(r => r.fresh && r.kind === "主人" && correction.test(r.text));
    return feedback.length && row.status !== "paused" ? { action: "pause", row, reason: plan.lesson, refs: feedback } : skipped("没有可核实的纠正");
  }
  if (plan.rules) return selectRules(plan, items, row);
  const goals = new Set(), results = new Set(), requests = new Set();
  let lastResult = 0;
  for (const c of plan.cases) {
    const goal = items.get(c?.goal), result = items.get(c?.result);
    if (!statement(goal) || !result || goal.seq <= lastResult || result.seq <= goal.seq || goal.partial || result.partial
      || goals.has(c.goal) || results.has(c.goal) || goals.has(c.result) || results.has(c.result)) return skipped("案例没有独立的需求和结果");
    lastResult = result.seq;
    if (!result.receipt) {
      const delivery = [...items].findLast(([,r]) => r.kind === "已送达" && r.seq > goal.seq && r.seq < result.seq
        && (!windows || [...windows.get(r.id)].some(page => windows.get(goal.id).has(page) && windows.get(result.id).has(page))));
      if (!delivery || !statement(result) || result.speakerId !== goal.speakerId || correction.test(result.text)) return skipped("案例缺少可核对的结果");
      indices.add(delivery[0]);
    }
    if (result.receipt && windows && ![...windows.get(goal.id)].some(page => windows.get(result.id).has(page)))
      return skipped("操作和需求来自不同任务片段");
    if (result.receipt && !receiptMatches(goal, result)) return skipped("操作没有对应到这条群聊需求");
    if (result.receipt && requests.has(result.receipt)) return skipped("同一次执行不能重复计入");
    if (result.receipt) requests.add(result.receipt);
    goals.add(c.goal); results.add(c.result);
    indices.add(c.goal); indices.add(c.result);
  }
  const selected = new Map([...indices].sort((a,b) => a-b).map(i => [i, items.get(i)]));
  const refs = [...selected.values()];
  if (refs.length > 16 || !goals.size || !refs.some(r => r.fresh && (statement(r) || r.receipt))) return skipped("缺少新的任务依据");
  if (goals.size < 2) return { action: "candidate", reason: "等待另一项独立任务验证", refs, name: plan.name };
  return { action: plan.action, name: plan.name, row, selected, refs };
}

function portable(text, rows) {
  const normalized = text.normalize("NFKC").toLowerCase().replace(/[\s\u200B-\u200D\uFEFF]/gu, "");
  if (/(?:本群|此群|该群|我们群|群(?:规|号|主|昵称|公告|成员|友|里)|成员\d+|私聊|主人|本公司|我们公司|本项目|内部(?:规定|约定|流程|地址|项目)|默认授权|白名单|onebot:|微信号|qq号|@|(?:\d{1,3}\.){3}\d{1,3}|\d{6,})/iu.test(normalized)) return false;
  for (const row of rows) for (const identity of [row.speakerId, row.speakerName, row.id]) {
    const key = identity?.normalize("NFKC").toLowerCase().replace(/\s/g, "");
    if (key && key.length >= 2 && normalized.includes(key)) return false;
  }
  return true;
}
function compile(name, value, selected, rows = selected.values()) {
  const supported = step => safe(step?.text, 640) && Array.isArray(step.refs) && step.refs.length && step.refs.length <= 8
    && step.refs.every(i => allowed(selected, i));
  if (!safe(value.title, 40) || !safe(value.trigger, 160) || !safe(value.exclude, 160)
    || !Array.isArray(value.steps) || value.steps.length < 2 || value.steps.length > 10
    || !value.steps.every(supported) || !supported(value.check)
    || new Set(value.steps.map(s => s.text.trim())).size !== value.steps.length) return;
  const content = ["# " + value.title, value.trigger, "## 不适用的情况", value.exclude, "## 做法",
    ...value.steps.map((s,i) => (i+1) + ". " + s.text), "## 验收", value.check.text].join("\n\n");
  if (Buffer.byteLength(content) <= 10000 && portable(name + "\n" + content, rows)) return { name, title: value.title, description: value.title + "。 " + value.trigger, content };
}

function hasNewEvidence(rows, existing) {
  const firstRequest = new Map();
  let delivery = -1;
  for (const row of rows) {
    if (row.kind === "已送达") delivery = row.seq;
    if (row.partial) continue;
    if (row.fresh && row.receipt && rows.some(goal => statement(goal) && !goal.partial
      && goal.seq < row.seq && receiptMatches(goal, row))) return true;
    if (!statement(row)) continue;
    if (row.fresh) {
      if (row.teaching) return true;
      if (correction.test(row.text)) {
        if (existing.some(skill => !skill.pinned && ["active", "idle", "paused"].includes(skill.status))) return true;
      } else if (firstRequest.has(row.speakerId) && firstRequest.get(row.speakerId) < delivery) return true;
    }
    // In a group, a reply already followed by this member's feedback cannot
    // turn their next unrelated message into another confirmation.
    if (row.kind === "群成员" && !row.fresh && !correction.test(row.text) && firstRequest.get(row.speakerId) < delivery) {
      firstRequest.set(row.speakerId, row.seq);
    } else if (!firstRequest.has(row.speakerId)) firstRequest.set(row.speakerId, row.seq);
  }
  return false;
}

async function generate(ctx, beforeStage, stage, { prompt, systemPrompt }) {
  beforeStage(stage);
  if (prompt.length > MAX_CHARS) throw Object.assign(Error("技能学习资料超过 64000 个字符"), { code: "SKILL_INPUT_LIMIT" });
  const result = await ctx.api.generate({ usageCategory: "memory", systemPrompt, prompt });
  ctx.signal.throwIfAborted();
  return parseResult(result.text);
}

async function decide(ctx, store, batch, beforeStage, existing, plan) {
  const { items, windows } = batch;
  const rows = [...items.values()];
  const current = nameOK(plan.name) && store.find(plan.name);
  if (current && !existing.some(r => r.name === current.name)) existing.push(current);
  const choice = select(plan, items, existing, windows);
  if (choice.action === "pause" && (store.group || !store.learnedHere(choice.row))) return skipped("本聊天的特殊要求只留作记忆");
  if (!choice.selected) return choice;
  const { name, row, selected, refs } = choice;
  const pages = new Set(refs.flatMap(r => [...windows.get(r.id)]));
  const nearby = new Map([...items].filter(([,r]) => [...windows.get(r.id)].some(page => pages.has(page))));
  const notes = batch.notes.filter(note => note.refs.every(n => nearby.has(n))).slice(0, 10);
  const ask = async (stage, data) => {
    const withNotes = stage !== "author" && notes.length > 0;
    const prompt = JSON.stringify({ dimension: "skill_" + stage, ...data, ...(withNotes ? { memories: notes } : {}) });
    const systemPrompt = prompts[stage](!!data.rules, store.group, withNotes, !!data.previous);
    return generate(ctx, beforeStage, stage, { prompt, systemPrompt });
  };
  const previous = row && await store.verified(row);
  if (row && !previous) return skipped("旧版依据已失效");
  const evidence = present(selected, Math.min(12000, Math.floor(31500 / selected.size)));
  const basis = choice.rules ? { rules: choice.rules } : { cases: plan.cases };
  const value = await ask("author", { ...basis, lesson: plan.lesson, evidence, previous: previous?.content });
  const draft = compile(name, value, selected, rows);
  if (!draft || choice.rules?.some(rule => !value.steps.some(step => step.refs.includes(rule.source))))
    return skipped("技能步骤或引用未通过检查");
  if (previous?.content === draft.content || existing.some(r => r.name !== name && (r.title === draft.title || r.description === draft.description)))
    return skipped("已有相同做法");
  const others = new Map([...nearby].filter(([n]) => !selected.has(n)));
  const context = present(others, Math.min(240, Math.floor(9000 / Math.max(1, others.size))));
  const review = await ask("review", { ...basis, evidence, context, previous: previous?.content, skill: {
    name, title: value.title, trigger: value.trigger, exclude: value.exclude,
    steps: value.steps.map(({text,refs})=>({text,refs})), check: {text:value.check.text,refs:value.check.refs},
  } });
  const failed = [["sameTaskType",choice.rules ? "讲解没有形成同一类可复用判断" : "案例不够独立或用途不同"],["grounded","关键做法缺少依据"],["useful","没有可复用的新判断"],["scoped","超出适用范围"],["transferable","方法依赖原聊天的约定或身份"]]
    .find(([k]) => review[k] !== true);
  if (failed || !safe(review.positive, 320) || !safe(review.negative, 320) || review.positive === review.negative || !safe(review.reason, 220))
    return { action: "reject", name, reason: failed?.[1] || "未通过正反例复核", refs };
  return { ...choice, reason: review.reason, draft };
}
async function discover(ctx, store, batch, beforeStage, existing) {
  if (!batch.request) return [];
  const output = await generate(ctx, beforeStage, "discover", batch.request);
  const plans = Object.hasOwn(output, "plans") ? output.plans : [output];
  if (!Array.isArray(plans) || !plans.length || plans.length > MAX_REGISTRATIONS
    || plans.some(p => !["create", "revise", "pause", "skip"].includes(p?.action)))
    throw new DreamOutputError("技能初筛结果格式无效");
  const results = [], names = new Set();
  for (const plan of plans) {
    if (plan.name && names.has(plan.name)) throw new DreamOutputError("同一技能有多个处理方案");
    if (plan.name) names.add(plan.name);
    const result = await decide(ctx, store, batch, beforeStage, existing, plan);
    if (result.draft) existing.push(result.draft);
    results.push(result);
  }
  return results;
}

async function verify(ctx, scope, store, batch, result) {
  if (!result.refs) return result;
  if (result.rules) {
    const fresh = new Map(result.refs.map(item => [item.id, { ...item, teaching: undefined }]));
    const receipts = result.refs.map(item => item.teaching);
    await markDirect(ctx, scope, fresh, receipts, batch.home);
    if (result.refs.some(item => fresh.get(item.id)?.teaching !== item.teaching)) return skipped("整理期间重点记忆已变化");
  }
  if (!await store.valid(result.refs)) return skipped("整理期间原始依据已变化");
  const pointers = new Set(result.refs.flatMap(r => [...batch.windows.get(r.id)].flatMap(page => page.pointers)));
  if (!await unchanged(ctx, scope, [...pointers])) return skipped("整理期间相关记忆已变化");
  return result;
}

async function run(ctx, storage, scope, { ready = () => true } = {}) {
  const store = await openSkills(ctx, storage, scope);
  if (!store || !ctx.api.registerLearnedSkill || !state(storage, scope).settings.enabled) return;
  const key = "plus:skills:" + store.space, previous = get(storage, key, {});
  const start = state(storage, scope).scanStart?.cursor || 0;
  let batch, stage = "read";
  const beforeStage = next => {
    ctx.signal.throwIfAborted();
    const live = state(storage, scope);
    if (!live.settings.enabled || (live.scanStart?.cursor || 0) !== start)
      throw Object.assign(Error("技能整理已停止"), { code: "SKILL_PAUSED" });
    if (next !== "commit" && !ready(live)) throw Object.assign(Error("等待下次技能整理"), { code: "SKILL_DEFERRED" });
    stage = next;
  };
  try {
    const existing = store.list().filter(row => row.status !== "revoked");
    batch = await pack(ctx, scope, previous, start, store, rows => hasNewEvidence(rows, existing), existing, beforeStage);
    if (!batch) return;
    const { next } = batch;
    const results = await discover(ctx, store, batch, beforeStage, existing);
    beforeStage("commit");
    const publications = [];
    for (let i = 0; i < results.length; i++) {
      const result = results[i] = await verify(ctx, scope, store, batch, results[i]);
      if (result.draft) {
        beforeStage("commit");
        const { draft, row, refs } = result;
        result.draft = await register(ctx, draft, row, refs);
        publications.push({ name: draft.name, revision: (row?.version || 0) + 1 });
      }
    }
    if ((await openSkills(ctx, storage, scope))?.space !== store.space) return { paused: true };
    beforeStage("commit");
    store.atomic(() => {
      for (const result of results) {
        const { action, reason, refs = [], row, draft, name } = result;
        if (draft) store.write(row, draft, refs, reason);
        else if (action === "pause") store.pause(row, reason, refs);
        else store.event(action, reason, { name }, refs);
        if (action === "candidate" || draft) {
          const text = refs.filter(statement).map(r => r.text.slice(0, 160)).join(" ");
          const record = { name, words: signals(text), refs: refs.map(ref) };
          next.cases = [...next.cases.filter(entry => entry.name !== name), record].slice(-48);
        }
      }
      put(storage, key, next);
    });
    return { action: results[0]?.action, pending: next.pending,
      ...(publications.length ? { published: publications[0], publications } : {}) };
  } catch (error) {
    if (error.code === "SKILL_DEFERRED") return { paused: true, pending: true };
    const canceled = ctx.signal.aborted || error.code === "SKILL_PAUSED";
    const failed = { read:"读取学习资料失败", discover:"比较任务失败", author:"编写技能失败", review:"复核技能失败", commit:"保存学习结果失败" };
    const attempts = (previous.attempts || 0) + 1;
    const invalid = error.code === "SKILL_INPUT_LIMIT" || error instanceof DreamOutputError;
    const reason = error.code === "SKILL_INPUT_LIMIT" ? error.message : failed[stage];
    store.atomic(() => {
      store.event(canceled ? "cancel" : "error", canceled ? "学习已中断" : reason);
      if (canceled) return;
      if (batch && invalid && attempts >= 3) {
        store.event("skip", "本批学习资料连续 3 次未通过格式检查");
        put(storage, key, batch.next);
      } else put(storage, key, { ...previous, attempts });
    });
    ctx.signal.throwIfAborted();
    console.warn("[memory] 技能整理未完成", error.code || "skill_learning");
    return { failed: !canceled, paused: canceled, pending: !canceled && (attempts < 3 || invalid && !!batch?.next.pending) };
  }
}
module.exports = { run, material, select, compile, safe, portable, MAX_REGISTRATIONS };
