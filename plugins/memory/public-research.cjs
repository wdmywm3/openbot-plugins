"use strict";
const { state, get, put, hash } = require("./unified-state.cjs");
const { openSkills } = require("./skill-store.cjs");
const { active, open, spaceFor, DAY } = require("./research-store.cjs");
const { clean, select, ask, search, assess } = require("./research-evidence.cjs");
const SKILL_STATES = new Set(["active", "idle"]);

const { localKnowledge: eligible } = require("./unified-material-policy.cjs");
async function candidates(ctx, storage, scope, store, skills) {
  const cursorKey = "plus:public-page:" + store.space;
  const prior = get(storage, cursorKey, {});
  const list = [];
  if (skills) {
    let rows = skills.list(prior.skills || 0, 8);
    if (!rows.length && prior.skills) { rows = skills.list(0, 8); prior.skills = 0; }
    prior.skills = rows.length < 8 ? 0 : (prior.skills || 0) + rows.length;
    for (const row of rows) {
      const item = { id: row.name, revision: row.version, kind: "skill" };
      if (SKILL_STATES.has(row.status) && skills.learnedHere(row) && !store.read(item)) {
        const body = skills.version(row)?.content;
        if (clean(body)) list.push({ ...item, text: body.slice(0, 2000) });
      }
    }
  }
  const spaces = await ctx.api.memorySpace({ action: "list", chatId: scope.chatId });
  const home = spaces.spaces?.find(s => s.kind === "chat" && s.ownerId === scope.chatId)?.id;
  if (home) {
    const query = { action: "search", chatId: scope.chatId, spaceId: home, mode: "current", excludeCategory: "profile", limit: 24 };
    const first = await ctx.api.memory(query);
    const page = prior.offset && first.nextOffset != null
      ? await ctx.api.memory({ ...query, snapshot: first.snapshot, at: first.at, offset: prior.offset }) : first;
    prior.offset = page.nextOffset ?? 0;
    for (const item of page.items || []) {
      if (eligible(item, home) && !store.read(item) && clean(item.preview) && item.preview.length >= 12)
        list.push({ id: item.id, revision: item.revision, kind: item.kind, home, text: item.preview, direct: !!item.direct });
    }
  }
  put(storage, cursorKey, prior);
  return list.sort((a,b) => Number(!!b.direct) - Number(!!a.direct));
}
const describe = rows => rows.map(({ kind, text, direct }, i) => ({ n: i + 1, kind, text, ...(direct ? { direct: true } : {}) }));
async function current(ctx, storage, scope, store, skills, items, deep = false) {
  ctx.signal.throwIfAborted();
  if (!active(storage, scope) || deep && state(storage, scope).settings.research !== "auto"
    || spaceFor(scope, await ctx.api.getCapabilities()) !== store.space) return false;
  for (const item of items) {
    if (item.kind === "skill") {
      const row = skills?.find(item.id);
      if (!row || row.version !== item.revision || !SKILL_STATES.has(row.status) || !skills.learnedHere(row) || !await skills.verified(row)) return false;
    } else {
      const record = (await ctx.api.memory({ action: "read", mode: "current", chatId: scope.chatId, id: item.id, limit: 6000 })).item;
      if (!eligible(record, item.home) || record.id !== item.id || record.revision !== item.revision
        || record.nextOffset != null || !clean(record.content) || record.sources?.some(s => s.chatId !== scope.chatId)
        || record.sourceDetails?.some(s => s.state !== "current")) return false;
      item.text = record.content;
    }
  }
  ctx.signal.throwIfAborted();
  return true;
}

async function run(ctx, storage, scope, manual = false) {
  if (!ctx.api.runAgent || !ctx.api.generate || !ctx.api.memorySpace || !ctx.api.getCapabilities || !active(storage, scope)) return;
  let store, stage = "select", topic = "";
  try {
    const caps = await ctx.api.getCapabilities();
    if (!caps.features?.agentReadPlans) return;
    store = await open(ctx, storage, scope, caps);
    if (!store) return;
    const stop = (status, info) => { store.log(stage, status, topic, info); return { stage, status }; };
    const key = "plus:public-scan:" + store.space, previous = get(storage, key, {});
    if (!manual && previous.at > Date.now() - DAY / 4) return;
    const blocked = store.limit("search");
    if (blocked) {
      put(storage, key, { at: Date.now() });
      return stop(blocked);
    }
    const skills = await openSkills(ctx, storage, scope);
    const list = await candidates(ctx, storage, scope, store, skills);
    const fingerprint = hash(JSON.stringify(list.map(item => [item.id, item.revision])));
    if (!manual && fingerprint === previous.done && previous.at > Date.now() - DAY) return;
    put(storage, key, { at: Date.now(), done: fingerprint });
    if (!list.length) return;
    const proposal = await ask(ctx, "select", { records: describe(list) });
    if (!proposal?.items?.length) return stop("not_needed");
    const plan = select(proposal, list);
    if (!plan || !await current(ctx, storage, scope, store, skills, plan.selected)) return stop("excluded");
    if ((await ask(ctx, "privacy", { terms: proposal.terms })).public !== true) return stop("private");
    topic = plan.topic;
    stage = "search";
    if (!await current(ctx, storage, scope, store, skills, plan.selected)) return stop("changed");
    const skip = store.reserveOrReason(stage, topic, plan.selected);
    if (skip) return stop(skip);
    const ordinary = await search(ctx, scope, plan);
    let decision = await assess(ctx, plan, ordinary);
    if (decision.status === "gap") {
      store.log(stage, "gap", topic, { sources: decision.sources, gap: decision.gap, question: decision.question });
      if (state(storage, scope).settings.research !== "auto") return { stage, status: "gap" };
      stage = "deep";
      if (!await current(ctx, storage, scope, store, skills, plan.selected, true)) return stop("changed");
      const blocked = store.reserveOrReason(stage, topic, plan.selected);
      if (blocked) return stop(blocked);
      const extra = await search(ctx, scope, plan, decision);
      const added = extra.filter(s => !ordinary.some(o => o.url === s.url || o.quote === s.quote));
      if (!added.length) return stop("no_evidence");
      decision = await assess(ctx, plan, [...ordinary, ...added], decision.question);
      if (decision.status === "ready" && !decision.sources.some(s => added.includes(s))) return stop("insufficient");
    }
    if (decision.status !== "ready") return stop(decision.status);
    const { finding, sources } = decision;
    if (!await current(ctx, storage, scope, store, skills, plan.selected, stage === "deep")) return stop("changed");
    const alignment = await ask(ctx, "align", { records: describe(plan.selected), publicContext: { topic, finding, sources } });
    if (alignment.grounded !== true) return stop("insufficient", { sources });
    if (alignment.conflict !== false || alignment.useful !== true) return stop(alignment.conflict === true ? "conflict" : "irrelevant", { sources });
    if (!await current(ctx, storage, scope, store, skills, plan.selected, stage === "deep")) return stop("changed");
    store.save(stage, plan.selected, { topic, finding, sources, checkedAt: Date.now(),
      freshness: ["event","versions"].includes(plan.angle) ? "short" : "normal" });
    return { stage, status: "accepted" };
  } catch (error) {
    const status = ctx.signal.aborted ? "cancel" : "error";
    const code = String(error.code || error.name || "RESEARCH_FAILED").slice(0, 80);
    const message = String(error.message || "").slice(0, 180);
    store?.log(stage, status, topic, { code, message: clean(message) ? message : "" });
    ctx.signal.throwIfAborted();
    return { stage, status, code };
  }
}
module.exports = { run };
