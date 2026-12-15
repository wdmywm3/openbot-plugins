"use strict";

const PROMPT = "本人明确陈述、持续适用、将来有具体用途且遗失后代价高的事实，即使少用也应按需长期保存。用 kind=fact，subjectId 填发言人，content 沿用完整原句。retention.basis 用 stable，reason 写将来何时如何使用。在 retention 内填 lookup:{object,attribute,value,anchor,loss,cues,conditions}。object 是具体对象，attribute 用可复用的属性名，value 是取值，anchor 摘出支持这一关系长期成立的短语。对象、取值、依据和条件均须能在原话中找到。loss 说明遗失的具体后果。cues 给 1 至 4 个问该属性的短说法，省去对象和答案。临时情况、猜测、转述、敏感资料不填。明确变更或纠正用原条目的 revisions，lookup 放在修订项中，只需新 value 和 anchor。未见原编号时，仅在原话明确改变或纠正时给新事实的 lookup 加 changeType=change 或 correction。";

const uncertain = /[?？]|暂时|临时|这次|今天|刚才|可能|大概|猜|也许|好像|似乎|应该|记不清|不确定|据说|听说|转述|转发|据称|别人|(?:他|她|朋友)说|如果|假如|打算|准备|以前|曾经|上次|别记|不要记|忘掉|忘了吧|说不定|(?:吧|吗|呢)[。！!]*$/u;
const sensitive = /密码|口令|验证码|密钥|令牌|凭证|身份证|银行卡|信用卡|助记词|私钥|门禁码|已隐藏|(?:api[_ -]?key|token|bearer|cookie|password|secret|private key)\b|\d{11,}|(?:sk|sess)-[\w-]{16,}/iu;
const clean = (value, max, min = 1) => typeof value === "string" && value.trim().length >= min && value.length <= max
  && !/[\x00-\x1f<>]/u.test(value) && !sensitive.test(value);
const bounded = (items, max, length) => Array.isArray(items) && items.length <= max && items.every(text => clean(text, length));
const normalize = value => String(value || "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}]+/gu, "");
const owner = row => row.subjectRefs?.length === 1 ? row.subjectRefs[0] : !row.subjectRefs?.length && row.createdBy?.startsWith("user:") ? row.createdBy.slice(5) : "";
function original(source, subject, scope) {
  return !!subject && source?.version && (!source.chatId || source.chatId === scope.chatId)
    && !source.forwarded && !source.parts?.some(p => p.type === "forward")
    && String(source.sender?.id || source.senderId || "") === subject
    && (!scope.chatId.includes(":private:") || scope.chatId.split(":private:")[1] === subject)
    && !uncertain.test(source.content) && !sensitive.test(source.content);
}
function shape(field) {
  return clean(field?.object, 64, 2) && clean(field.attribute, 64) && clean(field.value, 240)
    && bounded(field.cues || [], 4, 32);
}
function detail(item, evidence, subject, scope, reason) {
  const field = item.retention.lookup;
  if (item.kind !== "fact" || item.category || item.profileSection || evidence.length !== 1
    || !original(evidence[0], subject, scope) || !shape(field) || !clean(field.anchor, 100)
    || !clean(field.loss, 240, 6) || !clean(reason, 500, 6) || normalize(field.loss) === normalize(reason)) return;
  const { object, attribute, value, anchor, loss, cues = [], changeType } = field;
  const quote = item.evidence[0].quote, conditions = field.conditions ?? item.fact?.conditions ?? [];
  if (!item.content || normalize(quote) !== normalize(item.content) || !bounded(conditions, 8, 100)
    || ![object, anchor, value, ...conditions].every(part => quote.includes(part))
    || ![object, value, anchor, attribute].every(normalize) || new Set([object, value, anchor].map(normalize)).size < 3
    || changeType != null && !["change", "correction"].includes(changeType)) return;
  if (item.fact && (item.fact.assertion !== "self" || item.fact.subjectId !== subject || item.fact.value !== value
    || item.fact.facet !== attribute || JSON.stringify([...conditions].sort()) !== JSON.stringify(item.fact.conditions || []))) return;
  return { object, attribute, value, anchor, loss, cues: [...new Set(cues)], conditions: [...new Set(conditions)].sort(), ...(changeType ? { changeType } : {}) };
}

// 手工编辑可能只替换正文。过时的线索不能替新正文作答。
function lookup(record) {
  const field = record?.attributes?.retention?.lookup;
  if (!shape(field) || record.kind !== "fact" || record.category || !record.content?.includes(field.object)
    || !record.content.includes(field.value)) return;
  return field;
}
// 兼容早期只有原句的收纳记录，仅用于隔离和查找，不决定新事实的保留或修订。
function legacyObject(item) {
  if (item?.kind !== "fact" || item.category || item.attributes?.retention?.lookup) return;
  return /^(.{2,40}?)(?:平时|一直|通常|固定)(?:都)?(?:放|收|存放|藏)在/u.exec(item.content || item.preview)?.[1];
}
function privateDetail(item) {
  return item?.kind === "fact" && (!!item.attributes?.retention?.lookup || !!legacyObject(item));
}
function key(record) {
  const field = lookup(record), subject = owner(record);
  if (field && subject) return JSON.stringify([subject, normalize(field.object), normalize(field.attribute), [...(record.conditions || [])].sort()]);
}
function sameSource(old, record) {
  return old.kind === "fact" && !old.category && owner(old) === owner(record)
    && (old.content === record.content || old.sources?.some(a => record.sources.some(b => a.id === b.id && a.version === b.version
      && old.content.includes(lookup(record).object) && old.content.includes(lookup(record).value))));
}
function revision(old, sources, materials, scope, item) {
  if (!privateDetail(old)) return {};
  const field = lookup(old), legacy = legacyObject(old);
  if (!field && !legacy || old.status !== "active" || old.currentAvailable === false || sources.length !== 1) return;
  const ref = sources[0], row = materials.find(source => source.id === ref.id && source.version === ref.version);
  if (!original(row, owner(old), scope) || !row.content.includes(ref.quote) || !row.createdAt
    || row.createdAt < (old.attributes?.retention?.observedAt || 0)) return;
  if (!item) return ref.quote.includes(field?.object || legacy) && (!field || ref.quote.includes(field.value)) ? {} : undefined;
  const { content, lookup: update, fact } = item;
  const object = field?.object || legacy;
  if (!clean(update?.value, 240) || !clean(update.anchor, 100) || update.anchor === update.value
    || !ref.quote.includes(update.anchor) || !ref.quote.includes(update.value)
    || !["change", "correction"].includes(item.changeType)
    || !ref.quote.includes(object) && normalize(ref.quote.replace(update.anchor, "").replace(update.value, "")).replace(/了$/u, "")
    || update.conditions && (!bounded(update.conditions, 8, 100) || JSON.stringify([...update.conditions].sort()) !== JSON.stringify([...(old.conditions || [])].sort()))
    || update.object && update.object !== object || field && update.attribute && update.attribute !== field.attribute
    || !content?.includes(object) || !content.includes(update.value) || uncertain.test(content) || sensitive.test(content)
    || item.profileSection || item.reviewStatus === "pending"
    || fact && (fact.subjectId !== owner(old) || fact.assertion !== "self" || fact.facet !== field?.attribute
      || fact.value !== update.value || JSON.stringify(fact.conditions) !== JSON.stringify(old.conditions || []))) return;
  if (!field) return {};
  return { retention: { ...old.attributes.retention, observedAt: row.createdAt,
    lookup: { ...field, value: update.value, anchor: update.anchor, changeType: item.changeType } } };
}

// 未看到旧编号时，只有明确的新证据才能修改同一人、对象、属性和条件下的唯一当前版本。
function addDetail(record, full, reserved, add, operations, before, actor) {
  const target = key(record), field = lookup(record);
  const matches = full.filter(row => key(row) === target);
  if (!matches.length) {
    if (!full.some(row => !lookup(row) && sameSource(row, record) && row.status === "active")) add(record);
    return;
  }
  const [old] = matches;
  if (matches.length !== 1 || reserved.has(old.id) || old.status !== "active" || old.currentAvailable === false
    || old.createdBy !== actor || old.updatedBy !== actor || old.validTo !== record.validTo) return;
  if (lookup(old).value === field.value) {
    return add({ ...record, content: old.content, validFrom: old.validFrom,
      attributes: { ...old.attributes, retention: record.attributes.retention } });
  }
  const { changeType } = field;
  if (!changeType || !(record.attributes.retention.observedAt > old.attributes.retention.observedAt)) return;
  reserved.add(old.id);
  const attributes = { ...old.attributes, ...record.attributes };
  if (!record.attributes.fact) delete attributes.fact;
  operations.push({ action: "revise", id: old.id, expectedRevision: old.revision, changeType,
    patch: { content: record.content, sources: record.sources, attributes,
      ...(changeType === "change" ? { validFrom: record.validFrom || record.attributes.retention.observedAt } : {}) } });
  before.push({ id: old.id, revision: old.revision });
}
module.exports = { addDetail, revision, PROMPT, uncertain, sensitive, legacyObject, privateDetail, detail, lookup, key, sameSource };
