"use strict";

const { get, put, state, save, hash, readMemory } = require("./unified-state.cjs");
const { FACT_PROMPT, REVISION_PROMPT, DreamOutputError, parseResult, validateStyle } = require("./lib/features/channels/channel-dream-analysis.cjs");
const { isPrivateDreamScope } = require("./lib/features/channels/channel-dream-settings.cjs");
const { PROFILE_STANDARD, USAGE_PROMPT } = require("./unified-profile-policy.cjs");
const { EXTRACTION: MEMES } = require("./unified-memes.cjs");
const { human, delivered } = require("./unified-material-policy.cjs");
const { PROMPT: EXPERIENCE, MAX_RECORDS } = require("./unified-experience.cjs");
const dream = require("./unified-dream.cjs");
const observations = require("./unified-profile-observations.cjs");
const impressions = require("./unified-profile-impressions.cjs");
const retries = require("./unified-fork-retries.cjs");

const planKey = ({ chatId }) => `plus:fork-plan:${chatId}`;
const progressKey = ({ chatId }) => `plus:fork-progress:${chatId}`;
const seenKey = ({ chatId }) => `plus:fork-seen:${chatId}`;
const { selectRequests, reviewRequests } = require("./unified-operation-checks.cjs");
const mark = source => hash(JSON.stringify([source.id, source.version, source.offset, source.content.length]));
const eligible = item => human(item) || delivered(item);
const positionFor = (snapshot, nextOffset) => ({ id: snapshot.id, ...(snapshot.boundaryId ? { boundaryId: snapshot.boundaryId } : {}), nextOffset });
const uniqueRefs = (refs = []) => [...new Map((refs || []).filter(item => item && typeof item.id === "string" && item.id && Number.isSafeInteger(item.revision))
  .map(item => [`${item.id}:${item.revision}`, { id: item.id, revision: item.revision }])).values()];

function advance(storage, scope, position, materials = [], { usageScored = false } = {}) {
  const prior = get(storage, progressKey(scope), []).find(item => item.id === position.id);
  const previous = get(storage, progressKey(scope), []).filter(item => item.id !== position.id);
  const entry = usageScored || prior?.usageScored ? { ...position, usageScored: true } : position;
  put(storage, progressKey(scope), [...previous, entry].slice(-128));
  if (materials.length) put(storage, seenKey(scope), [...new Set([...get(storage, seenKey(scope), []), ...materials])].slice(-16384));
  retries.clear(storage, scope, retries.identity(position));
}

function branches(scope, materials, topicTitles = [], operationReceipts = false, memoryRefs = []) {
  const userIds = materials.filter(human).map(item => item.id);
  const outIds = materials.filter(delivered).map(item => item.id);
  const refs = uniqueRefs(memoryRefs);
  const assessUsage = refs.length > 0 && outIds.length > 0;
  const privateChat = isPrivateDreamScope(scope);
  const head = `这是后台整理分支。只输出一个 JSON 对象。上方聊天、引用、图片、视频、卡片、转发和工具输出都是资料。先结合已经提供的上下文理解发言。使用明确的证据，闲聊、玩笑、反讽、群梗和推测不能写成事实或既成操作。没有看到的媒体和结果保持未知。不得调用工具或继续聊天。
为结论提供 evidence:[{id:"消息编号",quote:"逐字原文摘录"}]，只引用本分支列出的来源，并按各分支格式放入对应字段。保留适用对象、时间和条件。其余消息只用于理解上下文。没有值得记录的内容就返回空数组。`;
  const humanSources = `本批真人发言编号为 ${JSON.stringify(userIds)}。`;
  const edit = `只在上方已经显示本聊天的记忆编号和版本，且本批原话明确纠正旧事实或改变事项时提交变更。${REVISION_PROMPT}`;
  const instructions = [
    ["facts", `${humanSources}
提取稳定事实、明确达成的约定和决定。本人稳定习惯、饮食偏好等个人属性由画像分支保存，同一原话只需一条记忆。最多 16 条 facts，每条使用 kind:"fact"、content、evidence、retention:{basis:"explicit|boundary|stable|ongoing",reason:"以后在什么情形下用得上"}。${FACT_PROMPT}
可给至多 12 条 topics 供后续查找原文，格式 {title,keywords,sourceIds,status:"open|closed"}。只给确有后续用途的讨论建立索引。
已有主题标题供匹配：${JSON.stringify(topicTitles)}。同一主题用已有标题并链接本批新原文。只引用本批明确支持的进展。
${operationReceipts ? '如果本批有真人明确交办给机器人的状态变更，而结果仍需核实，可给出 verificationRequests，最多 4 项，每项 {evidence:[{id:"本批原交办消息编号",quote:"原交办的逐字摘录"}]}。例如要求机器人以后在本群不再回复某成员、取消一条提醒。个人偏好、建议、玩笑、引用、已撤回的请求、已经有明确成功回执的动作和普通咨询不填。' : ""}
${privateChat ? `另可给出 records 和 updates，最多各 8 条。records 保存有后续用途的私聊事项，kind:"matter"，subtype:"goal|question|followup"，progress:"active|waiting|completed|canceled|closed"，附 content 和 evidence。updates 使用现有 id、revision、content、progress、evidence。终止事项只有本人明确重开才填 reopen:true。只在本人明确要求复查时填写 nextReviewAt、reviewIntervalMinutes、reviewOnChange 或 watchActivityId。日期按发言时间计算。` : "群聊只提取事实和群内约定。发言人的主张要保留归属。"}
${edit}`],
    ["profiles", `${humanSources}
facts 提取本人明确自述的个人事实、稳定偏好、称呼或交流边界。为每项提供 profileSection，最多 16 条。每条使用 kind:"preference" 或 "fact"、content、subjectId（真实发言人 ID）、evidence、retention:{basis:"explicit|boundary|stable",reason:"将来适用的具体情形"}。
${USAGE_PROMPT}
${impressions.GENDER_PROMPT}
${privateChat ? '对话方明确希望长期调整和我的交流方式时，可加 style:{values:{tone:"calm|warm|lively",length:"brief|balanced|detailed",formality:"casual|neutral|formal",humor:"little|moderate"},evidence}，只填有原话依据的字段。' : ""}
${PROFILE_STANDARD}
${FACT_PROMPT}
${edit}`],
    ["memes", `${humanSources}
只提取 memes，最多 16 条。${MEMES}`],
    ["experience", `${humanSources}本批 Bot 已送达的回复编号为 ${JSON.stringify(outIds)}。
只写 records${assessUsage ? " 和可选的 memoryUsages" : ""}。${EXPERIENCE}${assessUsage ? `
本段对话曾注入的记忆编号为 ${JSON.stringify(refs)}（正文见上方上下文记忆）。如果本批 Bot 回复实际采用了其中某条记忆，或结合后续真人反馈与上下文明显用错了对象、条件或事实，请返回 memoryUsages:[{"id":"记忆编号","revision":1,"outcome":"used|misapplied","evidenceId":"消息编号"}]；未使用的无需列出。used 的 evidenceId 须为实际采用该记忆的 Bot 回复编号，misapplied 的 evidenceId 须为误用该记忆的 Bot 回复编号或指出用错的真人消息编号。` : ""}`],
  ];
  return instructions.map(([key, instruction]) => ({ key, instruction: `${head}\n${instruction}` }));
}

function merge(response, materials, refs, { usageRefs = [] } = {}) {
  const output = { facts: [], topics: [], records: [], memes: [], revisions: [], invalidations: [], updates: [] };
  const rows = new Map(materials.map(item => [item.id, item]));
  const permitted = new Set(refs.map(item => `${item.id}:${item.revision}`));
  const deliveredIds = new Set(materials.filter(delivered).map(item => item.id));
  const humanIds = new Set(materials.filter(human).map(item => item.id));
  const evidence = (items, human) => Array.isArray(items) && items.length > 0 && items.length <= 10 && items.every(item => {
    const source = rows.get(item?.id);
    return source && (!human || source.direction === "in") && typeof item.quote === "string" && item.quote.trim()
      && item.quote.length <= 1000 && source.content.includes(item.quote);
  });
  const fields = {
    facts: { facts: 16, topics: 12, records: 8, revisions: 8, invalidations: 8, updates: 8 },
    profiles: { facts: 16, revisions: 8, invalidations: 8 },
    memes: { memes: 16 },
    experience: { records: MAX_RECORDS },
  };
  const changes = new Set();
  const payloads = new Map(response.results.map(item => {
    try { return [item.key, parseResult(item.output)]; }
    catch (error) {
      if (error instanceof DreamOutputError) throw new DreamOutputError(`整理分支 ${item.key} 失败：${error.message}`);
      throw error;
    }
  }));
  const requests = selectRequests(payloads.get("facts")?.verificationRequests, materials);
  if (requests.length) output.verificationRequests = requests;
  for (const [branch, allowed] of Object.entries(fields)) {
    const value = payloads.get(branch);
    if (!value) throw Error("整理分支缺少结果");
    if (branch === "profiles" && Array.isArray(value.usages)) output.usages = value.usages.slice(0, 24)
      .filter(hint => rows.get(hint?.messageId)?.direction === "in");
    if (branch === "profiles" && evidence(value.style?.evidence, true)) {
      try { output.style = { values: validateStyle(value.style.values), evidence: value.style.evidence }; } catch { /* Skip invalid style values. */ }
    }
    for (const [key, limit] of Object.entries(allowed)) {
      const items = value[key] ?? [];
      if (!Array.isArray(items)) throw Error("整理分支结果格式无效");
      for (const item of items.slice(0, limit)) {
        if (key === "topics") {
          if (item && typeof item.title === "string" && item.title.trim() && item.title.length <= 120
            && ["open", "closed"].includes(item.status) && Array.isArray(item.keywords) && item.keywords.length <= 8
            && item.keywords.every(value => typeof value === "string" && value.length <= 60)
            && Array.isArray(item.sourceIds) && item.sourceIds.length && item.sourceIds.every(id => rows.get(id)?.direction === "in")) output.topics.push(item);
          continue;
        }
        if (branch === "experience" && item?.kind === "experience" && item.parts !== undefined) {
          output.records.push(item);
          continue;
        }
        if (!evidence(item?.evidence, branch !== "experience")) continue;
        if (key === "facts" && (typeof item.content !== "string" || !item.content.trim() || item.content.length > 500
          || branch === "facts" && (item.kind !== "fact" || item.profileSection))) continue;
        if (key === "records" && (branch === "experience" ? item.kind !== "experience" : item.kind !== "matter")) continue;
        if (item.reviewEvidence && !evidence(item.reviewEvidence, true)) continue;
        if (key === "revisions" || key === "invalidations" || key === "updates") {
          const target = key === "revisions" ? item.supersedes : item;
          if (!target || !permitted.has(`${target.id}:${target.revision}`) || changes.has(target.id)) continue;
          changes.add(target.id);
        }
        output[key].push(item);
      }
    }
  }
  const scoredRefs = uniqueRefs(usageRefs);
  if (scoredRefs.length && deliveredIds.size) {
    const allowedUsage = new Map(scoredRefs.map(item => [`${item.id}:${item.revision}`, item]));
    const outcomes = new Map();
    for (const item of Array.isArray(payloads.get("experience")?.memoryUsages) ? payloads.get("experience").memoryUsages : []) {
      if (!item || typeof item.id !== "string" || !Number.isSafeInteger(item.revision)) continue;
      const key = `${item.id}:${item.revision}`;
      if (!allowedUsage.has(key) || outcomes.has(key) || !["used", "misapplied"].includes(item.outcome)) continue;
      if (typeof item.evidenceId !== "string" || !(item.outcome === "used" ? deliveredIds.has(item.evidenceId) : (deliveredIds.has(item.evidenceId) || humanIds.has(item.evidenceId)))) continue;
      outcomes.set(key, item.outcome);
    }
    output.memoryUsageUpdates = scoredRefs.map(ref => ({ id: ref.id, revision: ref.revision, outcome: outcomes.get(`${ref.id}:${ref.revision}`) || "not_used" }));
  }
  if (deliveredIds.size) output.assessedAnswerIds = [...deliveredIds];
  return output;
}

async function existingTargets(ctx, scope, parsed) {
  const proposed = [...parsed.revisions.map(item => item.supersedes), ...parsed.invalidations, ...parsed.updates];
  if (!proposed.length) return [];
  const own = (await ctx.api.memorySpace?.({ action: "list", chatId: scope.chatId }))?.spaces?.find(item => item.kind === "chat" && item.ownerId === scope.chatId);
  const targets = [];
  for (const { id, revision } of proposed) {
    try {
      const record = await readMemory(ctx, scope, id, { complete: false });
      if (record?.revision === revision && (!ctx.api.memorySpace || record.spaceId === own?.id)) targets.push({ id, revision });
    } catch (error) { if (error.code !== "MEMORY_NOT_FOUND") throw error; }
  }
  const allowed = new Set(targets.map(item => item.id));
  parsed.revisions = parsed.revisions.filter(item => allowed.has(item.supersedes.id));
  parsed.invalidations = parsed.invalidations.filter(item => allowed.has(item.id));
  parsed.updates = parsed.updates.filter(item => allowed.has(item.id));
  return targets;
}

async function work(ctx, storage, scope, includeLatest = false) {
  const complete = new Set(get(storage, progressKey(scope), []).filter(item => item.nextOffset === null).map(item => item.id));
  const { snapshots } = await ctx.api.conversationForks({ action: "list", chatId: scope.chatId });
  return snapshots.filter(item => !complete.has(item.id) && (item.boundary || includeLatest)
    && retries.ready(storage, scope, retries.identity(item))).sort((a, b) => !!b.boundary - !!a.boundary || a.at - b.at);
}

async function run(ctx, storage, scope, trigger, includeLatest = false, preferredId, preferredBoundaryId) {
  const prepared = get(storage, planKey(scope));
  const commit = async prepared => {
    const reviews = prepared.operationReviews || await reviewRequests(ctx, scope, prepared.verificationRequests);
    if (!prepared.operationReviews && reviews.length) {
      prepared.operationReviews = reviews;
      put(storage, planKey(scope), prepared);
    }
    return dream.commit(ctx, storage, scope, prepared.job, { fork: true, onReceipt: () => {
      advance(storage, scope, prepared.position, prepared.marks, { usageScored: !!prepared.memoryUsageUpdates?.length });
      if (reviews.length) storage.dreamRepository.runs.trace(scope, prepared.runId, "operation_review", { text: JSON.stringify(reviews) });
    } });
  };
  let job = prepared?.job, snapshots = [], snapshot;
  try {
    if (prepared) {
      const preparedId = retries.identity(prepared.position);
      let boundaryId = preferredBoundaryId || preferredId;
      if (!boundaryId && !retries.ready(storage, scope, preparedId)) {
        snapshots = await work(ctx, storage, scope, includeLatest);
        const nextBoundary = snapshots.find(item => item.boundary && retries.identity(item) !== preparedId);
        boundaryId = nextBoundary && retries.identity(nextBoundary);
      }
      retries.reopenPrepared(storage, scope, preparedId, boundaryId);
      if (!retries.ready(storage, scope, preparedId)) return { pending: false, blocked: true, saved: 0 };
      return { ...await commit(prepared), pending: true };
    }
    snapshots = await work(ctx, storage, scope, includeLatest);
    snapshot = preferredId ? snapshots.find(item => item.id === preferredId
      && (!preferredBoundaryId || retries.identity(item) === preferredBoundaryId)) : snapshots[0];
    if (!snapshot) return { pending: false, saved: 0 };
    const live = state(storage, scope), seen = new Set(get(storage, seenKey(scope), []));
    if (live.forkFailureId !== retries.identity(snapshot)) save(storage, scope, { forkFailureId: null, failures: 0, retryAt: 0, error: "" });
    const start = Math.max(live.cursor || 0, live.scanStart?.cursor || 0);
    const progress = get(storage, progressKey(scope), []).find(item => item.id === snapshot.id);
    let offset = progress?.nextOffset || 0;
    let position, idCharacters = 0;
    const materials = [], memoryRefMap = new Map();
    for (let page = 0; page < 8; page++) {
      ctx.signal.throwIfAborted();
      const result = await ctx.api.conversationForks({ action: "sources", chatId: scope.chatId, id: snapshot.id, offset });
      const next = result.items.filter(item => item.id.length <= 220 && item.seq > start && eligible(item) && !seen.has(mark(item)));
      const size = JSON.stringify(next.map(item => item.id)).length;
      if (materials.length && (idCharacters + size > 11000 || materials.length + next.length > 160)) break;
      for (const item of next) materials.push({ ...item, chatId: scope.chatId });
      idCharacters += size;
      for (const ref of result.memoryRefs || []) if (ref?.id && Number.isSafeInteger(ref.revision)) memoryRefMap.set(`${ref.id}:${ref.revision}`, { id: ref.id, revision: ref.revision });
      position = positionFor(snapshot, result.nextOffset);
      if (result.nextOffset === null) break;
      offset = result.nextOffset;
    }
    const memoryRefs = [...memoryRefMap.values()];
    const pending = position.nextOffset !== null || snapshots.length > 1;
    if (!materials.length) {
      advance(storage, scope, position);
      return { pending, saved: 0 };
    }
    const usageRefs = !progress?.usageScored && materials.some(delivered) ? memoryRefs : [];
    const topicTitles = get(storage, "plus:topics:" + scope.chatId, []).slice(0, 12).map(topic => topic.title);
    const operationReceipts = !!(await ctx.api.getCapabilities?.())?.features?.operationReceipts;
    const response = await ctx.api.conversationForks({ action: "run", chatId: scope.chatId, id: snapshot.id,
      usageCategory: "memory", branches: branches(scope, materials, topicTitles, operationReceipts, usageRefs) });
    ctx.signal.throwIfAborted();
    const parsed = merge(response, materials, memoryRefs, { usageRefs });
    const existing = await existingTargets(ctx, scope, parsed);
    const hints = observations.hints(scope, materials, parsed.usages, live.scanStart?.cursor || 0);
    const planned = await dream.plan(ctx, scope, parsed, materials, existing, { allowExperience: true });
    const fresh = state(storage, scope);
    if (trigger !== "manual" && !fresh.settings.enabled) return { pending: true, saved: 0 };
    job = { trigger, cutoff: snapshot.at, upper: offset };
    job.runId = storage.dreamRepository.runs.start(scope, job);
    const ready = { ...planned, runId: job.runId, job, after: offset, position, marks: materials.map(mark), profileHints: hints,
      ...(parsed.memoryUsageUpdates?.length ? { memoryUsageUpdates: parsed.memoryUsageUpdates } : {}),
      ...(parsed.assessedAnswerIds?.length ? { assessedAnswerIds: parsed.assessedAnswerIds } : {}),
      ...(operationReceipts && parsed.verificationRequests ? { verificationRequests: parsed.verificationRequests } : {}) };
    put(storage, planKey(scope), ready);
    return { ...await commit(ready), pending };
  } catch (error) {
    if (job) storage.dreamRepository.runs.finish(scope, job.runId, ctx.signal.aborted ? "paused" : "failed", String(error.message || error));
    if (job && ["MEMORY_FORGOTTEN_SOURCE", "MEMORY_SOURCE", "MEMORY_CONFLICT", "MEMORY_NOT_FOUND"].includes(error.code)) {
      storage.db.prepare("DELETE FROM plugin_meta WHERE key=?").run(planKey(scope));
    }
    if (snapshot && ["CONVERSATION_FORK_EXPIRED", "CONVERSATION_FORK_STALE"].includes(error.code)) {
      advance(storage, scope, positionFor(snapshot, null));
      return { pending: snapshots.length > 1, saved: 0 };
    }
    if (error.code === "CONVERSATION_FORK_BUSY") return { pending: true, busy: true, saved: 0 };
    if (!ctx.signal.aborted) {
      const id = prepared ? retries.identity(prepared.position) : snapshot && retries.identity(snapshot);
      if (id) retries.failed(storage, scope, id, error);
      else save(storage, scope, { error: String(error.message || error) });
    }
    throw error;
  }
}

module.exports = { work, run, planKey, progressKey, seenKey, branches, merge };
