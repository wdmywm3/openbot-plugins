"use strict";
const { close } = require("./storage.cjs");
const { current, get, put, state, save, defaults, saveDefaults, readMemory, catalog, hash } = require("./unified-state.cjs");
const { migrate } = require("./unified-migration.cjs");
const retrieval = require("./unified-retrieval.cjs"), dream = require("./unified-dream.cjs"), followups = require("./unified-followup.cjs");
const assessment = require("./unified-assessment.cjs");
const maintenance = require("./unified-maintenance.cjs");
const startupMemory = require("./unified-startup-memory.cjs");
const skills = require("./skill-store.cjs");
const skillLearning = require("./skill-learning.cjs");
const research = require("./public-research.cjs"), publicStore = require("./research-store.cjs");
const { normalizeDreamSettings, isPrivateDreamScope } = require("./lib/features/channels/channel-dream-settings.cjs");
const { styleText, validateStyle, nextRun } = require("./lib/features/channels/channel-dream-analysis.cjs");
const sourceRetrieval = require("./source-retrieval.cjs");
const scheduling = require("./unified-scheduling.cjs"), processing = new Map();
const checkpoints = require("./unified-checkpoints.cjs");
const forkOrganizer = require("./unified-fork-organizer.cjs");
const forkRetries = require("./unified-fork-retries.cjs");
const { runSummary } = require("./unified-run-counts.cjs");
const memberProof = require("./lib/features/channels/channel-member-memory-proof.cjs");
const demand = require("./unified-on-demand.cjs");
const dedup = require("./unified-candidates.cjs");
const INSTRUCTIONS = `用 recall 按对象和属性查记忆或主题，没找到所问细节时换个说法补查一次。用 memory 读写，本人明确说出持续适用、将来用得到且遗失代价高的事实时按记忆技能长期保存，临时变动不改常态。日常称呼和别名用成员资料工具维护。`;
const pageOffset = value => Math.max(0, Math.floor(Number(value) || 0));
function bytePage(rows, offset, limit, maximum, more = false) {
  const items = []; let bytes = 2;
  for (const item of rows.slice(0, limit)) {
    const cost = Buffer.byteLength(JSON.stringify(item)) + (items.length ? 1 : 0);
    if (bytes + cost > maximum) break;
    items.push(item); bytes += cost;
  }
  if (!items.length && rows.length) throw Error("记录过大，请单独读取详情");
  return { items, nextOffset: rows.length > items.length || more ? offset + items.length : null };
}
// The background profile review was removed. Close its unfinished runs once; stored observations stay untouched.
function retireProfileReview(storage, scope) {
  if (get(storage, "plus:profile-review-retired")) return;
  for (const row of storage.db.prepare("SELECT key,value_json FROM plugin_meta WHERE key LIKE 'plus:profile-plan:%'").all()) {
    const runId = JSON.parse(row.value_json)?.runId, chatId = row.key.slice("plus:profile-plan:".length);
    if (runId && chatId) try { storage.dreamRepository.runs.finish({ ...scope, chatId }, runId, "interrupted", "人物画像复审已移除"); } catch { /* The run was already closed or removed. */ }
  }
  storage.db.prepare("DELETE FROM plugin_meta WHERE key LIKE 'plus:profile-feed:%' OR key LIKE 'plus:profile-plan:%' OR key LIKE 'plus:profile-work:%'").run();
  put(storage, "plus:profile-review-retired", true);
}
async function initialize(ctx) {
  const features = (await ctx.api.getCapabilities()).features;
  if (!ctx.api.memory || !features?.unifiedMemory || !features?.persistentContextItems || !features?.sourceHead || !features?.visibleContextItems) throw Error("记忆 Plus 需要提供统一记忆、可见资料和来源时间接口的新版 OpenBot；旧库已保留，不再回退写入旧正文。");
  const { storage, scope } = current(ctx);
  const capabilities = await ctx.api.getCapabilities(), restored = capabilities.dataRestoreId || "";
  if (restored && get(storage, "plus:restore") !== restored) {
    assessment.resetMisses(storage);
    storage.db.prepare("DELETE FROM plugin_meta WHERE key LIKE 'plus:profile-feed:%' OR key LIKE 'plus:profile-plan:%' OR key LIKE 'plus:profile-work:%'").run();
    storage.db.prepare("DELETE FROM plugin_meta WHERE key LIKE 'plus:organizer-%'").run();
    storage.db.prepare("DELETE FROM plugin_meta WHERE key LIKE 'plus:fork-%'").run();
    storage.db.prepare("DELETE FROM plugin_meta WHERE key LIKE 'plus:usage-synced:%' OR key LIKE 'plus:usage-cursor:%'").run();
    storage.db.prepare("DELETE FROM plugin_meta WHERE key LIKE 'plus:maintenance-cycle:%' OR key LIKE 'plus:maintenance-reviewed:%'").run();
    storage.db.prepare("DELETE FROM plugin_meta WHERE key LIKE 'plus:startup-memory:%'").run();
    saveDefaults(storage, { ...defaults(storage, scope), enabled: false });
    for (const row of storage.db.prepare("SELECT key,value_json FROM plugin_meta WHERE key LIKE 'plus:state:%'").all()) {
      const value = JSON.parse(row.value_json); put(storage, row.key, { ...value, settingsOverride: { ...value.settingsOverride, enabled: false }, job: null,
        maintenanceRequested: false, maintenanceManual: false, forkManualRequested: false, skillNight: null });
    }
    for (const row of storage.db.prepare("SELECT key,value_json FROM plugin_meta WHERE key LIKE 'plus:followup:%'").all()) put(storage, row.key, { ...JSON.parse(row.value_json), paused: true });
  }
  put(storage, "plus:restore", restored);
  retireProfileReview(storage, scope);
  if (scope.chatId) await migrate(ctx, storage, scope);
}
async function beforeModel(ctx) {
  const { storage, scope } = current(ctx); if (!scope.chatId) return { systemPromptAppend: INSTRUCTIONS };
  require("./unified-peer.cjs").observe(ctx, storage, scope);
  scheduling.activity(storage, scope, ctx.hook.requestId || ctx.message.id, true);
  try {
  const result = await require("./utterance-recall.cjs").recall(ctx, storage, scope, get(storage, `plus:topics:${scope.chatId}`, []));
  const style = isPrivateDreamScope(scope) ? styleText(state(storage, scope).style) : "";
  const requestId = ctx.hook.requestId || ctx.message.id;
  if (!ctx.api.conversationForks) {
    const visible = (ctx.hook.visibleContextItems || []).filter(item => item.state === "active" && item.resource?.type === "memory").map(item => item.resource);
    const candidates = [...visible, ...result.memories];
    const memories = [...new Map(candidates.map(item => [`${item.id}:${item.revision}`, { id: item.id, revision: item.revision }])).values()];
    put(storage, `plus:turn:${scope.chatId}:${requestId}`, { at: Date.now(), memories, delivered: false });
  }
  const publicReferences = await publicStore.references(ctx, storage, scope, result.memories);
  return { systemPromptAppend: INSTRUCTIONS,
    ...(publicReferences.length ? { requestContext: JSON.stringify({ 公开背景: publicReferences }) } : {}), contextItems: [
    ...result.contextItems,
    ...(style ? [{ key: "style", content: style }] : [{ key: "style", remove: true }]),
  ] };
  } catch (error) { scheduling.activity(storage, scope, ctx.hook.requestId || ctx.message.id, false); throw error; }
}
async function replyDelivered(ctx) {
  const { storage, scope } = current(ctx), event = ctx.hook;
  scheduling.activity(storage, scope, event.requestId || ctx.message.id, false);
  if (!event.requestId || !event.answerMessageId || typeof event.text !== "string") return;
  const key = `plus:turn:${scope.chatId}:${event.requestId}`, turn = get(storage, key);
  if (!turn || turn.delivered) return;
  // Delivery records selection and the actual answer; usage is not inferred from retrieval alone.
  put(storage, key, { ...turn, delivered: true, answerMessageId: event.answerMessageId, answerHash: hash(event.text), deliveredAt: Date.now() });
  storage.db.prepare("INSERT OR REPLACE INTO plugin_answers VALUES(?,?,?)").run(scope.chatId, event.answerMessageId, event.text);
}
async function conversationBoundary(ctx) {
  const { storage, scope } = current(ctx), snapshot = ctx.hook?.snapshot;
  if (!scope.chatId || !snapshot?.id) return;
  const live = state(storage, scope);
  if (!live.settings.enabled) return;
  const boundaryId = forkRetries.identity(snapshot), prepared = get(storage, forkOrganizer.planKey(scope));
  forkRetries.reopenPrepared(storage, scope, prepared && forkRetries.identity(prepared.position), boundaryId);
  if (!forkRetries.ready(storage, scope, boundaryId)) return;
  return ctx.api.jobs({ action: "start", actionId: "process", chatId: scope.chatId,
    requestKey: `plus:boundary:${hash(boundaryId)}`, input: { chatId: scope.chatId, mode: "dream", snapshotId: snapshot.id, boundaryId } });
}
async function processOnce(ctx) {
  const { storage, scope } = current(ctx); if (!scope.chatId) throw Error("请选择聊天");
  const mode = ctx.input?.mode || (ctx.input?.dream ? "manual" : "auto");
  // A pending job from an older version can be resumed after an update.
  if (mode === "context-index") return { skipped: true, reason: "requires_dream" };
  if (mode === "observations") return { skipped: true, reason: "retired" };
  if (!["profiles", "index", "assess", "dream", "manual", "auto", "skills"].includes(mode)) throw Error("整理作业目的无效");
  if (mode === "profiles") return require("./unified-profile-migration.cjs").classify(ctx, storage, scope);
  if (mode === "index") {
    try {
      const memories = await retrieval.index(ctx, storage, scope);
      const sources = ctx.config?.indexChatHistory === true ? await sourceRetrieval.index(ctx, storage, scope) : { pending: false, skipped: true };
      const index = { ...memories, sources, pending: memories.pending || sources.pending };
      put(storage, `plus:indexRetry:${scope.chatId}`, Date.now() + (index.pending ? 60000 : 300000));
      return { index };
    } catch (error) { put(storage, `plus:indexRetry:${scope.chatId}`, Date.now() + 300000); throw error; }
  }
  const live = state(storage, scope);
  if (mode !== "manual" && scheduling.active(storage, scope)) return { skipped: true, reason: "foreground" };
  if (mode === "skills") {
    const night = scheduling.skillNight(live);
    if (!night || await scheduling.due(ctx, storage, scope, { forks: !!ctx.api.conversationForks }))
      return { skipped: true, reason: "not_due" };
    return { skills: await learnSkills(ctx, storage, scope, night) };
  }
  if (mode === "assess") return { usage: live.settings.enabled ? await assessment.assess(ctx, storage, scope) : { assessed: 0 } };
  if (ctx.api.conversationForks) return processForks(ctx, storage, scope, mode === "manual");
  const reason = mode === "manual" ? "manual" : await scheduling.due(ctx, storage, scope);
  if (!reason) return { skipped: true, reason: "not_due" };
  const usage = mode === "manual" ? await assessment.assess(ctx, storage, scope) : { assessed: 0 };
  const requested = live.maintenanceRequested || ["scheduled", "maintenance", "manual"].includes(reason);
  if (requested) save(storage, scope, { maintenanceRequested: true, maintenanceManual: reason === "manual" || !!live.maintenanceManual });
  const ingested = await dream.run(ctx, storage, scope, reason);
  if (reason === "manual" && !ingested.busy && !ingested.blocked) {
    const learning = await learnSkills(ctx, storage, scope);
    if (learning) ingested.skills = learning;
  }
  if (ingested.pending || !requested) return { ...ingested, usage };
  const maintained = await maintenance.run(ctx, storage, scope, { manual: reason === "manual" || !!state(storage, scope).maintenanceManual });
  if (!maintained.pending) {
    save(storage, scope, { maintenanceRequested: false, maintenanceManual: false });
    await completeReview(ctx, storage, scope, ingested, maintained, reason === "manual" || !!live.maintenanceManual);
  }
  return { ...ingested, pending: !!maintained.pending, saved: (ingested.saved || 0) + (maintained.changed || 0), maintenance: maintained, usage };
}
async function learnSkills(ctx, storage, scope, night) {
  if (!state(storage, scope).settings.enabled || !ctx.api.registerLearnedSkill) return;
  const ready = live => !night || scheduling.skillNight(live) === night && !scheduling.active(storage, scope);
  try {
    const result = await skillLearning.run(ctx, storage, scope, { ready });
    const publications = result?.publications || [];
    // A focused check can register one revision. The ordinary review also picks up unchecked skills.
    const canReview = () => {
      const live = state(storage, scope);
      return live.settings.enabled && ready(live);
    };
    for (const published of publications.slice(0, skillLearning.MAX_REGISTRATIONS - publications.length)) {
      if (!canReview()) break;
      result.research = await research.run(ctx, storage, scope, false, published, canReview);
    }
    if (night && !result?.paused && !result?.pending && ready(state(storage, scope)))
      save(storage, scope, { skillNight: night });
    if (night && result?.pending && !result.paused && !result.failed && ready(state(storage, scope))) {
      // Yield to other chats between batches. The host counts all slices against one hour.
      const job = await ctx.api.jobs({ action: "current" });
      if ((job.executionMs || 0) < 40 * 60000)
        await ctx.api.jobs({ action: "yield", checkpoint: { night } });
    }
    return result;
  } catch (error) {
    ctx.signal.throwIfAborted();
    console.warn("[memory] 技能学习未完成", error.code || "skill_learning");
  }
}
async function processForks(ctx, storage, scope, manual) {
  const live = state(storage, scope);
  if (live.job || get(storage, `plus:organizer-batch:${scope.chatId}`)) {
    if (live.job?.runId) storage.dreamRepository.runs.finish(scope, live.job.runId, "interrupted", "已切换到按会话整理");
    for (const key of ["plan", "organizer-batch", "organizer-session"]) storage.db.prepare("DELETE FROM plugin_meta WHERE key=?").run(`plus:${key}:${scope.chatId}`);
    save(storage, scope, { job: null });
  }
  if (manual) { forkRetries.reset(storage, scope); save(storage, scope, { forkManualRequested: true }); }
  const reason = manual ? "manual" : await scheduling.due(ctx, storage, scope, { forks: true });
  if (!reason) return { skipped: true, reason: "not_due" };
  const usage = { assessed: 0 };
  const ingested = reason === "maintenance" ? { pending: false, saved: 0 }
    : await forkOrganizer.run(ctx, storage, scope, reason, reason !== "boundary", ctx.input?.snapshotId, ctx.input?.boundaryId);
  if (reason === "manual" && !ingested.busy && !ingested.blocked) {
    const learning = await learnSkills(ctx, storage, scope);
    if (learning) ingested.skills = learning;
  }
  if (ingested.pending || reason === "boundary") return { ...ingested, usage };
  const current = state(storage, scope);
  save(storage, scope, { forkManualRequested: false, maintenanceRequested: true, maintenanceManual: reason === "manual" || !!live.maintenanceManual,
    ...(reason === "scheduled" ? { nextRun: nextRun(current.settings, Date.now()) } : {}) });
  if (reason !== "manual" && ((current.maintenanceFailures || 0) >= 5 || current.maintenanceRetryAt > Date.now())) return { ...ingested, usage };
  const maintained = await maintenance.run(ctx, storage, scope, { manual: reason === "manual" || !!live.maintenanceManual });
  if (!maintained.pending) {
    save(storage, scope, { maintenanceRequested: false, maintenanceManual: false,
      maintenanceNextRun: nextRun(state(storage, scope).settings, Date.now()) });
    await completeReview(ctx, storage, scope, ingested, maintained, reason === "manual" || !!live.maintenanceManual);
  }
  return { ...ingested, pending: !!maintained.pending, saved: ingested.saved + (maintained.changed || 0), maintenance: maintained, usage };
}
async function completeReview(ctx, storage, scope, ingested, maintained, manual) {
  const reviewed = ingested.skills?.published ? ingested.skills.research : await research.run(ctx, storage, scope, manual);
  if (reviewed) {
    maintained.research = reviewed;
    maintained.changed += reviewed.memories || 0;
  }
  try { await startupMemory.run(ctx, storage, scope); }
  catch (error) { ctx.signal.throwIfAborted(); console.warn("[memory] 常驻记忆未更新，等待下次 Dream", error.code || "index_unavailable"); }
}
async function processScope(ctx) {
  const { storage, scope } = current(ctx), key = `${storage.root}:${scope.chatId}`;
  if (processing.has(key) || checkpoints.busy(storage, scope)) return { busy: true };
  const task = processOnce(ctx);
  processing.set(key, task);
  try { return await task; } finally { processing.delete(key); }
}
async function recover(ctx) {
  const { storage, scope } = current(ctx), available = (await ctx.api.sources({ action: "scopes" })).scopes;
  const scopes = [...new Map([...available, ...storage.db.prepare("SELECT key FROM plugin_meta WHERE key LIKE 'plus:state:%'").all()
    .map(row => ({ chatId: row.key.slice("plus:state:".length) })).filter(item => item.chatId)].map(item => [item.chatId, item])).values()].sort((a, b) => a.chatId.localeCompare(b.chatId));
  if (ctx.config?.indexChatHistory !== true && !get(storage, "plus:source-auto-cleaned-v1")) {
    const hasLegacySources = storage.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_embedding_receipts'").get()
      && storage.db.prepare("SELECT 1 FROM source_embedding_receipts LIMIT 1").get();
    if (hasLegacySources) await sourceRetrieval.clear(ctx, storage, {});
    put(storage, "plus:source-auto-cleaned-v1", true);
  }
  const offset = get(storage, "plus:poll", 0), selected = scopes.slice(offset, offset + 8);
  const nightly = [];
  for (const { chatId } of selected) {
    const target = { ...scope, chatId }, live = state(storage, target);
    if (processing.has(`${storage.root}:${chatId}`) || checkpoints.busy(storage, target)) continue;
    const tick = Math.floor(Date.now() / 60000);
    const queue = mode => ctx.api.jobs({ action: "start", actionId: "process", chatId,
      requestKey: `plus:${mode}:${hash(chatId)}:${live.cursor || 0}:${tick}`, input: { chatId, mode } });
    if (scheduling.active(storage, target)) continue;
    await assessment.syncUsage(ctx, storage, target);
    const forks = !!ctx.api.conversationForks;
    const due = await scheduling.due(ctx, storage, target, { forks });
    const changes = !forks && due ? await ctx.api.sources({ action: "changes", chatId, after: live.cursor || 0, limit: 1 }) : null;
    const indexPosition = get(storage, `plus:index:${chatId}`, { after: 0 });
    const indexChanges = await ctx.api.memory({ action: "changes", chatId, after: indexPosition.after, limit: 1, includeAccessRevision: true });
    const indexAccessChanged = (indexChanges.accessRevision || 0) !== (indexPosition.accessRevision || 0);
    const trackSources = ctx.config?.indexChatHistory === true;
    const sourceChanges = trackSources ? await ctx.api.sources({ action: "changes", chatId, after: get(storage, sourceRetrieval.cursorKey(target), { after: 0 }).after, limit: 1 }) : null;
    const sweepDue = Date.now() - get(storage, `plus:sweepAt:${chatId}`, 0) > 3600000
      && storage.db.prepare("SELECT 1 FROM embedding_receipts WHERE chat_id=? AND collection=? LIMIT 1").get(chatId, retrieval.COLLECTION);
    if (due && (forks || changes?.items.length || live.job || get(storage, `plus:organizer-batch:${chatId}`) || ["scheduled", "maintenance"].includes(due))
      && (forks || (live.failures || 0) < 5 && !(live.retryAt > Date.now()))) await queue("dream");
    if (!due && ctx.api.registerLearnedSkill && scheduling.skillNight(live)) {
      // Check before queuing this poll's index work so a busy index cannot starve learning.
      const { jobs } = await ctx.api.jobs({ action: "list", chatId, statuses: ["queued", "running"] });
      if (!jobs.some(job => job.action === "process")) nightly.push(queue);
    }
    if (!forks && live.settings.enabled && assessment.pending(storage, target).length) await queue("assess");
    const indexRetry = get(storage, `plus:indexRetry:${chatId}`, 0);
    const profileDue = require("./unified-profile-migration.cjs").pending(storage, target);
    if (profileDue) await queue("profiles");
    if ((indexChanges.items.length || indexAccessChanged || sourceChanges?.items.length || sweepDue || indexRetry) && indexRetry <= Date.now()) await queue("index");
    await followups.sweep(ctx, storage, target);
    if (isPrivateDreamScope(target) && live.settings.enabled) for (const item of (await catalog(ctx, target)).filter(item => item.kind === "matter")) {
      const record = await readMemory(ctx, target, item.id); await followups.admit(ctx, storage, target, record);
    }
  }
  for (const queue of nightly) await queue("skills");
  put(storage, "plus:poll", offset + 8 >= scopes.length ? 0 : offset + 8);
}
async function list(ctx) {
  const { storage, scope } = current(ctx), input = ctx.input || {};
  let chatFields = {};
  if (input.chatsOnly || input.includeChats !== false) {
    const available = await ctx.api.sources({ action: "scopes" }), chats = new Map(available.scopes.map(item => [item.chatId, item]));
    for (const row of storage.db.prepare("SELECT DISTINCT chat_id FROM channel_memories UNION SELECT chat_id FROM channel_documents UNION SELECT chat_id FROM channel_dream_state").all())
      if (!chats.has(row.chat_id)) chats.set(row.chat_id, { chatId: row.chat_id });
    const offset = pageOffset(input.chatOffset), rows = [...chats.values()].map(({ chatId, name, title }) => ({ chatId, name: String(name || title || "").slice(0, 100) }));
    const page = bytePage(rows.slice(offset), offset, 50, 8192);
    chatFields = { chats: page.items, chatsNextOffset: page.nextOffset };
  }
  if (input.chatsOnly) return chatFields;
  if (!scope.chatId) return { ...chatFields, settings: defaults(storage, scope), runs: { items: [] } };
  const live = state(storage, scope);
  const skillStore = await skills.openSkills(ctx, storage, scope);
  const publicLog = await publicStore.open(ctx, storage, scope);
  const jobResult = await ctx.api.jobs({ action: "list", chatId: scope.chatId, ...(input.jobsCursor ? { cursor: input.jobsCursor } : {}) }), jobs = jobResult.jobs || [];
  const activeJobs = jobs.filter(job => ["queued", "running"].includes(job.status));
  const runOffset = pageOffset(input.offset), runs = storage.dreamRepository.runs.list(scope, { offset: runOffset, meaningfulOnly: true });
  const runRows = [], budget = { remaining: 20 };
  for (const run of runs.items) {
    const summary = await runSummary(ctx, storage, scope, run, budget);
    runRows.push({ id: run.id, trigger: run.trigger, createdAt: run.createdAt, status: run.status, summary: String(summary || "").slice(0, 200) });
  }
  const runPage = bytePage(runRows, runOffset, 20, 12288, runs.nextOffset != null);
  const jobPage = bytePage(jobs.map(({ id, action, status, createdAt, updatedAt }) => ({ id, action, status, createdAt, updatedAt })), 0, 50, 8192);
  const maintenanceOffset = pageOffset(input.maintenanceOffset), followupOffset = pageOffset(input.followupOffset);
  const maintenanceRows = storage.db.prepare("SELECT value_json FROM plugin_meta WHERE key LIKE 'plus:maintenance:%' AND json_extract(value_json,'$.chatId')=? AND json_extract(value_json,'$.status')='pending' ORDER BY rowid DESC LIMIT 11 OFFSET ?").all(scope.chatId, maintenanceOffset);
  const followupRows = storage.db.prepare("SELECT value_json FROM plugin_meta WHERE key LIKE 'plus:followup:%' AND json_extract(value_json,'$.chatId')=? ORDER BY rowid DESC LIMIT 21 OFFSET ?").all(scope.chatId, followupOffset);
  const maintenancePage = bytePage(maintenanceRows.map(row => { const { id, proposalId, target, reason } = JSON.parse(row.value_json); return { id, proposalId, target, reason: String(reason || "") }; }), maintenanceOffset, 10, 8192);
  const followupPage = bytePage(followupRows.map(row => { const { memoryId, recordRevision, completed, notified, paused, canceled, recoveryRequired } = JSON.parse(row.value_json);
    return { memoryId, recordRevision, completed: !!completed, notified: !!notified, paused: !!paused, canceled: !!canceled, recoveryRequired: !!recoveryRequired }; }), followupOffset, 20, 8192);
  return { ...chatFields, settings: live.settings, inherited: !live.settingsOverride, style: live.style?.values || {}, styleLocked: !!live.styleLocked,
    jobs: jobPage.items, jobsNextCursor: jobPage.nextOffset != null ? jobPage.items.at(-1).id : jobResult.nextCursor || null,
    busy: processing.has(`${storage.root}:${scope.chatId}`) || activeJobs.some(job => job.action === "process"),
    pending: !!live.job || !!live.forkManualRequested || !!get(storage, forkOrganizer.planKey(scope)) || !!get(storage, `plus:organizer-batch:${scope.chatId}`) || maintenance.pending(storage, scope), error: String(live.error || "").slice(0, 1000), lastRun: live.lastRun, nextRun: live.nextRun || live.maintenanceNextRun,
    checkpoint: checkpoints.view(storage, scope),
    ...(skillStore ? { ...skillStore.page(), skillLog: skillStore.logs() } : {}),
    ...(publicLog ? { researchLog: publicLog.logs() } : {}),
    runs: runPage, maintenance: maintenancePage.items, maintenanceNextOffset: maintenancePage.nextOffset,
    followups: followupPage.items, followupsNextOffset: followupPage.nextOffset };
}
async function rollback(ctx, storage, scope, input) {
  const completed = storage.dreamRepository.runs.get(scope, input.runId)?.rollback?.status === "completed";
  if (completed) return { alreadyRolledBack: true, changes: [] };
  const planKey = `plus:rollback:${scope.chatId}:${input.runId}`;
  function preview({ token, changes, conflicts = [], ...extra }) {
    const projected = changes.map(({ id, beforeRevision, afterRevision }) => ({ id, beforeRevision, afterRevision }));
    const previewSnapshot = hash(JSON.stringify([token || "", projected, conflicts]));
    if (input.previewSnapshot && input.previewSnapshot !== previewSnapshot) throw Error("回滚预览已变化，请重新预览");
    const rows = [...projected.map(value => ({ kind: "change", value })), ...conflicts.map(value => ({ kind: "conflict", value }))];
    const offset = pageOffset(input.offset), page = bytePage(rows.slice(offset), offset, 100, 16384);
    return { ...extra, ...(token ? { token } : {}), previewSnapshot,
      changes: page.items.filter(item => item.kind === "change").map(item => item.value),
      conflicts: page.items.filter(item => item.kind === "conflict").map(item => item.value),
      totalChanges: projected.length, totalConflicts: conflicts.length, nextOffset: page.nextOffset };
  }
  async function apply(plan) {
    if (input.token !== plan.token) throw Error("回滚预览已变化，请重新预览");
    ctx.signal.throwIfAborted();
    const result = plan.operations.length ? await ctx.api.memory({ action: "batch", chatId: scope.chatId, operations: plan.operations,
      requestKey: `rollback:${input.runId}:${plan.token}` }) : { ok: true };
    if (!result.ok && !(result.replayed && result.items?.every(item => item.ok || item.forgotten))) throw Error("回滚回执无效");
    storage.db.exec("SAVEPOINT plus_rollback_receipt");
    try {
      storage.dreamRepository.runs.markRollback(scope, input.runId, { status: "completed", at: Date.now(),
        forgottenAfterRollback: (result.items || []).filter(item => item.forgotten).length });
      storage.db.prepare("DELETE FROM plugin_meta WHERE key=?").run(planKey);
      storage.db.exec("RELEASE plus_rollback_receipt");
    } catch (error) { storage.db.exec("ROLLBACK TO plus_rollback_receipt; RELEASE plus_rollback_receipt"); throw error; }
    return result;
  }
  const pending = get(storage, planKey);
  if (pending) return input.action === "rollbackPreview" ? preview({ token: pending.token, changes: pending.changes, pending: true }) : apply(pending);
  let changes = get(storage, `plus:undo:${scope.chatId}:${input.runId}`);
  if (!changes) {
    const converted = await require("./unified-legacy-rollback.cjs").convert(ctx, storage, scope, input.runId);
    if (converted.conflicts.length) {
      if (input.action === "rollbackPreview") return preview({ available: false, conflicts: converted.conflicts, changes: converted.changes });
      throw Error(converted.conflicts.join("；"));
    }
    changes = converted.changes;
  }
  const token = hash(JSON.stringify(changes));
  if (input.action === "rollbackPreview") {
    const result = preview({ token, changes });
    for (const change of result.changes) {
      const record = (await ctx.api.memory({ action: "read", chatId: scope.chatId, id: change.id, mode: "history", limit: 1 })).item;
      if (!record || record.revision !== change.afterRevision) throw Error("记忆在整理后已变化，不能覆盖新的修改");
    }
    return result;
  }
  const current = [];
  for (const change of changes) {
    const record = await readMemory(ctx, scope, change.id, { historical: true });
    if (!record || record.revision !== change.afterRevision) throw Error("记忆在整理后已变化，不能覆盖新的修改");
    current.push(record);
  }
  if (input.token !== token) throw Error("回滚预览已变化，请重新预览");
  const operations = [];
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i], record = current[i];
    if (!change.beforeRevision) operations.push({ action: "transition", id: change.id, expectedRevision: record.revision, reason: "用户撤销本轮整理", patch: { status: "invalidated" } });
    else {
      const old = await readMemory(ctx, scope, change.id, { revision: change.beforeRevision, historical: true });
      const keys = ["content", "kind", "category", "subtype", "tier", "status", "subjectRefs", "conditions", "sources", "validFrom", "validTo", "expiresAt", "progress", "activityId", "attributes"];
      operations.push({ action: "revise", id: change.id, expectedRevision: record.revision, changeType: "edit",
        patch: { subtype: null, progress: null, activityId: null, ...Object.fromEntries(keys.filter(key => old[key] !== undefined).map(key => [key, old[key]])) } });
    }
  }
  const plan = { token, operations, changes: changes.map(change => ({ id: change.id, beforeRevision: change.beforeRevision, afterRevision: change.afterRevision })) };
  put(storage, planKey, plan);
  return apply(plan);
}
async function manage(ctx) {
  const { storage, scope } = current(ctx), input = ctx.input || {}, live = state(storage, scope);
  if (["skillRead","skillArchive","skillRestore","skillPin","skillLog","skillPage"].includes(input.action)) {
    const records = await skills.openSkills(ctx, storage, scope);
    if (!records) throw Error("请选择群聊或主人的私聊");
    return records.manage(input);
  }
  if (input.action === "researchSources") return (await publicStore.open(ctx, storage, scope))?.citations(input.id) || [];
  if (input.action === "researchLog") return (await publicStore.open(ctx, storage, scope))?.logs(input.before) || { items: [] };
  if (input.action === "clearSourceIndex") return sourceRetrieval.clear(ctx, storage, scope);
  if (input.action === "startFromNow") return checkpoints.startNow(ctx, storage, scope,
    target => processing.has(`${storage.root}:${target.chatId}`) || dream.running.has(`${storage.root}:${target.chatId}`));
  if (input.action === "settings") {
    if (input.inherit !== true && (!input.settings || typeof input.settings !== "object" || Array.isArray(input.settings))) throw Error("请提供整理设置");
    if (!scope.chatId) {
      const settings = saveDefaults(storage, input.settings);
      for (const row of storage.db.prepare("SELECT key,value_json FROM plugin_meta WHERE key LIKE 'plus:state:%'").all()) {
        const prior = JSON.parse(row.value_json); if (prior.settingsOverride) continue;
        put(storage, row.key, { ...prior, nextRun: nextRun(settings, Date.now()), maintenanceNextRun: nextRun(settings, Date.now()), ...(settings.enabled ? { maintenanceFailures: 0, maintenanceRetryAt: 0 } : {}) });
      }
    }
    else {
      const settings = input.inherit ? defaults(storage, scope) : normalizeDreamSettings(input.settings, live.settings);
      save(storage, scope, { settingsOverride: input.inherit ? null : settings, nextRun: nextRun(settings, Date.now()), maintenanceNextRun: nextRun(settings, Date.now()), ...(settings.enabled ? { maintenanceFailures: 0, maintenanceRetryAt: 0 } : {}) });
    }
    return { saved: true };
  }
  if (input.action === "style") { save(storage, scope, { style: { values: validateStyle(input.values || {}), updatedAt: Date.now() }, styleLocked: input.locked !== false }); return { saved: true }; }
  if (input.action === "run") {
    if (!scope.chatId) throw Error("请选择聊天"); save(storage, scope, { failures: 0, retryAt: 0, maintenanceFailures: 0, maintenanceRetryAt: 0 });
    return ctx.api.jobs({ action: "start", actionId: "process", chatId: scope.chatId, requestKey: `manual:${hash(scope.chatId)}:${Date.now()}`, input: { chatId: scope.chatId, dream: true, trigger: "manual" } });
  }
  if (input.action === "readRun" || input.action === "readRunEvent") {
    const runs = storage.dreamRepository.runs, run = runs.get(scope, input.runId);
    const completedSummary = run?.status === "completed" && run.counts?.memories
      ? await runSummary(ctx, storage, scope, run, { remaining: 100 }) : undefined;
    return input.action === "readRun" ? runs.events(scope, input.runId, input.before, input.after, { previews: true, completedSummary })
      : runs.readEventText(scope, input.runId, input.eventSeq, input.offset, completedSummary);
  }
  if (["rollbackPreview", "rollback"].includes(input.action)) return rollback(ctx, storage, scope, input);
  if (["applyMaintenance", "dismissMaintenance"].includes(input.action)) {
    const key = `plus:maintenance:${input.id}`, proposal = get(storage, key);
    if (!proposal || proposal.chatId !== scope.chatId || proposal.status !== "pending") throw Error("这条建议已处理，请刷新");
    if (input.action === "applyMaintenance") {
      const record = await readMemory(ctx, scope, proposal.id, { historical: true, complete: false });
      if (!record || record.revision !== proposal.revision || !["active", "pending"].includes(record.status)) throw Error("记忆已变化，请刷新");
      const receipt = await ctx.api.memory({ chatId: scope.chatId, id: proposal.id, expectedRevision: proposal.revision,
        requestKey: `maintenance:${proposal.proposalId}`, ...(proposal.target === "long_term"
          ? { action: "revise", changeType: "edit", patch: { tier: "long_term", status: "active",
            ...(record.status === "pending" && record.attributes?.retention?.protected === false ? { expiresAt: null } : {}) } }
          : { action: "transition", reason: proposal.reason, patch: { status: "archived" } }) });
      if (!receipt.ok) throw Error("记忆已不可修改");
    }
    put(storage, key, { ...proposal, status: input.action === "applyMaintenance" ? "applied" : "dismissed" }); return { saved: true };
  }
  if (input.action === "resumeFollowup") {
    const record = await readMemory(ctx, scope, input.id); if (!record || record.revision !== input.revision) throw Error("事项已变化，请刷新");
    if (record.attributes?.followupHandler === "personal-butler")
      throw Error("此复查已移交，请在私人管家中跟进。");
    const link = get(storage, `plus:followup-link:${record.id}`);
    if (link?.activityId) {
      const { activity } = await ctx.api.activities({ action: "read", chatId: scope.chatId, id: link.activityId });
      if (activity.status === "canceled") throw Error("此事项已取消，需要新的复查事项");
      if (activity.recoveryRequired) {
        if (input.reconciled !== true) throw Error("请先核对上次复查记录，再确认恢复");
        await ctx.api.activities({ action: "reconcile", chatId: scope.chatId, id: link.activityId, expectedRevision: activity.revision, reason: "用户核对复查记录后确认继续；本策略只允许读取工具。" });
      }
    }
    const key = `plus:followup:${record.id}`, saved = get(storage, key, {}); put(storage, key, { ...saved, paused: false, retryAt: 0, jobId: "", attempt: (saved.attempt || 0) + 1 });
    return { saved: true };
  }
  throw Error("记忆正文请在实例的记忆入口管理；记忆 Plus 只管理整理策略和运行记录。");
}
async function handoffFollowup(ctx) {
  const p = ctx.principal || {}, input = ctx.input || {};
  if (p.source !== "channel" || p.role !== "owner" || !ctx.tool || !/移交|转给|交给|\b(?:hand off|transfer)\b/i.test(input.sourceQuote || "")
    || !/管家|butler/i.test(input.sourceQuote || "") || ![p.messageId, p.primaryMessageId].includes(input.sourceMessageId)
    || /不要|别|如果|假设|是否|能不能|能否|[?？]|\b(?:don't|do not|if|could|can you)\b/i.test(input.sourceQuote || ""))
    throw Error("请在本轮明确要求将此复查交给私人管家。");
  const { item } = await ctx.api.sources({ action: "read", id: input.sourceMessageId });
  if (!item || item.deleted || item.routeBlocked || item.memoryExcluded || item.direction !== "in"
    || item.sender?.id !== p.senderId || !item.content.includes(input.sourceQuote)) throw Error("请引用主人移交复查的原话。");
  const { storage, scope } = current(ctx);
  return followups.handoff(ctx, storage, scope, input);
}
async function memory(ctx) {
  const { storage, scope } = current(ctx), input = { ...ctx.input };
  let id = input.id || input.memoryId;
  if (id && !id.startsWith("mem-")) id = get(storage, `unified-map:${scope.chatId}:fact:${id}`)?.id || get(storage, `unified-map:${scope.chatId}:record:${id}`)?.id || get(storage, `unified-map:${scope.chatId}:document:${id}`)?.id || id;
  const requestKey = input.requestKey || `compat:${hash(JSON.stringify([ctx.message?.id, input]))}`;
  if (["recall", "search"].includes(input.action)) {
    if (input.searchIn !== undefined && !["memories", "topics", "chat_history", "skipped_images"].includes(input.searchIn)) throw Error("请选择记忆库、聊天记录、主题或已跳过的超大图片");
    if (input.searchIn === "topics") return require("./unified-topics.cjs").read(ctx, storage, scope, input);
    if (input.searchIn === "skipped_images") return sourceRetrieval.searchSkipped(ctx, storage, scope, input);
    if (input.searchIn === "chat_history") {
      if (!String(input.query || "").trim() && !input.imageMessageId) throw Error("请提供检索词或聊天图片编号");
      const result = await sourceRetrieval.search(ctx, scope, input.query || "相关图片", { limit: Math.max(1, Math.min(20, Number(input.limit) || 8)),
        ...(input.imageMessageId ? { queryImage: { messageId: input.imageMessageId, index: input.imageIndex || 0 }, imageOnly: !String(input.query || "").trim() } : {}) });
      const chatHistory = [];
      for (const entry of result.records) {
        const item = (await ctx.api.sources({ action: "read", chatId: scope.chatId, ...entry.source })).item;
        if (!sourceRetrieval.readable(item) || item.version !== entry.source.version) continue;
        chatHistory.push({ id: item.id, version: item.version, content: item.content, createdAt: item.createdAt,
          senderId: item.sender?.id || "", ...(entry.sourceImageIndex !== undefined ? { imageIndex: entry.sourceImageIndex } : {}),
          offset: entry.source.offset, ...(item.nextOffset != null ? { nextOffset: item.nextOffset } : {}) });
      }
      return { searchIn: "chat_history", chatHistory, count: chatHistory.length, retrieval: result.mode,
        ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}) };
    }
    if (!String(input.query || "").trim() && !input.imageMessageId) return ctx.api.memory({ action: "search", chatId: scope.chatId, query: "", limit: input.limit || 20 });
    const result = await retrieval.search(ctx, storage, scope, input.query || "相关图片", Math.max(1, Math.min(20, Number(input.limit) || 8)),
      { ...require("./lib/features/channels/channel-recall-input.cjs").explicitRecallConstraints(String(input.query || ""), ctx.principal),
        ...(input.imageMessageId ? { queryImage: { messageId: input.imageMessageId, index: input.imageIndex || 0 }, imageOnly: !String(input.query || "").trim() } : {}) });
    const attachments = [];
    if (ctx.api.assets && storage.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='embedding_media'").get()) {
      for (const record of result.records) {
        const media = storage.db.prepare("SELECT assets_json FROM embedding_media WHERE chat_id=? AND collection=? AND id=? AND revision=?").get(scope.chatId, retrieval.COLLECTION, record.id, record.revision);
        for (const ref of JSON.parse(media?.assets_json || "[]")) {
          if (attachments.length >= 4) break;
          try {
            const source = (await ctx.api.sources({ action: "read", chatId: scope.chatId, id: ref.sourceId, version: ref.sourceVersion })).item;
            if (!source || source.deleted || source.routeBlocked || source.memoryExcluded) continue;
            await ctx.api.assets({ action: "info", ref: ref.assetRef });
            if (!attachments.some(item => item.assetRef === ref.assetRef)) attachments.push({ assetRef: ref.assetRef, caption: `记忆 ${record.id} 的原始图片；来源消息 ${ref.sourceId}` });
          } catch { /* Revoked media must not be returned with a still-readable text memory. */ }
        }
      }
    }
    const publicReferences = await publicStore.references(ctx, storage, scope, result.records);
    return { memoryProtocol: 2, ...(publicReferences.length ? { publicReferences } : {}), items: result.records, count: result.records.length, retrieval: result.mode,
      ...(attachments.length ? { attachments } : {}), ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}) };
  }
  if (input.action === "read" || input.action === "history") return ctx.api.memory({ action: input.action, chatId: scope.chatId, id, ...(input.offset ? { offset: input.offset, revision: input.revision } : {}) });
  const editing = ["update", "revise"].includes(input.action);
  const previous = editing && id ? await readMemory(ctx, scope, id, { historical: true }) : null;
  const fields = { ...(previous || {}), ...(input.record || input.patch || {}), ...(input.content ? { content: input.content } : {}),
    ...(input.category ? { category: input.category } : {}), ...(input.subjectId ? { subjectRefs: [input.subjectId] } : {}) };
  fields.attributes = { ...fields.attributes, ...(input.fact ? { fact: input.fact } : {}),
    ...(input.profileSection ? { profile: { ...fields.attributes?.profile, section: input.profileSection } } : {}) };
  if (editing && previous && fields.content !== previous.content && !input.fact && !(input.patch || input.record)?.attributes?.fact) delete fields.attributes.fact;
  if (editing && demand.privateDetail(previous)) {
    const sourceId = input.sourceMessageId || ctx.message?.id;
    const row = sourceId && (await ctx.api.sources({ action: "read", chatId: scope.chatId, id: sourceId })).item;
    const sources = row && [{ chatId: scope.chatId, id: sourceId, version: row.version, quote: input.sourceQuote || row.content }];
    const policy = row && row.id === sourceId && require("./unified-material-policy.cjs").human(row) && row.sender?.id === ctx.principal.senderId
      && demand.revision(previous, sources, [row], scope, { content: fields.content, changeType: input.changeType,
        lookup: (input.record || input.patch)?.attributes?.retention?.lookup });
    if (!policy) throw Error("请引用本人明确更正或改变这条记忆的原话");
    const attributes = { ...previous.attributes, ...policy };
    delete attributes.fact;
    return ctx.api.memory({ action: "revise", chatId: scope.chatId, id, expectedRevision: input.expectedRevision ?? previous.revision,
      changeType: input.changeType || "correction", requestKey, patch: { content: fields.content, sources, attributes,
        ...(input.changeType === "change" ? { validFrom: input.record?.validFrom ?? row.createdAt } : {}) } });
  }
  if ((input.action === "remember" || editing) && memberProof.personal(fields)) {
    const sourceId = input.sourceMessageId || ctx.message?.id, provided = (input.record || input.patch)?.sources;
    const refs = provided?.length ? provided : sourceId ? [{ chatId: scope.chatId, id: sourceId }] : [];
    if (refs.length > 10 || refs.some(r => !r?.id || r.chatId && r.chatId !== scope.chatId)) throw Error("请选择当前聊天中的原始消息");
    const originals = [];
    for (const ref of refs) originals.push((await ctx.api.sources({ action: "read", chatId: scope.chatId, id: ref.id, version: ref.version })).item);
    const record = memberProof.prepareMemberWrite({ tier: "long_term", status: "active", ...fields }, scope, refs, originals, input.sourceQuote);
    if (editing) {
      if (!previous) throw Error("画像条目不可访问");
      return ctx.api.memory({ action: "revise", chatId: scope.chatId, id, expectedRevision: input.expectedRevision ?? previous.revision,
        changeType: input.changeType || "correction", requestKey, patch: { category: "profile", kind: record.kind, content: record.content,
          subjectRefs: record.subjectRefs, sources: record.sources, attributes: record.attributes, conditions: record.attributes.fact?.conditions || record.conditions || [],
          ...(input.patch?.validFrom != null ? { validFrom: input.patch.validFrom } : require("./lib/features/channels/channel-member-memory-statement.cjs").changeTime(input.changeType, input.patch, originals, record.sources)),
          ...(input.patch && Object.hasOwn(input.patch, "validTo") ? { validTo: input.patch.validTo } : {}) } });
    }
    const hits = await require("./unified-existing.cjs").resolveExisting(ctx, scope, [], [record]);
    const identity = dedup.identity(record), matching = hits.find(row => row.category === "profile" && dedup.identity(row) === identity);
    if (matching?.status === "active" && record.sources.every(r => matching.sources.some(s => s.id === r.id && s.version === r.version)))
      return { ok: true, id: matching.id, revision: matching.revision, spaceId: matching.spaceId };
    if (record.attributes.profile.field && !matching && hits.some(row => row.category === "profile" && row.attributes?.profile?.field === record.attributes.profile.field && row.subjectRefs?.includes(record.subjectRefs[0])))
      throw Error("已有此项人物资料，请按原条目的 ID 和版本修订");
    const operations = [];
    dedup.candidates(hits, operations, [])(record);
    if (!operations.length && matching) return { ok: true, id: matching.id, revision: matching.revision, spaceId: matching.spaceId };
    return ctx.api.memory({ ...operations[0], chatId: scope.chatId, requestKey });
  }
  if (input.action === "remember") {
    const sourceId = input.sourceMessageId || ctx.message?.id;
    const reference = sourceId && (await ctx.api.sources({ action: "read", chatId: scope.chatId, id: sourceId })).item;
    if (sourceId && (!reference || reference.deleted || reference.routeBlocked)) throw Error("原始消息已不可用，未写入记忆");
    const fact = fields.attributes.fact ? require("./lib/features/channels/channel-memory-write.cjs").factProjection(fields.attributes.fact, fields.content) : null;
    if (fields.attributes.retention?.lookup) {
      const subjectId = ctx.principal.senderId, quote = input.sourceQuote || fields.content;
      if (!reference || reference.id !== sourceId || !subjectId || fields.subjectRefs && (fields.subjectRefs.length !== 1 || fields.subjectRefs[0] !== subjectId))
        throw Error("请引用当前发言人本人的原话");
      const proposal = { content: fields.content, kind: fields.kind || "fact", category: fields.category, subjectId, fact,
        evidence: [{ id: sourceId, quote }], retention: { ...fields.attributes.retention, basis: "explicit", lookup: { ...fields.attributes.retention.lookup,
          conditions: fields.conditions ?? fields.attributes.retention.lookup.conditions } } };
      const policy = require("./unified-retention.cjs").admission(proposal, [reference], scope);
      if (!policy) throw Error("原话不足以确认这条长期记忆");
      const record = { ...fields, ...policy, kind: "fact", subjectRefs: [subjectId], expiresAt: fields.expiresAt ?? null,
        conditions: policy.attributes.retention.lookup.conditions, attributes: { ...fields.attributes, ...policy.attributes, ...(fact ? { fact } : {}) },
        sources: [{ chatId: scope.chatId, id: sourceId, version: reference.version, quote }] };
      const hits = await require("./unified-existing.cjs").resolveExisting(ctx, scope, [], [record]);
      const matched = hits.filter(old => demand.key(old) === demand.key(record) || demand.sameSource(old, record));
      if (matched.length) {
        const [old] = matched;
        if (matched.length !== 1 || old.currentAvailable === false || old.status !== "active" || dedup.identity(old) !== dedup.identity(record))
          throw Error("已有相关记忆，请先核对原条目和版本");
        return { ok: true, id: old.id, revision: old.revision, spaceId: old.spaceId };
      }
      return ctx.api.memory({ action: "create", chatId: scope.chatId, requestKey, record });
    }
    return ctx.api.memory({ action: "create", chatId: scope.chatId, requestKey, record: { kind: "fact", tier: "long_term", status: "active", ...fields,
      sources: fields.sources || (reference ? [{ chatId: scope.chatId, id: reference.id, version: reference.version, ...(input.sourceQuote ? { quote: input.sourceQuote } : {}) }] : []),
      ...(fact ? { attributes: { ...fields.attributes, fact }, conditions: fact.conditions || [], subjectRefs: [fact.subjectId] } : {}) } });
  }
  const record = previous || await readMemory(ctx, scope, id, { historical: true }); if (!record) throw Error("记忆不可访问");
  if (input.action === "forget") throw Error("永久遗忘请使用宿主 memory 工具或实例的记忆管理入口；记忆 Plus 不申请永久删除权限。");
  if (["update", "revise"].includes(input.action)) return ctx.api.memory({ action: "revise", chatId: scope.chatId, id, expectedRevision: record.revision,
    changeType: input.changeType || "edit", patch: { content: input.content }, requestKey });
  throw Error("记忆操作无效");
}
module.exports = { initialize, beforeModel,
  learnedSkill: ctx => { const { storage, scope } = current(ctx); return skills.load(ctx, storage, scope); },
  afterModel: async ctx => { const { storage, scope } = current(ctx); scheduling.activity(storage, scope, ctx.hook?.requestId || ctx.message.id, false); }, replyDelivered, conversationBoundary,
  organize: async ctx => {
    if ((await ctx.api.getCapabilities?.())?.features?.conversationForks) throw Error("这批旧整理已结束，请从整理页继续");
    const { storage, scope } = current(ctx);
    return require("./unified-organizer.cjs").tool(ctx, storage, scope);
  },
  process: processScope, recover, recall: ctx => memory({ ...ctx, input: { ...ctx.input, action: "recall" } }), followup: async ctx => { const { storage, scope } = current(ctx); return followups.execute(ctx, storage, scope); }, list, manage, memory, handoffFollowup,
  importBundle: async ctx => { const legacy = require("./runtime.cjs"); await legacy.importBundle(ctx); const { storage, scope } = current(ctx);
    for (const row of storage.db.prepare("SELECT DISTINCT chat_id FROM channel_memories UNION SELECT chat_id FROM channel_documents").all()) await migrate(ctx, storage, { ...scope, chatId: row.chat_id });
    return { migrated: true, dreamPaused: true }; },
  stopping: async () => { await Promise.allSettled([...processing.values()]); close(); } };
