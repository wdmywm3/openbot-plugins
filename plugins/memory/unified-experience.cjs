"use strict";
const { human, delivered } = require("./unified-material-policy.cjs");
const { admission, usefulReason, VERSION } = require("./unified-retention.cjs");

const BASIS = "observed";
const MAX_RECORDS = 8;
const MAX_PART_CHARACTERS = 220;
const PARTS = ["heard", "did", "learned"];
function prompt(hasHuman, hasReplies) {
  const kinds = PARTS.filter(kind => kind === "did" ? hasReplies : hasHuman);
  const rules = [
    "从当前 Bot 自己的视角整理以后有用的亲历。同一件事合写一条。略过寒暄、例行问答、能力介绍和纯发送状态。",
    `最多 ${MAX_RECORDS} 条。每条 records 使用 {kind:"experience",parts:[{kind:"${kinds.join("|")}",text:"我……",evidence:[{id,quote}]}],retention:{basis:"${BASIS}",reason:"这段经历将帮助我在什么场景做什么"}}。每种片段至多一段，以「我」开头，最多 ${MAX_PART_CHARACTERS} 字，附 1 至 3 条本批逐字摘录。`,
  ];
  if (hasHuman && hasReplies) rules.push("真人明确要求记住已送达的结果时，basis 用 explicit。真人说明未完事项需要这个结果时，可用 ongoing。两者都在 retention.sourceId 填说明用途的真人消息编号，依据须包含该原话和实际送达的回复。");
  if (hasHuman) rules.push("heard 引用真人原话，写清听谁说了什么。转述、计划和猜测保留原意。learned 引用真人的纠正、反馈或结果，写明做法和适用条件。");
  if (hasReplies) rules.push("did 至少引用一条已送达的机器人回复。完成自述只能证明我曾这样报告，外部结果另需能证实它的原话。");
  rules.push("不捏造情绪或承诺，不改写用户偏好和权限。");
  return rules.join("\n");
}

function requestedPolicy(item, materials, scope) {
  const purpose = item.retention;
  if (!/^我/u.test(item.content || "") || !["explicit", "ongoing"].includes(purpose?.basis)
    || !purpose.sourceId || !Array.isArray(item.evidence)) return null;
  const supported = admission({ ...item, evidence: item.evidence.filter(ref => ref?.id === purpose.sourceId) }, materials, scope);
  if (!supported || !item.evidence.some(ref => materials.some(source => source.id === ref?.id && delivered(source)))) return null;
  supported.attributes.retention.sourceId = purpose.sourceId;
  return supported;
}

function record(item, materials, scope, containsSecret) {
  const reason = usefulReason(item.retention?.reason);
  if (!reason || containsSecret(reason) || !Array.isArray(item.parts)
    || !item.parts.length || item.parts.length > PARTS.length) return null;
  const parts = new Map(), refs = new Map();
  let observedAt = 0;
  for (const part of item.parts) {
    const text = typeof part?.text === "string" ? part.text.trim() : "";
    if (!PARTS.includes(part?.kind) || parts.has(part.kind) || !/^我/u.test(text) || text.length > MAX_PART_CHARACTERS
      || containsSecret(text) || text.includes("\0") || !Array.isArray(part.evidence) || !part.evidence.length || part.evidence.length > 3) return null;
    const evidence = [];
    for (const ref of part.evidence) {
      const quote = ref?.quote;
      if (typeof quote !== "string" || !quote.trim() || quote.length > 1000 || quote.includes("\0") || containsSecret(quote)) return null;
      const source = materials.find(source => source.id === ref.id && source.chatId === scope.chatId && source.version
        && (human(source) || delivered(source)) && source.content.includes(quote));
      if (!source) return null;
      evidence.push(source);
      const stored = { chatId: source.chatId, id: source.id, version: source.version, quote };
      refs.set(JSON.stringify(stored), stored);
      observedAt = Math.max(observedAt, Number(source.createdAt) || 0);
    }
    if (part.kind === "heard" && !evidence.every(human) || part.kind === "did" && !evidence.some(delivered)
      || part.kind === "learned" && !evidence.some(human)) return null;
    parts.set(part.kind, text);
  }
  const content = PARTS.map(kind => parts.get(kind)).filter(Boolean).join("\n"), sources = [...refs.values()];
  const policy = item.retention.basis === BASIS ? { status: "active", tier: "working",
    attributes: { retention: { version: VERSION, basis: BASIS, reason, protected: false, observedAt } } }
    : requestedPolicy({ content, retention: item.retention, evidence: sources }, materials, scope);
  return policy && { kind: "experience", content, sources, ...policy };
}

module.exports = { BASIS, MAX_RECORDS, PROMPT: prompt(true, true), prompt, record, requestedPolicy };
