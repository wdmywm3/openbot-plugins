"use strict";
const { state, get, put, hash } = require("./unified-state.cjs");
const { openSkills, skillBinding } = require("./skill-store.cjs");
const { active, open, spaceFor, DAY } = require("./research-store.cjs");
const { clean, select, ask, search, assess } = require("./research-evidence.cjs");
const edits = require("./research-edits.cjs");
const prompts = require("./research-prompts.cjs");
const SKILL_STATES = new Set(["active", "idle"]);

const { localKnowledge: eligible } = require("./unified-material-policy.cjs");
function skillCandidate(row, skills, store, focused = false) {
  if (!row || !SKILL_STATES.has(row.status) || !skills.learnedHere(row)) return;
  const item = { id: row.name, revision: row.version, kind: "skill" };
  if (store.read(item)) return;
  const body = skills.version(row)?.content;
  if (clean(body)) return { ...item, text: focused ? body : body.slice(0, 2000), pinned: !!row.pinned };
}
async function candidates(ctx, storage, scope, store, skills, focus) {
  if (focus) {
    const row = skills?.find(focus.name);
    const latest = row?.version === focus.revision && !row.pinned && skillCandidate(row, skills, store, true);
    return latest ? [latest] : [];
  }
  const cursorKey = "plus:public-page:" + store.space;
  const prior = get(storage, cursorKey, {});
  const list = [];
  if (skills) {
    let rows = skills.list(prior.skills || 0, 8);
    if (!rows.length && prior.skills) { rows = skills.list(0, 8); prior.skills = 0; }
    prior.skills = rows.length < 8 ? 0 : (prior.skills || 0) + rows.length;
    for (const row of rows) {
      const item = skillCandidate(row, skills, store);
      if (item) list.push(item);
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
  const priority = item => item.kind === "skill" && !item.pinned ? 2 : item.direct ? 1 : 0;
  return list.sort((a, b) => priority(b) - priority(a));
}
const describe = rows => rows.map(({ kind, text, direct }, i) => ({ n: i + 1, kind, text, ...(direct ? { direct: true } : {}) }));
async function current(ctx, storage, scope, store, skills, items, deep = false) {
  ctx.signal.throwIfAborted();
  if (!active(storage, scope) || deep && state(storage, scope).settings.research !== "auto") return false;
  const caps = await ctx.api.getCapabilities();
  if (!caps.features?.agentReadPlans || spaceFor(scope, caps) !== store.space
    || items.some(item => item.kind === "skill") && !skillBinding(storage, scope, caps)) return false;
  for (const item of items) {
    if (item.kind === "skill") {
      const row = skills?.find(item.id);
      if (!row || row.version !== item.revision || !SKILL_STATES.has(row.status) || !skills.learnedHere(row)) return false;
      const body = await skills.verified(row);
      if (!body || !clean(body.content)) return false;
      item.row = row;
      item.text = body.content;
    } else {
      const record = (await ctx.api.memory({ action: "read", mode: "current", chatId: scope.chatId, id: item.id, limit: 6000 })).item;
      if (!eligible(record, item.home) || record.id !== item.id || record.revision !== item.revision
        || record.nextOffset != null || !clean(record.content) || record.sources?.some(s => s.chatId !== scope.chatId)
        || record.sourceDetails?.some(s => s.state !== "current")) return false;
      item.row = record;
      item.text = record.content;
    }
  }
  ctx.signal.throwIfAborted();
  return active(storage, scope) && (!deep || state(storage, scope).settings.research === "auto");
}

async function run(ctx, storage, scope, manual = false, focus, canContinue = () => true) {
  if (!ctx.api.runAgent || !ctx.api.generate || !focus && !ctx.api.memorySpace || !ctx.api.getCapabilities || !active(storage, scope)) return;
  let store, stage = "select", topic = "";
  try {
    const caps = await ctx.api.getCapabilities();
    if (!caps.features?.agentReadPlans) return;
    store = await open(ctx, storage, scope, caps);
    if (!store) return;
    const stop = (status, info) => { store.log(stage, status, topic, info); return { stage, status }; };
    const key = "plus:public-scan:" + store.space, previous = get(storage, key, {});
    if (!focus && !manual && previous.at > Date.now() - DAY / 4) return;
    const blocked = store.limit("search");
    if (blocked) {
      if (!focus) put(storage, key, { at: Date.now() });
      return stop(blocked);
    }
    const skills = await openSkills(ctx, storage, scope, caps);
    const list = await candidates(ctx, storage, scope, store, skills, focus);
    const fingerprint = hash(JSON.stringify(list.map(item => [item.id, item.revision])));
    if (!focus && !manual && fingerprint === previous.done && previous.at > Date.now() - DAY) return;
    if (!focus) put(storage, key, { at: Date.now(), done: fingerprint });
    if (!list.length || !canContinue()) return;
    const proposal = await ask(ctx, "select", { records: describe(list) });
    if (!proposal?.items?.length) return stop("not_needed");
    const plan = select(proposal, list);
    if (!plan || !await current(ctx, storage, scope, store, skills, plan.selected)) return stop("excluded");
    if (!canContinue()) return;
    if ((await ask(ctx, "privacy", { terms: proposal.terms })).public !== true) return stop("private");
    topic = plan.topic;
    stage = "search";
    if (!await current(ctx, storage, scope, store, skills, plan.selected)) return stop("changed");
    if (!canContinue()) return;
    const skip = store.reserveOrReason(stage, topic, plan.selected);
    if (skip) return stop(skip);
    const ordinary = await search(ctx, scope, plan);
    if (!canContinue()) return;
    let decision = await assess(ctx, plan, ordinary);
    const temporary = ["event", "versions"].includes(plan.angle) || ["versions", "timeline"].includes(decision.gap);
    if (decision.status === "gap") {
      store.log(stage, "gap", topic, { sources: decision.sources, gap: decision.gap, question: decision.question });
      if (state(storage, scope).settings.research !== "auto") return { stage, status: "gap" };
      stage = "deep";
      if (!await current(ctx, storage, scope, store, skills, plan.selected, true)) return stop("changed");
      if (!canContinue()) return;
      const blocked = store.reserveOrReason(stage, topic, plan.selected);
      if (blocked) return stop(blocked);
      const extra = await search(ctx, scope, plan, decision);
      if (!canContinue()) return;
      const added = extra.filter(s => !ordinary.some(o => o.url === s.url || o.quote === s.quote));
      if (!added.length) return stop("no_evidence");
      decision = await assess(ctx, plan, [...ordinary, ...added], decision.question);
      if (decision.status === "ready" && !decision.sources.some(s => added.includes(s))) return stop("insufficient");
    }
    if (decision.status !== "ready") return stop(decision.status);
    const { finding, sources } = decision;
    const live = () => current(ctx, storage, scope, store, skills, plan.selected, stage === "deep");
    if (!await live()) return stop("changed");
    if (!canContinue()) return;
    const publicContext = { topic, finding, sources };
    const records = describe(plan.selected).map((record, i) => {
      const item = plan.selected[i];
      if (temporary || !edits.editable(ctx, scope, item)) return record;
      return { ...record, editable: true, ...(item.row.conditions?.length ? { conditions: item.row.conditions } : {}) };
    });
    // Derive the wording before the model sees any local record. Alignment
    // may select a public sentence but cannot write new text into a skill.
    const sentences = finding.split(/。|\.\s+(?=[^\d])/u).map(s => s.trim().replace(/\.$/u, "")).filter(Boolean);
    const editable = records.some(r => r.editable) && sentences.length > 0 && sentences.length <= 3;
    const alignment = await ask(ctx, "align", { records, publicContext: editable ? { topic, sentences, sources } : publicContext }, prompts.align(editable));
    if (alignment.grounded !== true) return stop("insufficient", { sources });
    if (alignment.conflict !== false || alignment.useful !== true) return stop(alignment.conflict === true ? "conflict" : "irrelevant", { sources });
    if (!await live()) return stop("changed");
    const versions = new Map(plan.selected.map(item => [item, item.revision]));
    const written = item => versions.get(item) !== item.revision;
    function finish(items) {
      const revised = {};
      for (const item of items.filter(written)) {
        const key = item.kind === "skill" ? "skills" : "memories";
        revised[key] = (revised[key] || 0) + 1;
        if (sentences.length === 1) item.integrated = true;
      }
      store.save(stage, items, { ...publicContext, checkedAt: Date.now(),
        freshness: temporary ? "short" : "normal" }, revised);
      return { stage, status: "accepted", ...revised };
    }
    // Skill versions and host memory batches commit independently. A race
    // with a later target must not hide a revision that already succeeded.
    function changed() {
      const committed = plan.selected.filter(written);
      if (!committed.length) return stop("changed");
      store.log("edit", "changed", topic);
      return finish(committed);
    }
    try {
      if (!canContinue()) return;
      const drafts = editable ? await edits.review(ctx, scope, skills, records, plan.selected, alignment.edits, { topic, sentences, sources }) : [];
      if (!drafts) return stop("conflict", { sources });
      if (editable && alignment.edits?.length && !await live()) return stop("changed");
      const ready = edit => edits.editable(ctx, scope, edit.item) && edit.before === edit.item.text;
      for (const edit of drafts.filter(d => d.item.kind === "skill")) {
        if (ready(edit) && !await edits.reviseSkill(ctx, skills, edit, live)) return changed();
      }
      const memories = drafts.filter(d => d.item.kind !== "skill" && ready(d));
      if (memories.length) await edits.reviseMemories(ctx, storage, scope, memories, manual);
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (["MEMORY_CONFLICT", "MEMORY_NOT_FOUND", "MEMORY_SOURCE", "MEMORY_FORGOTTEN_SOURCE"].includes(error.code) || !await live()) return changed();
      store.log("edit", "error", topic, failure(error));
    }
    return finish(plan.selected);
  } catch (error) {
    const status = ctx.signal.aborted ? "cancel" : "error";
    const detail = failure(error);
    store?.log(stage, status, topic, detail);
    ctx.signal.throwIfAborted();
    return { stage, status, code: detail.code };
  }
}
function failure(error) {
  const code = String(error.code || error.name || "RESEARCH_FAILED").slice(0, 80);
  const message = String(error.message || "").slice(0, 180);
  return { code, message: clean(message) ? message : "" };
}
module.exports = { run };
