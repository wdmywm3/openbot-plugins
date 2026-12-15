"use strict";
const { createHash } = require("node:crypto");
// Interpretation belongs to Plus; the host source stream preserves all events.
const message = item => !item.deleted && !item.routeBlocked && !item.memoryExcluded && !!item.content?.trim()
  && (!item.event?.type || item.event.type === "message");
const delivered = item => message(item) && item.direction === "out" && !["tool_result", "task_report"].includes(item.source)
  && ["sent", "ok", "success", "delivered", "completed"].includes(item.networkStatus);
function admit(item) {
  if (!message(item) || item.source && item.source !== "chat") return false;
  return item.direction !== "out" || !item.networkStatus || ["sent", "success", "delivered", "completed"].includes(item.networkStatus);
}
const human = item => item.direction === "in" && !item.sender?.isBot && admit(item);
function factsAllowed(refs, materials) {
  return refs.every(ref => {
    const source = materials.find(item => item.id === ref.id);
    return source && human(source);
  });
}
function localKnowledge(item, home) {
  return item && item.spaceId === home && item.status === "active" && item.currentAvailable !== false
    && ["fact","experience"].includes(item.kind) && !item.subjectRefs?.length && !item.activityId
    && !require("./unified-on-demand.cjs").privateDetail(item) && !item.profileInfo && !/profile|preference|relationship|identity|boundary/i.test(item.category || "")
    && !/personal|boundary|profile/i.test(item.subtype || "");
}
// A public explanation isn't another event or a new statement by the speaker.
// Only remove our own exact insertion, never prose from a later manual edit.
function originalContent(item) {
  const text = item.content, mark = item.attributes?.researchEdit;
  if (!mark || !Number.isSafeInteger(mark.start) || mark.start < 2 || !Number.isSafeInteger(mark.length)
    || mark.length < 3 || mark.length > 74 || !text || item.nextOffset != null
    || text[mark.start] !== "（" || text[mark.start + mark.length - 1] !== "）"
    || createHash("sha256").update(text).digest("hex") !== mark.digest) return text;
  return text.slice(0, mark.start) + text.slice(mark.start + mark.length);
}
module.exports = { localKnowledge, admit, factsAllowed, delivered, human, originalContent };
