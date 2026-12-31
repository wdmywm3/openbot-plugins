"use strict";

const { randomUUID } = require("node:crypto");
const imap = require("./imap.cjs");
const gmail = require("./gmail.cjs");
const mailCheck = require("./mail-check.cjs");
const organize = require("./organize.cjs");
const outbox = require("./outbox.cjs");
const imapActions = require("./imap-actions.cjs");
const { scopeKey } = require("./compose.cjs");

const store = { name: "mailbox", collection: "watches", scope: "channel" };
const REVIEW_TTL = 24 * 60 * 60 * 1000;
const unverifiable = new Set(["MAIL_HISTORY_INVALID", "MAIL_UID_REVERSED", "MAIL_IDENTITY",
  "MAIL_LOGIN", "MAIL_ACCOUNT_MISSING", "MAIL_SERVER_MISSING", "MAIL_PASSWORD_MISSING",
  "MAIL_GOOGLE_ACCOUNT", "MAIL_GOOGLE_AUTH", "MAIL_GOOGLE_401", "MAIL_GOOGLE_403"]);
const reasons = {
  binding: "原私聊的发送账号或主人权限已变化。",
  restored: "应用数据已恢复，请重新关注新邮件。",
  mailbox: "收件箱已更换，请重新关注新邮件。",
  history: "Gmail 中的原检查位置已过期，请重新关注新邮件。",
  expired: "来信复盘的受理期限已过，请重新关注以接续上次的检查位置。"
};
const keyFor = chatId => imap.hash(chatId);
const get = async ctx => (await ctx.api.database({ ...store, action: "get", key: keyFor(ctx.principal.chatId) })).record;
const put = async (ctx, row, value) => (await ctx.api.database({ ...store, action: "put",
  key: keyFor(ctx.principal.chatId), expectedRevision: row?.revision || 0, value })).record;

async function checkOwner(ctx) {
  const p = ctx.principal, caps = await ctx.api.getCapabilities();
  if (p.source !== "channel" || p.role !== "owner" || p.messageType !== "private" || !p.senderId ||
      !caps.conversationBinding?.privateOwner || !caps.conversationBinding.account)
    throw imap.failure("MAIL_OWNER_ONLY", "请在实例主人的私聊中使用邮箱。");
  return caps;
}

function bindingProblem(value, caps) {
  if ((caps.dataRestoreId || "") !== value.restoreId) return "restored";
  const binding = caps.conversationBinding;
  if (!binding?.privateOwner || binding.account !== value.account) return "binding";
  return "";
}

function reviewProblem(caps) {
  if (caps.features?.proactiveReview !== true)
    return imap.failure("MAIL_REVIEW_UNAVAILABLE", "当前实例未提供来信复盘功能。");
  if (caps.conversationBinding?.proactiveReview !== true)
    return imap.failure("MAIL_REVIEW_DISABLED", "请先在本私聊开启主动跟进。");
}

function handlers(open = imap.withInbox, listener) {
  const watchInbox = (settings, caps, perform) =>
    open(settings, perform, "INBOX", false, caps.features?.processSignals ? listener : undefined);
  async function stopIfUnused(ctx) {
    if (!listener) return;
    const page = await ctx.api.database({ ...store, action: "query", where: { active: true }, limit: 1 });
    if (!page.records.length) listener.stop();
  }
  async function connectAccount(ctx) {
    if (ctx.config.provider === "gmail") {
      listener?.stop();
      const api = await gmail.connect(ctx);
      return { gmail: api, accountKey: api.accountKey, email: api.profile.emailAddress };
    }
    const settings = await imap.connection(ctx);
    return { settings, accountKey: settings.accountKey, email: settings.user };
  }
  const tool = run => async ctx => {
    const caps = await checkOwner(ctx), a = await connectAccount(ctx);
    a.scope = scopeKey(ctx, caps, a.accountKey);
    return run({ ...ctx, fileScope: a.scope }, a, ctx.input, caps);
  };
  function gmailOnly(a) {
    if (!a.gmail) throw imap.failure("MAIL_GMAIL_ONLY", "这项操作需要 Gmail API 连接。");
    return a.gmail;
  }

  async function cancelPending(ctx, row, account) {
    const value = row?.value;
    // A changed sending account cannot withdraw the old account's events. The host invalidates that binding.
    if (!value || value.account !== account) return;
    await mailCheck.withdraw(ctx, value);
    if (value.pending) await ctx.api.cancelConversationEvent({ id: value.pending.id, reserve: true, expectedAccount: account });
    for (const [id, expiresAt] of value.reviews || []) {
      if (expiresAt > Date.now()) await ctx.api.cancelConversationEvent({ id, expectedAccount: account });
    }
  }

  async function watchMail(ctx) {
    const caps = await checkOwner(ctx), row = await get(ctx), value = row?.value;
    const account = caps.conversationBinding.account;
    const problem = value && bindingProblem(value, caps);
    if (ctx.input.delivery !== undefined && (ctx.input.action !== "start" || !["queue", "flush", "review", "inject", "piggyback"].includes(ctx.input.delivery)))
      throw imap.failure("MAIL_DELIVERY", "请在开始关注时选择有效的来信提醒方式。");
    const checkAt = mailCheck.requestedTime({ delivery: "review", ...ctx.input });
    if (ctx.input.action === "status") {
      if (!value || problem) return { active: false, ...(problem ? { reason: reasons[problem] } : {}) };
      const paused = value.active && value.delivery === "review" && reviewProblem(caps);
      return { active: value.active, ...(value.active ? { mode: listener?.active(value.namespace) ? "idle" : "poll" } : {}),
        delivery: value.delivery || "flush", criteria: value.criteria, lastCheckedAt: value.lastCheckedAt || null,
        ...mailCheck.status(value.check),
        ...(paused ? { paused: true, reason: paused.message } : {}),
        ...(value.reason ? { reason: reasons[value.reason] } : {}), ...(value.lastError ? { lastError: value.lastError } : {}) };
    }
    if (ctx.input.action === "stop") {
      if (row) {
        const stopped = await put(ctx, row, { ...value, active: false, reason: null });
        await stopIfUnused(ctx);
        await cancelPending(ctx, stopped, account);
        if (value.pending || value.reviews || value.check) await put(ctx, stopped, { ...stopped.value, pending: null, reviews: [], check: null });
      }
      return { active: false };
    }
    if (ctx.input.action !== "start") throw imap.failure("MAIL_ACTION", "不支持这项关注操作。");
    const criteria = imap.filters(ctx.input);
    if (!Object.keys(criteria).length && ctx.input.all !== true)
      throw imap.failure("MAIL_FILTER_REQUIRED", "请指定要关注的发件人、主题，或明确关注全部新邮件。");
    if (Object.keys(criteria).length && ctx.input.all === true)
      throw imap.failure("MAIL_FILTER_CONFLICT", "关注全部来信时请清除发件人和主题条件。");
    const resume = value && !problem && (value.active || value.reason === "expired")
      && JSON.stringify(criteria) === JSON.stringify(value.criteria);
    const delivery = ctx.input.delivery ?? (checkAt ? "review" : resume ? value.delivery || "flush"
      : reviewProblem(caps) ? "queue" : "review");
    const unavailable = delivery === "review" && reviewProblem(caps);
    if (unavailable) throw unavailable;
    const a = await connectAccount(ctx);
    const baseline = a.gmail ? { namespace: a.accountKey, after: { historyId: a.gmail.profile.historyId } }
      : await watchInbox(a.settings, caps, box => ({ namespace: box.namespace, after: box.mailbox.uidNext - 1 }));
    const same = resume && value.accountKey === a.accountKey && value.namespace === baseline.namespace
      && (!checkAt || Date.parse(checkAt) === Date.parse(value.check?.at));
    if (same && value.active && (value.delivery || "flush") === delivery)
      return { active: true, criteria, delivery, ...mailCheck.status(value.check) };
    const reviewOrigin = delivery === "review" && caps.features?.reviewOrigin === true
      ? await ctx.api.createReviewOrigin() : null;
    const check = checkAt && { at: checkAt, since: new Date().toISOString(), state: "waiting" };
    if (check && Date.parse(checkAt) <= Date.parse(check.since)) throw imap.failure("MAIL_CHECK_PAST", "建立关注时已过核对时刻，请指定未来时间。");
    if (same) baseline.after = value.after;
    await cancelPending(ctx, row, account);
    await put(ctx, row, { active: true, criteria, delivery, account, accountKey: a.accountKey, chatId: ctx.principal.chatId,
      restoreId: caps.dataRestoreId || "", watchId: randomUUID(), ...baseline,
      ...(reviewOrigin ? { reviewOrigin } : {}), ...(check ? { check } : {}), pending: null });
    return { active: true, criteria, delivery, ...mailCheck.status(check) };
  }

  async function poll(ctx) {
    const cursor = await ctx.api.getState("page", "channel");
    const page = await ctx.api.database({ ...store, action: "query", where: { active: true }, limit: 4, cursor: cursor || undefined });
    if (!cursor && !page.records.length) listener?.stop();
    const slot = Math.floor(Date.now() / 120000);
    let firstError;
    for (const row of page.records) {
      const { watchId, chatId } = row.value;
      try {
        await ctx.api.jobs({ action: "start", actionId: "check-inbox", chatId,
          requestKey: "mail:" + watchId + ":" + row.revision + ":" + slot, input: { watchId } });
      } catch (error) { firstError ||= error; }
    }
    await ctx.api.setState("page", page.nextCursor || "", "channel");
    if (firstError) throw firstError;
  }

  async function checkInbox(ctx) {
    let row = await get(ctx);
    if (!row?.value.active || row.value.watchId !== ctx.input.watchId || row.value.chatId !== ctx.principal.chatId) return;
    const value = row.value;
    const review = value.delivery === "review";
    const withdrawable = review || ["queue", "inject", "piggyback"].includes(value.delivery);
    const verifying = review && mailCheck.active(value.check);
    const unknown = reason => mailCheck.active(row.value.check)
      ? { check: mailCheck.finish(row.value.check, "unknown", reason) } : {};
    const pause = async reason => {
      if (withdrawable) await cancelPending(ctx, row, (await ctx.api.getCapabilities()).conversationBinding?.account);
      await put(ctx, row, { ...row.value, active: false, reason, pending: null, reviews: [], ...unknown(reasons[reason]) });
      await stopIfUnused(ctx);
      return { active: false, reason: reasons[reason] };
    };
    const disabled = async () => {
      if (mailCheck.active(row.value.check)) {
        await mailCheck.withdraw(ctx, row.value);
        await put(ctx, row, { ...row.value, ...unknown("来信复盘已暂停，本次到点核对已停止。") });
      }
      return { paused: true };
    };
    const caps = await ctx.api.getCapabilities();
    const binding = bindingProblem(value, caps);
    if (binding) return pause(binding);
    if (review && reviewProblem(caps)) return disabled();
    try {
      const startedAt = Date.now();
      const a = await connectAccount(ctx);
      if (value.accountKey !== a.accountKey) return pause("mailbox");
      // Verify UIDVALIDITY on every retry, including a previously prepared batch.
      const result = a.gmail ? (value.pending ? null : await gmail.changes(a.gmail, value, verifying))
        : await watchInbox(a.settings, caps, box => value.namespace !== box.namespace ? { reset: true }
          : value.pending ? null : imap.changes(box, value, verifying));
      if (result?.reset) return pause(a.gmail ? "history" : "mailbox");
      const assessed = verifying && result ? await mailCheck.assess(ctx, value, result, startedAt) : {};
      const next = assessed.check ? { ...value, check: assessed.check } : value;
      if (result && !result.messages.length) {
        row = await put(ctx, row, { ...next, after: result.after, lastCheckedAt: new Date().toISOString(), lastError: null });
        if (result.more && listener?.active(value.namespace)) listener.signal();
        if (!assessed.notice) return;
      } else if (!value.pending) {
        const pending = { id: "mail:" + value.watchId + ":" + (a.gmail ? imap.hash(result.after) : result.after), after: result.after,
          ...(withdrawable ? { expiresAt: Date.now() + REVIEW_TTL } : {}),
          text: JSON.stringify({ source: "邮箱来信", criteria: value.criteria, messages: result.messages }) };
        row = await put(ctx, row, { ...next, pending });
      }
      const fresh = await get(ctx);
      if (fresh?.revision !== row.revision || !fresh.value.active) return;
      const latestCaps = await ctx.api.getCapabilities();
      const changed = bindingProblem(value, latestCaps);
      if (changed) return pause(changed);
      if (review && reviewProblem(latestCaps)) return disabled();
      const current = await connectAccount({ ...ctx, config: await ctx.api.getConfig() });
      if (current.accountKey !== value.accountKey) return pause("mailbox");
      if (assessed.notice) {
        // Do not offer a stale absence while the mailbox is changing.
        if (a.gmail) {
          if (current.gmail.profile.historyId !== result.after.historyId) return;
        } else {
          const latest = await open(current.settings, box => ({ namespace: box.namespace, last: box.mailbox.uidNext - 1 }));
          if (latest.namespace !== value.namespace) return pause("mailbox");
          if (latest.last !== result.after) return;
        }
      }
      const pending = assessed.notice || row.value.pending;
      if (assessed.notice && pending.expiresAt <= Date.now()) return;
      if (withdrawable && !(pending.expiresAt > Date.now())) return pause("expired");
      const receipt = await ctx.api.publishConversationEvent({ id: pending.id, text: pending.text,
        delivery: value.delivery || "flush", ...(pending.expiresAt && { expiresAt: pending.expiresAt }),
        ...(review && value.reviewOrigin ? { reviewOrigin: value.reviewOrigin } : {}),
        kind: "notice", expectedAccount: value.account, ownerPrivate: true });
      if (!receipt?.accepted || !receipt.id) throw imap.failure("MAIL_NOTICE", "来信通知尚未被原私聊受理。");
      if (assessed.notice) {
        const { id, expiresAt } = pending;
        await put(ctx, row, { ...row.value, check: { ...row.value.check, state: "submitted", notice: { id, expiresAt } } });
        return { accepted: true };
      }
      // Keep only the unexpired producer keys for withdrawal. Message bodies belong to the event store.
      const reviews = pending.expiresAt && [...(value.reviews || []).filter(([, expiresAt]) => expiresAt > Date.now()), [pending.id, pending.expiresAt]];
      await put(ctx, row, { ...row.value, after: pending.after, pending: null, ...(reviews ? { reviews } : {}),
        lastCheckedAt: new Date().toISOString(), lastError: null });
      if ((result?.more || value.pending) && listener?.active(value.namespace)) listener.signal();
      return { accepted: true };
    } catch (error) {
      if (error.code?.startsWith("MAIL_")) {
        listener?.stop();
        const latest = await get(ctx);
        if (latest?.revision === row.revision) {
          const gap = verifying && (unverifiable.has(error.code) || error.details?.upstreamCode === "invalid_grant");
          if (gap) await mailCheck.withdraw(ctx, latest.value);
          await put(ctx, latest, { ...latest.value, ...(gap ? unknown(error.message) : {}),
            lastError: { code: error.code, message: error.message } });
        }
      }
      throw error;
    }
  }

  return {
    googleLogin: require("./authorize-gmail.cjs").desktopLogin,
    runBulk: async ctx => {
      const caps = await ctx.api.getCapabilities();
      if (!caps.conversationBinding?.privateOwner) throw imap.failure("MAIL_OWNER_ONLY", "原私聊已失去邮箱操作权限。");
      return organize.runBulk(ctx, gmailOnly(await connectAccount(ctx)), caps);
    },
    profile: tool((ctx, a) => a.gmail ? a.gmail.profile : { emailAddress: a.email, provider: "imap" }),
    searchMail: tool((ctx, a, input) => {
      if (a.gmail) return gmail.search(a.gmail, input);
      if (input.query || input.labelIds?.length || input.includeSpamTrash) gmailOnly(a);
      return open(a.settings, async box => {
        const found = await imap.search(box, input);
        if (input.idsOnly) found.messages = found.messages.map(({ id, folder }) => ({ id, folder }));
        return found;
      }, input.folder);
    }),
    readMail: tool(async (ctx, a, input) => {
      const ids = input.ids?.length ? input.ids : [input.id];
      if (!ids[0]) throw imap.failure("MAIL_ID_REQUIRED", "请指定要读取的邮件。");
      const result = [];
      const collect = async fn => {
        for (const id of ids) { result.push(await fn(id)); gmail.bounded(result); }
        return input.ids?.length ? { messages: result } : result[0];
      };
      return a.gmail ? (input.ids?.length ? { messages: await gmail.messages(a.gmail, ids, input.format) } : gmail.bounded(await gmail.message(a.gmail, ids[0], input.format)))
        : open(a.settings, box => collect(id => imap.read(box, id)), input.folder);
    }),
    readThread: tool((ctx, a, i) => gmail.threads(gmailOnly(a), i)),
    folders: tool((ctx, a, i) => a.gmail ? organize.folders(a.gmail, i) : open(a.settings, box => imapActions.folders(box, i))),
    modify: tool((ctx, a, i, caps) => a.gmail ? organize.modify(ctx, a.gmail, caps, i) : open(a.settings, box => imapActions.modify(box, i), i.folder, true)),
    attachment: tool((ctx, a, i) => a.gmail ? gmail.file(ctx, a.gmail, i) : open(a.settings, box => imapActions.file(ctx, box, i), i.folder)),
    drafts: tool(outbox.drafts), send: tool(outbox.send), watchMail, poll, checkInbox
  };
}

module.exports = { handlers };
