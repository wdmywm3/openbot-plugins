"use strict";
const { get, put, state, save, readMemory, hash } = require("./unified-state.cjs");
const { validateExtraction, nextRun } = require("./lib/features/channels/channel-dream-analysis.cjs");
const { isPrivateDreamScope } = require("./lib/features/channels/channel-dream-settings.cjs");
const running = new Map();
const materialPolicy = require("./unified-material-policy.cjs");
const retention = require("./unified-retention.cjs");
const experience = require("./unified-experience.cjs");
const { candidates, identity } = require("./unified-candidates.cjs");
const { countChanges } = require("./unified-run-counts.cjs");
const memePolicy = require("./unified-memes.cjs");
const impressionPolicy = require("./unified-profile-impressions.cjs");
const { normalizeProfile } = require("./lib/features/channels/channel-member-memory-statement.cjs");
function profileProposal(record, materials) {
  try {
    const originals = record.category === "profile" ? materials.filter(row => record.sources.some(ref => ref.id === row.id && ref.version === row.version)) : [];
    return normalizeProfile(record, originals, { verify: true });
  } catch (error) { if (error.code === "PROFILE_EVIDENCE") return null; throw error; }
}
const containsSecret = value => /-----BEGIN (?:RSA |EC |OPENSSH |DSA |)?PRIVATE KEY-----|\b(?:sk|sess)-[A-Za-z0-9_-]{20,}|(?:api[_-]?key|access[_-]?token|password)\s*[:=]\s*["']?[^\s"']{12,}/i.test(String(value));
const reviewPolicy = require("./unified-review-policy.cjs");
function proof(items, materials) {
  if (!Array.isArray(items) || !items.length || items.length > 10) throw Error("整理结果缺少原文依据");
  return items.map(item => {
    const source = materials.find(entry => entry.id === item?.id && typeof item.quote === "string" && item.quote.trim() && item.quote.length <= 1000 && entry.content.includes(item.quote));
    if (!source) throw Error("整理结果引用了未读或不匹配的原文");
    return { chatId: source.chatId, id: source.id, version: source.version, quote: item.quote };
  });
}
function recordFields(item, materials, privateChat, { scope, previous } = {}) {
  if (!item || !["experience", "matter"].includes(item.kind) || !privateChat && item.kind !== "experience"
    || typeof item.content !== "string" || !item.content.trim() || item.content.length > 16000 || containsSecret(item.content)) throw Error("经历或事项格式无效");
  if (item.kind === "matter" && !["goal", "question", "followup"].includes(item.subtype)) throw Error("事项子类型无效");
  const sources = proof(item.evidence, materials);
  if (item.kind === "matter" && !reviewPolicy.peerEvidence(sources, materials, scope)) throw Error("事项需要当前私聊对话方的原消息依据");
  if (item.kind === "experience" && sources.some(ref => materials.find(entry => entry.id === ref.id)?.source === "task_report")
    && !/报告/.test(item.content)) throw Error("任务报告不能改写成亲自观察的经历");
  if (item.kind === "matter" && item.progress !== undefined && !["active", "waiting", "completed", "canceled", "closed"].includes(item.progress)) throw Error("事项进度无效");
  if (item.kind !== "matter" && reviewPolicy.changed(item)) throw Error("经历不能安排自动复查");
  const attributes = reviewPolicy.attributes(item, previous?.attributes);
  if (reviewPolicy.changed(item)) {
    if (item.subtype !== "followup" && reviewPolicy.KEYS.some(key => attributes[key])) throw Error("自动复查需要 followup 事项");
    if (!reviewPolicy.peerEvidence(proof(item.reviewEvidence || item.evidence, materials), materials, scope)) throw Error("复查设置需要当前私聊对话方的明确原消息依据");
  }
  return { content: item.content, kind: item.kind, ...(item.kind === "matter" ? { subtype: item.subtype,
    progress: item.progress || "active", ...(scope?.chatId ? { subjectRefs: [scope.chatId.split(":private:")[1]] } : {}) } : {}),
    status: "active", tier: "working", sources, attributes };
}
async function plan(ctx, scope, parsed, materials, existing, { allowExperience = false, observedProfiles = [], impressionProposals = [], impressionHistory = [] } = {}) {
  const result = validateExtraction(parsed, materials, containsSecret), privateChat = isPrivateDreamScope(scope);
  const memes = parsed.memes ?? [];
  const memeFacts = memePolicy.facts(memes, materials, containsSecret);
  if (result.facts.length + memeFacts.length > 64) throw Error("本批最多提取 64 条事实与梗词");
  const validatedMemes = memeFacts.length
    ? validateExtraction({ facts: memeFacts, topics: [] }, materials, containsSecret).facts.map(item => ({ ...item, category: memePolicy.CATEGORY }))
    : [];
  if (parsed.records != null && (!Array.isArray(parsed.records) || parsed.records.length > 64)) throw Error("事项条目过多");
  if (parsed.updates != null && (!Array.isArray(parsed.updates) || parsed.updates.length > 32)) throw Error("事项更新过多");
  const policy = require("./unified-profile-policy.cjs");
  const admittedFacts = [...result.facts, ...validatedMemes].map(item => {
    if (item.profileSection || item.category || item.kind !== "fact" || !["explicit", "stable", "boundary"].includes(item.retention?.basis)) return item;
    const section = policy.sectionForSelfFact(item.fact);
    return section && (!item.subjectId || item.subjectId === item.fact.subjectId)
      ? { ...item, subjectId: item.fact.subjectId, profileSection: section } : item;
  }).map(item => ({
    item, admitted: retention.admission(item, materials, scope),
  })).filter(value => value.admitted);
  const records = [];
  let admittedExperiences = 0, omittedExperiences = 0;
  for (const item of parsed.records || []) {
    if (item?.kind === "experience") {
      let record;
      if (allowExperience && admittedExperiences < experience.MAX_RECORDS) {
        if (item.parts !== undefined) record = experience.record(item, materials, scope, containsSecret);
        else {
          const policy = experience.requestedPolicy(item, materials, scope);
          if (policy) record = { ...recordFields(item, materials, privateChat, { scope }), ...policy };
        }
      }
      if (!record) { omittedExperiences++; continue; }
      admittedExperiences++;
      records.push({ item, record });
    } else if (privateChat) {
      records.push({ item, record: recordFields(item, materials, privateChat, { scope }) });
    }
  }
  const impressions = impressionPolicy.records(impressionProposals, scope, materials, impressionHistory).filter(record => !containsSecret(record.content));
  const factRecords = [];
  const selfEvidence = (sources, subjectId) => !!subjectId && sources.length > 0 && sources.every(ref => {
    const source = materials.find(item => item.id === ref.id && item.version === ref.version);
    return source?.direction === "in" && !source.sender?.isBot && String(source.sender?.id || source.senderId || "") === subjectId;
  });
  const validateWatch = async record => {
    const id = record.attributes.watchActivityId; if (!id) return;
    if (!ctx.api.activities) throw Error("当前宿主不支持工作事项订阅");
    await ctx.api.activities({ action: "read", chatId: scope.chatId, id });
  };
  for (const { item, admitted } of admittedFacts) {
    const sources = proof(item.evidence, materials);
    if (!materialPolicy.factsAllowed(sources, materials)) continue;
    if ((item.kind === "preference" || item.profileSection) && item.fact?.assertion === "observed") continue;
    if ((item.kind === "preference" || item.profileSection || item.subjectId || item.fact?.subjectId) &&
      sources.every(ref => require("./unified-profile-usage.cjs").mediaOnly(ref.quote))) continue;
    const subjectId = item.category === memePolicy.CATEGORY ? ""
      : item.subjectId || item.fact?.subjectId || (item.kind === "preference" ? scope.chatId.split(":private:")[1] : "");
    if (item.fact && subjectId && item.fact.subjectId !== subjectId) throw Error("事实对象与画像对象不一致");
    if (item.kind === "preference" && (!subjectId || sources.some(ref => String(materials.find(source => source.id === ref.id)?.sender?.id || "") !== subjectId))) continue;
    if (item.kind === "preference" && privateChat && subjectId !== scope.chatId.split(":private:")[1]) continue;
    if (item.kind === "preference" && item.fact && item.fact.subjectId !== subjectId) continue;
    const profile = policy.profileAttributes({ ...item, subjectId }, sources, materials);
    const gender = item.fact?.facet === "性别" && impressionPolicy.basicGender(item, sources, materials);
    if (!gender && (item.fact?.facet === "性别" || item.profileSection === "identity" && /性别|(?:是|像|自述为?|自称为?)(?:一位|一个|一名)?(?:女生|男生|男性|女性|非二元)/u.test(item.content))) continue;
    if (gender) profile.profile = gender;
    if (!profile.profile && item.kind === "preference" && selfEvidence(sources, subjectId)) profile.profile = { basis: "self_report" };
    const content = gender ? gender.value : item.content;
    const fact = gender ? require("./lib/features/channels/channel-memory-write.cjs").factProjection({ ...item.fact, value: gender.value }, content) : item.fact;
    const record = profileProposal({ content, kind: gender ? "fact" : item.kind, tier: admitted.tier, status: admitted.status, expiresAt: admitted.expiresAt,
      category: item.category || (profile.profile || item.kind === "preference" ? "profile" : ""),
      subjectRefs: subjectId ? [subjectId] : [], conditions: item.fact?.conditions || [], sources,
      validFrom: item.validFrom || null, validTo: item.validTo || null, attributes: { ...admitted.attributes, ...(fact ? { fact } : {}), ...profile } }, materials);
    if (record) factRecords.push({ record, gender });
  }
  const full = await require("./unified-existing.cjs").resolveExisting(ctx, scope, existing,
    [...factRecords, ...records].map(({ record }) => record), { relatedIds: records.flatMap(({ item }) => Array.isArray(item.relatedIds) ? item.relatedIds : []) });
  const operations = [], before = [], known = new Map(full.map(item => [item.id, item]));
  const reserved = new Set([...result.revisions.map(item => item.supersedes.id), ...result.invalidations.map(item => item.id), ...(parsed.updates || []).map(item => item.id)]);
  for (const edit of result.revisions) if (["gender", "impression"].includes(known.get(edit.supersedes.id)?.attributes?.profile?.field)
    && !result.invalidations.some(row => row.id === edit.supersedes.id)) reserved.delete(edit.supersedes.id);
  const add = candidates(full, operations, before, reserved);
  const addField = record => impressionPolicy.addField(record, full, operations, before, reserved, `plugin:${ctx.plugin?.id || "memory"}`);
  for (const { record, gender } of factRecords) (gender ? addField : add)(record);
  if (observedProfiles.length || impressions.length) {
    const history = await require("./unified-existing.cjs").resolveExisting(ctx, scope, [], [...observedProfiles, ...impressions], { profileHistory: true });
    const actor = "plugin:" + (ctx.plugin?.id || "memory");
    const writable = old => ["active", "pending"].includes(old.status) && old.createdBy === actor && old.updatedBy === actor
      && !old.attributes?.retention?.protected && old.attributes?.profile?.basis !== "manual";
    for (const record of observedProfiles) {
      if (!containsSecret(record.content)) require("./unified-profile-usage.cjs").addRecord(record, history, operations, before, writable);
    }
    for (const record of impressions) {
      const related = history.filter(old => old.subjectRefs?.includes(record.subjectRefs[0]) && old.attributes?.profile?.field === "impression");
      if (related.every(writable)) impressionPolicy.addField(record, related, operations, before, reserved, actor);
    }
  }
  for (const item of result.revisions) {
    const old = known.get(item.supersedes.id);
    if (!old || old.revision !== item.supersedes.revision) throw Error("修订目标版本不在本次读取范围");
    if (old.attributes?.profile?.field === "gender" || old.attributes?.profile?.field === "impression") continue;
    if (old.category === memePolicy.CATEGORY) continue;
    const sources = item.reviewStatus === "pending" && !item.evidence?.length ? [] : proof(item.evidence, materials);
    if (["fact", "preference"].includes(old.kind) && sources.length && !materialPolicy.factsAllowed(sources, materials)) continue;
    const subjectId = old.subjectRefs?.[0] || old.attributes?.fact?.subjectId || (privateChat ? scope.chatId.split(":private:")[1] : "");
    if (old.kind === "preference" && (!selfEvidence(sources, subjectId) || item.fact && item.fact.subjectId !== subjectId)) continue;
    const profileSection = item.profileSection || old.attributes?.profile?.section;
    if (profileSection && item.reviewStatus === "pending") continue;
    const profile = require("./unified-profile-policy.cjs").profileAttributes({ ...item, kind: old.kind, subjectId, profileSection }, sources, materials);
    if (profileSection && item.fact && item.fact.subjectId !== subjectId) throw Error("画像修订不能改变所属成员");
    if (item.reviewStatus === "pending") {
      operations.push({ action: "create", record: { content: item.content, kind: old.kind, status: "pending", tier: old.tier,
        sources, attributes: { suggestedRevisionOf: { id: old.id, revision: old.revision }, changeType: item.changeType } } }); before.push(null); continue;
    }
    const attributes = { ...old.attributes, ...profile };
    if (item.fact) attributes.fact = item.fact; else delete attributes.fact;
    const revised = profileProposal({ ...old, category: profileSection || old.kind === "preference" ? "profile" : old.category,
      content: item.content, sources, attributes, conditions: item.fact?.conditions || old.conditions }, materials);
    if (!revised) continue;
    operations.push({ action: "revise", id: old.id, expectedRevision: old.revision, changeType: item.changeType,
      patch: { content: revised.content, ...(revised.kind !== old.kind ? { kind: revised.kind } : {}), sources, validFrom: item.validFrom || null, validTo: item.validTo || null,
        attributes: revised.attributes, ...(profileSection || old.kind === "preference" ? { category: "profile" } : {}),
        ...(item.fact ? { conditions: revised.conditions || [] } : {}) } }); before.push({ id: old.id, revision: old.revision });
  }
  for (const item of result.invalidations) {
    const old = known.get(item.id); if (!old || old.revision !== item.revision) throw Error("失效目标版本已变化");
    const sources = proof(item.evidence, materials);
    if (["fact", "preference"].includes(old.kind) && !materialPolicy.factsAllowed(sources, materials)) continue;
    if ((old.kind === "preference" || old.attributes?.profile) && !selfEvidence(sources, old.subjectRefs?.[0] || old.attributes?.fact?.subjectId)) continue;
    operations.push({ action: "transition", id: old.id, expectedRevision: old.revision, reason: "原始资料明确纠正", patch: { status: "invalidated" } }); before.push({ id: old.id, revision: old.revision });
  }
  const activeExperiences = new Set(full.filter(record => record.kind === "experience" && record.status === "active").map(identity));
  let working;
  for (const { item, record } of records) {
    if (item.relatedIds != null && (!Array.isArray(item.relatedIds) || item.relatedIds.length > 20 || item.relatedIds.some(id => typeof id !== "string" || !known.has(id)))) throw Error("关联记忆不在本次读取范围");
    await validateWatch(record);
    if (record.kind === "experience" && record.attributes.retention?.basis === experience.BASIS) {
      const key = identity(record);
      if (!activeExperiences.has(key)) {
        working ||= await retention.workingBudget(ctx, scope);
        if (!retention.fitsWorkingBudget(working, record.content.length)) { omittedExperiences++; continue; }
        working.count++; working.characters += record.content.length;
        activeExperiences.add(key);
      }
    }
    add(record);
  }
  if (parsed.updates != null && (!Array.isArray(parsed.updates) || parsed.updates.length > 32)) throw Error("事项更新过多");
  for (const item of parsed.updates || []) {
    const old = known.get(item.id); if (!old || old.revision !== item.revision) throw Error("事项更新版本已变化");
    const actual = await readMemory(ctx, scope, old.id);
    if (!actual || actual.kind !== "matter") throw Error("事项不可自动接续");
    if (item.reopen !== undefined && typeof item.reopen !== "boolean") throw Error("事项重新开启标记无效");
    const reopening = reviewPolicy.terminal(actual.progress) && ["active", "waiting"].includes(item.progress);
    if (reopening && (item.reopen !== true || !reviewPolicy.peerEvidence(proof(item.evidence, materials), materials, scope))) throw Error("已结束事项需要本人明确重新开启");
    // A finished task's old subscription is never resurrected by reopening it.
    const previous = reopening ? { ...actual, attributes: reviewPolicy.attributes({ nextReviewAt: null }, actual.attributes) } : actual;
    const record = recordFields({ ...actual, ...item, kind: "matter" }, materials, privateChat, { scope, previous });
    await validateWatch(record);
    operations.push({ action: "revise", id: old.id, expectedRevision: old.revision, changeType: "edit",
      patch: { content: record.content, subtype: record.subtype, progress: record.progress, sources: record.sources, attributes: record.attributes } }); before.push({ id: old.id, revision: old.revision });
  }
  const bounded = await retention.candidateBudget(ctx, scope, operations, before);
  const topics = result.topics.map(topic => ({ ...topic, sources: topic.sourceIds.map(id => {
    const source = materials.find(item => item.id === id);
    return { id, version: source.version };
  }) }));
  return { operations: bounded.operations, before: bounded.before, omitted: result.facts.length + memes.length - admittedFacts.length + omittedExperiences + bounded.omitted, style: privateChat && result.style && reviewPolicy.peerEvidence(proof(result.style.evidence, materials), materials, scope) ? result.style : null, topics,
    links: (parsed.records || []).filter(item => privateChat && item.kind === "matter").map(item => ({ content: item.content, relatedIds: item.relatedIds || [] })) };
}
async function commit(ctx, storage, scope, job, { onReceipt, fork = false, profile = false } = {}) {
  ctx.signal.throwIfAborted();
  const settings = state(storage, scope);
  if (job.trigger !== "manual" && !settings.settings.enabled) throw Error("自动整理已关闭，已保留进度");
  const planKey = `plus:${profile ? "profile-plan" : fork ? "fork-plan" : "plan"}:${scope.chatId}`;
  const prepared = get(storage, planKey);
  if (!prepared || prepared.runId !== job.runId) throw Error("整理检查点缺失");
  const obsolete = new Set(["MEMORY_FORGOTTEN_SOURCE", "MEMORY_SOURCE", "MEMORY_CONFLICT", "MEMORY_NOT_FOUND"]);
  let result;
  if (!prepared.individual) try {
    result = prepared.operations.length ? await ctx.api.memory({ action: "batch", chatId: scope.chatId, operations: prepared.operations,
      requestKey: `dream:${job.runId}:${prepared.after}` }) : { ok: true, items: [] };
  } catch (error) {
    if (fork || !obsolete.has(error.code) || profile && error.code !== "MEMORY_FORGOTTEN_SOURCE") throw error;
    // The rejected batch is atomic. Persist the fallback mode before individually admitting independent proposals.
    prepared.individual = true; put(storage, planKey, prepared);
  }
  const skipped = [];
  if (prepared.individual) {
    result = { ok: true, items: [] };
    for (let index = 0; index < prepared.operations.length; index++) {
      ctx.signal.throwIfAborted();
      try { result.items.push(await ctx.api.memory({ ...prepared.operations[index], chatId: scope.chatId,
        requestKey: `dream-item:${hash(`${job.runId}:${prepared.after}:${index}`)}` })); }
      catch (error) { if (!obsolete.has(error.code)) throw error; result.items.push(null); skipped.push({ index, code: error.code }); }
    }
  }
  if (!Array.isArray(result?.items) || result.items.length !== prepared.operations.length) throw Error("记忆变更回执不完整");
  result.items = result.items.map((item, index) => {
    if (item === null && prepared.individual && skipped.some(change => change.index === index)) return null;
    if (item?.forgotten) { skipped.push({ index, code: "forgotten" }); return null; }
    if (!item?.ok || !item.id || !Number.isSafeInteger(item.revision)) throw Error("记忆提交回执无效");
    return item;
  });
  // A replayed batch reports ok=false when one of its already committed records was subsequently forgotten.
  // Reconcile the remaining receipts without recreating the forgotten item or retrying the whole batch forever.
  if (!result.ok && !(result.replayed && skipped.some(item => item.code === "forgotten"))) throw Error("这批记录未能提交");
  for (const link of prepared.links || []) {
    const index = prepared.operations.findIndex(operation => operation.action === "create" && operation.record.content === link.content);
    if (index < 0 || !result.items[index]) continue;
    let current = result.items[index];
    for (const targetId of link.relatedIds) try { current = await ctx.api.memory({ action: "relate", chatId: scope.chatId, id: current.id,
      expectedRevision: current.revision, targetId, kind: "related", requestKey: `dream-link:${hash(`${job.runId}:${prepared.after}:${index}:${targetId}`)}` }); }
    catch (error) { if (!obsolete.has(error.code)) throw error; skipped.push({ index, targetId, code: error.code }); }
    result.items[index] = current;
  }
  ctx.signal.throwIfAborted();
  storage.db.exec("SAVEPOINT plus_commit");
  try {
  const auditKey = `plus:undo:${scope.chatId}:${job.runId}`;
  const audit = get(storage, auditKey, []);
  for (let i = 0; i < result.items.length; i++) {
    const item = result.items[i];
    if (!item) continue;
    if (!audit.some(old => old.id === item.id && old.afterRevision === item.revision)) audit.push({ id: item.id, afterRevision: item.revision,
      beforeRevision: prepared.before[i]?.revision || null });
  }
  put(storage, auditKey, audit);
  const live = state(storage, scope);
  const pending = !fork && !profile && prepared.after < job.upper;
  if (!profile) save(storage, scope, { ...(fork ? { lastRun: Date.now() } : { cursor: prepared.after, checkpointAt: Date.now(), job: pending ? { ...job, prepared: false } : null,
    ...(!pending ? { lastRun: Date.now(), nextRun: nextRun(live.settings, Date.now()) } : {}) }), error: "", failures: 0, retryAt: 0,
    ...(prepared.style && !live.styleLocked ? { style: { ...prepared.style, updatedAt: Date.now() } } : {}) });
  require("./unified-topics.cjs").merge(storage, scope, prepared.topics, prepared.operations, result.items);
  const savedCount = result.items.filter(Boolean).length;
  if (savedCount) storage.dreamRepository.runs.change(scope, job.runId, countChanges(prepared.operations, result.items));
  if (skipped.length) storage.dreamRepository.runs.trace(scope, job.runId, "proposals_skipped", { text: JSON.stringify(skipped) });
  if (!pending) storage.dreamRepository.runs.finish(scope, job.runId, "completed");
  // Never keep a second mutable copy of committed memory bodies in a strategy checkpoint.
  storage.db.prepare("DELETE FROM plugin_meta WHERE key=?").run(planKey);
  if (prepared.omitted) storage.dreamRepository.runs.trace(scope, job.runId, "proposals_skipped", { text: JSON.stringify({ code: "retention", count: prepared.omitted }) });
  const receipt = { completed: !pending, pending, saved: savedCount, skipped: skipped.length + (prepared.omitted || 0), runId: job.runId };
  const observations = require("./unified-profile-observations.cjs");
  observations.append(storage, scope, prepared.profileHints);
  if (prepared.usageEntries || prepared.impressionEntries)
    observations.importLegacy(storage, scope, live.scanStart?.cursor || 0, Date.now(), prepared.usageEntries, prepared.impressionEntries);
  if (Array.isArray(prepared.memoryUsageUpdates) && prepared.memoryUsageUpdates.length) {
    const updatedAt = Date.now();
    for (const entry of prepared.memoryUsageUpdates) {
      const scoreKey = `plus:score:${entry.id}:${entry.revision}`, previous = get(storage, scoreKey, { selected: 0, used: 0, misapplied: 0 });
      put(storage, scoreKey, { ...previous, selected: previous.selected + 1, used: previous.used + Number(entry.outcome === "used"),
        misapplied: previous.misapplied + Number(entry.outcome === "misapplied"), updatedAt });
    }
  }
  if (Array.isArray(prepared.assessedAnswerIds) && prepared.assessedAnswerIds.length) {
    const answerSet = new Set(prepared.assessedAnswerIds), prefix = `plus:turn:${scope.chatId}:`;
    for (const row of storage.db.prepare("SELECT key,value_json FROM plugin_meta WHERE key LIKE 'plus:turn:%'").all()) {
      if (!row.key.startsWith(prefix)) continue;
      const turn = JSON.parse(row.value_json);
      if (!turn.assessed && answerSet.has(turn.answerMessageId)) put(storage, row.key, { ...turn, assessed: true, viaFork: true, failures: 0, retryAt: 0 });
    }
  }
  onReceipt?.(receipt);
  storage.db.exec("RELEASE plus_commit");
  return receipt;
  } catch (error) { storage.db.exec("ROLLBACK TO plus_commit; RELEASE plus_commit"); throw error; }
}
async function run(ctx, storage, scope, trigger = "manual") {
  return require("./unified-organizer.cjs").run(ctx, storage, scope, trigger);
}
module.exports = { run, running, plan, commit, recordFields, containsSecret };
