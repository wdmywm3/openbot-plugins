"use strict";

const crypto = require("node:crypto");
const { fail } = require("./common.cjs");
const { authorize } = require("./access.cjs");
const { seal, open } = require("./protected-state.cjs");
const { parameters, credentials, track } = require("./parcel.cjs");

const slot = "parcel.subscriptions.v1";
const hour = 3600000;
const lifetime = 7 * 24 * hour;
const usage = "请发送 /订阅快递 快递公司 单号 [手机后四位]，或 /订阅快递 列表、/订阅快递 停止 订阅编号。";
function allowed(ctx) {
  return ctx.config?.parcelAlerts === true;
}
function protectedKey(ctx, account, auth, restoreId) {
  const scope = [ctx.principal.channelId, ctx.message.chatId, account, restoreId || ""];
  return crypto.hkdfSync("sha256", Buffer.from(auth.key), Buffer.from(auth.customer), Buffer.from("parcel:" + JSON.stringify(scope)), 32);
}
async function records(ctx) {
  const value = await ctx.api.getState(slot, "channel");
  return Array.isArray(value) ? value : [];
}
async function change(ctx, modify) {
  for (let retry = 0; retry < 4; retry++) {
    const { value, version } = await ctx.api.getStateVersion(slot, "channel");
    const next = modify(Array.isArray(value) ? value : []);
    if (!next) return false;
    if ((await ctx.api.compareAndSetState(slot, version, next, "channel")).applied) return true;
  }
  fail("LIFE_WATCH_BUSY", "订阅同时发生变化，请稍后重试。");
}
function fingerprint(result) {
  return crypto.createHash("sha256").update(JSON.stringify([result.status, result.items[0]])).digest("hex");
}
async function watch(ctx, account) {
  const args = String(ctx.args || "").trim(), chat = ctx.message.chatId;
  if (ctx.message.content?.trim() !== "/订阅快递 " + args) return usage;
  if (args === "列表") {
    const mine = (await records(ctx)).filter(w => w.chat === chat && w.expires > Date.now());
    if (!mine.length) return "当前私聊没有快递订阅。";
    const auth = await credentials(ctx);
    const key = protectedKey(ctx, account, auth, (await ctx.api.getCapabilities()).dataRestoreId);
    return mine.map(w => {
      const value = open(w.payload, key);
      return w.id + (value ? " · " + value.label + " · " + value.lastStatus : " · 绑定已变化，请停止并重新订阅");
    }).join("\n");
  }
  const stop = /^停止\s+([a-f0-9]{12}|全部)$/.exec(args);
  if (stop) {
    await change(ctx, rows => rows.filter(w => w.chat !== chat || (stop[1] !== "全部" && w.id !== stop[1])));
    return "已停止指定的快递提醒。";
  }
  if (!allowed(ctx)) fail("LIFE_WATCH_OFF", "请先在本实例启用快递提醒。定时查询会消耗快递100额度。");
  const parts = args.split(/\s+/);
  if (parts.length < 2 || parts.length > 3) return usage;
  const [carrier, number, phoneLast4] = parts;
  const params = parameters({ carrier, number, phoneLast4 });
  const auth = await credentials(ctx);
  const key = protectedKey(ctx, account, auth, (await ctx.api.getCapabilities()).dataRestoreId);
  const exists = rows => rows.some(w => {
    if (w.chat !== chat || w.expires <= Date.now()) return false;
    const old = open(w.payload, key);
    return old?.params.com === params.com && old.params.num.toLowerCase() === params.num.toLowerCase();
  });
  if (exists(await records(ctx))) return "该单号已订阅。";
  const result = await track(ctx, params, 1, auth);
  if (result.finished) return "该单已结束，无需订阅。";
  const id = crypto.randomBytes(6).toString("hex");
  const value = { params, label: carrier + " 尾号 " + result.numberEnding, last: fingerprint(result), lastStatus: result.status };
  if (await authorize(ctx, "watch") !== account || (await ctx.api.getConfig()).parcelAlerts !== true)
    fail("LIFE_BINDING_CHANGED", "账号或订阅设置已变化，未添加。");
  const now = Date.now();
  const added = await change(ctx, rows => {
    const active = rows.filter(w => w.expires > now);
    if (exists(active)) return null;
    if (active.length >= 5) fail("LIFE_WATCH_LIMIT", "当前实例最多同时订阅 5 单。");
    return [...active, { id, chat, payload: seal(value, key), due: now + 6 * hour, expires: now + lifetime }];
  });
  return added ? "已订阅 " + value.label + "，当前" + result.status + "。在线时约每 6 小时检查，最长 7 天。停止请发 /订阅快递 停止 " + id
    : "该单号已订阅。";
}

// 系统轮询只分发随机编号。查询在原聊天作用域执行，防止实例换绑后继续查件。
async function pollParcels(ctx) {
  if (ctx.tool || ctx.command || ctx.message?.messageType !== "system" || ctx.message.chatId || !allowed(ctx)) return;
  const now = Date.now(), rows = await records(ctx);
  if (rows.some(row => row.expires <= now)) await change(ctx, current => current.filter(row => row.expires > now));
  for (const row of rows) {
    ctx.signal.throwIfAborted();
    if (row.expires <= now || row.due > now) continue;
    if (!await ctx.api.isOwnerPrivateChat(row.chat)) {
      await change(ctx, current => current.filter(w => w.id !== row.id));
      continue;
    }
    await ctx.api.jobs({ action: "start", actionId: "check-parcel", chatId: row.chat,
      requestKey: "parcel:" + row.id + ":" + Math.floor(now / 900000), input: { id: row.id } });
  }
}
async function checkParcel(ctx) {
  const chat = ctx.message?.chatId;
  if (ctx.tool || ctx.command || !allowed(ctx) || ctx.principal?.source !== "lifecycle" || ctx.principal.role !== "owner" ||
      !chat || chat !== ctx.principal.chatId || ctx.message.messageType !== "private") return;
  const current = async () => (await records(ctx)).find(w => w.id === ctx.input?.id && w.chat === chat);
  const row = await current(), now = Date.now();
  if (!row || row.due > now || row.expires <= now) return;
  const update = (expected, next) => change(ctx, rows => {
    const index = rows.findIndex(w => w.chat === chat && w.id === row.id && w.due === expected);
    if (index === -1) return;
    rows.splice(index, 1, ...(next ? [next] : []));
    return rows;
  });
  const { conversationBinding: binding, dataRestoreId } = await ctx.api.getCapabilities();
  if (!binding?.privateOwner || !binding.account) return update(row.due, null);
  let auth;
  try { auth = await credentials(ctx); }
  catch (err) {
    if (err.code === "LIFE_KEY_MISSING") return update(row.due, null);
    throw err;
  }
  const key = protectedKey(ctx, binding.account, auth, dataRestoreId);
  const value = open(row.payload, key);
  if (!value) return update(row.due, null);
  const reserved = { ...row, due: now + 6 * hour };
  if (!(await update(row.due, reserved))) return;
  const stillBound = async () => {
    const latest = await ctx.api.getCapabilities();
    const currentAuth = await credentials(ctx);
    return currentAuth.key === auth.key && currentAuth.customer === auth.customer &&
      latest.conversationBinding?.privateOwner && latest.conversationBinding.account === binding.account &&
      latest.dataRestoreId === dataRestoreId && (await ctx.api.getConfig()).parcelAlerts === true &&
      (await current())?.due === reserved.due;
  };
  if (!await stillBound()) return;
  let pending = value.pending;
  if (!pending) {
    let result;
    try { result = await track(ctx, value.params, 1, auth); }
    catch (error) {
      ctx.signal.throwIfAborted();
      if (["LIFE_NETWORK", "LIFE_HTTP", "PLUGIN_HTTP_REDIRECT"].includes(error.code) && ![401, 403].includes(error.status)) throw error;
      pending = { text: value.label + " 查询失败，提醒已停止。请核对运单与快递100额度。", stop: true };
    }
    if (result) {
      const last = fingerprint(result);
      if (last === value.last && !result.finished) return;
      pending = { text: value.label + " 物流有更新，当前状态为" + result.status + "。" + (result.finished ? "已停止提醒。" : ""),
        stop: result.finished, last, status: result.status };
    }
    pending.id = "parcel:" + row.id + ":" + row.due;
    if (!await update(reserved.due, { ...reserved, payload: seal({ ...value, pending }, key) })) return;
  }
  if (!await stillBound()) return;
  const receipt = await ctx.api.publishConversationEvent({ id: pending.id, kind: "notice",
    text: pending.text, delivery: "flush", expectedAccount: binding.account, ownerPrivate: true });
  if (receipt?.accepted) {
    await update(reserved.due, pending.stop ? null :
      { ...reserved, payload: seal({ ...value, pending: undefined, last: pending.last, lastStatus: pending.status }, key) });
  }
}
module.exports = { watch, pollParcels, checkParcel };
