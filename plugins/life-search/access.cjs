"use strict";

const { fail } = require("./common.cjs");
const tools = require("./plugin.json").extensions["com.openbot"].tools;
const allowed = new Map(tools.filter(t => t.scope === "private" && t.permission === "owner" &&
  ((t.effect === "read" && t.mutating === false && ["products", "nearby", "travel"].includes(t.export)) ||
   (t.name === "prepare_order" && t.export === "prepare" && t.effect === "write" && t.mutating === true)))
  .map(t => [t.name, t.export]));

// 只认可宿主给出的当前实例、私聊身份和原始请求人。查询参数不能授予权限。
async function authorize(ctx, operation) {
  const cmd = ctx.command;
  const direct = !ctx.tool && cmd?.prefix === "/" &&
    ((operation === "confirm" && cmd.name === "lifeconfirm" && cmd.invokedName === "确认订单") ||
     (operation === "watch" && cmd.name === "parcelwatch" && cmd.invokedName === "订阅快递")) &&
    ctx.message?.direction === "in" && !!ctx.message.id && !ctx.message.sender?.isBot && !ctx.message.media?.length &&
    !ctx.message.reply && !ctx.message.replyToMessageId && !ctx.message.event &&
    !ctx.message.parts?.some(p => p.type !== "text");
  if (!direct && (!allowed.has(ctx.tool) || allowed.get(ctx.tool) !== operation || ctx.command))
    fail("LIFE_TOOL_DENIED", "这项操作未列入生活搜索白名单。");
  const p = ctx.principal, origin = p?.interactionOrigin;
  if (p?.source !== "channel" || p.role !== "owner" || p.messageType !== "private" ||
      !p.channelId || !p.senderId || !p.chatId || ctx.message?.chatId !== p.chatId ||
      ctx.message?.messageType !== "private" || ctx.message?.sender?.id !== p.senderId)
    fail("LIFE_OWNER_ONLY", "生活搜索仅对当前实例的主人私聊开放。");
  if (!origin || origin.unknown || origin.autonomous || origin.desktop || origin.chatId !== p.chatId ||
      !Array.isArray(origin.requesterIds) || !origin.requesterIds.length || origin.requesterIds.some(id => id !== p.senderId) ||
      (origin.chatIds != null && (!Array.isArray(origin.chatIds) || origin.chatIds.some(id => id !== p.chatId))))
    fail("LIFE_ORIGIN_DENIED", "无法确认请求来自当前主人私聊。");
  const { conversationBinding } = await ctx.api.getCapabilities();
  if (!conversationBinding?.privateOwner || !conversationBinding.account)
    fail("LIFE_BINDING_DENIED", "未确认当前实例的主人私聊绑定。");
  return conversationBinding.account;
}

module.exports = { authorize };
