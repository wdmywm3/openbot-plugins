"use strict";
const { admit } = require("./unified-material-policy.cjs");
const { genderValue } = require("./lib/features/channels/channel-member-memory-proof.cjs");

const GENDER_PROMPT = `性别属于基础资料，只有本人明确表述时才给 facts，使用 profileSection:"identity" 和 fact:{subjectId,facet:"性别",value:"本人的性别表述",assertion:"self"}。昵称、头像、声线、称谓或他人猜测都不提供性别依据。`;

function sampleGenderSource(row, subject) { return admit(row) && !row.forwarded && row.direction === "in" && !row.sender?.isBot && String(row.sender?.id) === subject; }
function basicGender(item, sources, materials) {
  if (item.fact?.facet !== "性别" || item.fact.assertion !== "self") return null;
  const original = sources.filter(ref => materials.some(row => row.id === ref.id && sampleGenderSource(row, item.fact.subjectId)
    && String(row.content).includes(ref.quote) && genderValue(item.fact.value, [row.content])));
  const value = genderValue(item.fact.value, original.map(r => r.quote));
  return value ? { section: "identity", field: "gender", value, basis: "self_report" } : null;
}
function addField(record, existing, operations, before, reserved, actor) {
  const field = record.attributes.profile.field, who = record.subjectRefs[0];
  const old = existing.filter(r => r.category === "profile" && r.subjectRefs?.length === 1 && r.subjectRefs[0] === who && r.attributes?.profile?.field === field)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (!old) {
    if (!operations.some(op => op.record?.attributes?.profile?.field === field && op.record.subjectRefs[0] === who)) {
      operations.push({ action: "create", record }); before.push(null);
    }
    return;
  }
  if (reserved.has(old.id) || old.createdBy !== actor || old.updatedBy !== actor || old.attributes.profile.basis === "manual"
    || old.sources?.every(ref => record.sources.some(r => r.id === ref.id && r.version === ref.version)) && old.sources?.length === record.sources.length
    || record.attributes.retention?.observedAt <= (old.attributes.retention?.observedAt || 0)
    || field === "gender" && old.attributes.profile.value === record.attributes.profile.value) return;
  reserved.add(old.id);
  const correction = field === "gender" && record.sources.some(ref => /更正|纠正|说错|写错/u.test(ref.quote || ""));
  const changeType = correction ? "correction" : "change";
  operations.push({ action: "revise", id: old.id, expectedRevision: old.revision, changeType, patch: {
    content: record.content, sources: record.sources, attributes: { ...old.attributes, ...record.attributes },
    ...(changeType === "change" ? { validFrom: record.validFrom || record.attributes.retention.observedAt } : {}) } });
  before.push({ id: old.id, revision: old.revision });
}
module.exports = { GENDER_PROMPT, basicGender, addField };
