"use strict";

const { failure } = require("./imap.cjs");
const DAY = 24 * 60 * 60 * 1000;

function requestedTime(input) {
  if (input.checkAt === undefined) return;
  if (input.action !== "start" || input.delivery !== "review")
    throw failure("MAIL_CHECK_DELIVERY", "到点核对仅用于交给副 Bot 判断的新邮件关注。");
  if (input.all || ![input.from, input.subject].some(value => typeof value === "string" && value.trim()))
    throw failure("MAIL_CHECK_FILTER", "到点核对需要指定发件人或主题。");
  const date = input.checkAt;
  const parsed = typeof date === "string" && /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.exec(date);
  const at = parsed && Date.parse(date);
  // Date.parse normalizes some impossible calendar dates, including February 30.
  if (!parsed || !Number.isFinite(at) || new Date(parsed[1]).toISOString().slice(0, 10) !== parsed[1])
    throw failure("MAIL_CHECK_TIME", "请填写含日期、时间和时区的有效核对时刻。");
  if (at <= Date.now()) throw failure("MAIL_CHECK_PAST", "核对时刻已过，请指定未来时间。");
  return date;
}

const active = check => check && ["waiting", "pending", "submitted"].includes(check.state);
const finish = ({ at, since }, state, reason) => ({ at, since, state, ...(reason ? { reason } : {}) });
const status = check => check ? { checkAt: check.at, checkSince: check.since, checkStatus: check.state,
  ...(check.reason ? { checkReason: check.reason } : {}) } : {};

async function withdraw(ctx, watch) {
  const notice = watch.check?.notice;
  if (notice && notice.expiresAt > Date.now()) {
    await ctx.api.cancelConversationEvent({ id: notice.id, expectedAccount: watch.account, reserve: true });
  }
}

// Re-read deltas before retrying a lost acknowledgement. A newer match takes
// precedence even if the previous proposal has already reached the host.
async function assess(ctx, watch, result, startedAt) {
  const check = watch.check;
  if (!active(check)) return { check };
  const at = Date.parse(check.at), expiresAt = at + DAY;
  if (result.messages.length) {
    await withdraw(ctx, watch);
    return { check: finish(check, "matched") };
  }
  if (expiresAt <= Date.now()) return { check: finish(check, "expired") };
  if (!["complete", "more"].includes(result.coverage)) {
    await withdraw(ctx, watch);
    return { check: finish(check, "unknown", result.gap || "收件箱记录不完整，无法核对此次来信。") };
  }
  if (check.state === "submitted" || result.coverage !== "complete" || startedAt < at) return { check };
  const notice = check.notice || { id: "mail:" + watch.watchId + ":check", expiresAt,
    text: JSON.stringify({ source: "邮箱到点核对", criteria: watch.criteria,
      result: "从 " + check.since + " 开始关注，截至 " + check.at + "，在本次检查的收件箱新邮件中未查到匹配项。发件情况未知。" }) };
  return { check: { ...check, notice, state: "pending" }, notice };
}

module.exports = { requestedTime, active, finish, status, withdraw, assess };
