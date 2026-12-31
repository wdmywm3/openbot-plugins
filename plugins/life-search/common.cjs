"use strict";

function fail(code, message, details) {
  throw Object.assign(new Error(message), { code, ...details });
}
function field(value, label, max) {
  if (typeof value !== "string" || !value.trim()) fail("LIFE_INPUT", "请填写" + label + "。");
  const text = value.trim();
  if (text.length > max) fail("LIFE_INPUT", label + "最多 " + max + " 个字符。");
  if (/^-|[\u0000-\u001f\u007f]/.test(text)) fail("LIFE_INPUT", label + "格式无效。");
  return text;
}
function integer(value, label, max) {
  if (!Number.isInteger(value) || value < 1 || value > max) fail("LIFE_INPUT", label + "应为 1 至 " + max + " 的整数。");
  return value;
}
function limit(input) {
  return integer(input.limit ?? 5, "结果条数", 10);
}
async function secret(ctx, name, title) {
  const key = String(await ctx.api.getSecret(name) || "").trim();
  if (!key) fail("LIFE_KEY_MISSING", "请在「生活搜索」设置中填写" + title + "。");
  if (/\s/.test(key)) fail("LIFE_KEY_INVALID", title + " 含有空白字符。");
  return key;
}
function text(value, max = 180) {
  if (typeof value !== "string" && typeof value !== "number") return;
  return String(value).replace(/\s+/g, " ").trim().slice(0, max) || undefined;
}
function link(value) {
  if (typeof value !== "string" || value.length > 4096 || !URL.canParse(value)) return;
  const url = new URL(value);
  if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.href;
}
function invalid(source) {
  fail("LIFE_RESPONSE", source + "返回的数据格式不符。");
}
function collect(source, rows, count, convert) {
  if (!Array.isArray(rows)) invalid(source);
  const items = [], seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const item = convert(row);
    if (!item) continue;
    const identity = item.url || JSON.stringify(item);
    if (seen.has(identity)) continue;
    seen.add(identity);
    items.push(item);
    if (items.length === count) break;
  }
  if (rows.length && !items.length) invalid(source);
  return items;
}
function results(source, rows, count, convert, context = {}) {
  return { source, ...context, queriedAt: new Date().toISOString(), items: collect(source, rows, count, convert) };
}

function only(input, keys) {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => !keys.includes(k)))
    fail("LIFE_INPUT", "请只填写本次操作所需的参数。");
}
function identifier(value, label) {
  const code = field(value, label, 80);
  if (!/^[a-zA-Z0-9_-]+$/.test(code)) fail("LIFE_INPUT", label + "格式无效。");
  return code;
}
async function responseFor(ctx, source, url, options, capability) {
  ctx.signal.throwIfAborted();
  let response;
  try {
    response = await ctx.api.request(url, { timeoutMs: 15000, responseType: "json", redirect: "error", ...options });
  } catch (err) {
    ctx.signal.throwIfAborted();
    // 地图 URL 含 Key，不把网络异常中的请求地址带回聊天。
    const code = /^[A-Z][A-Z0-9_]{1,63}$/.test(err.code) ? err.code : "LIFE_NETWORK";
    const reason = /TIMEOUT|TIMEDOUT/.test(code) ? "请求超时" : "请求失败";
    fail(code, source + reason + "。", { runtimeIncidentId: err.runtimeIncidentId });
  }
  if (!response.ok) {
    const { status } = response;
    const reason = { 401: "身份验证失败", 403: "拒绝访问", 422: "参数校验失败", 429: "请求受限" }[status] || "请求失败";
    const hint = capability && status === 403 ? "请在海纳「API Key 管理」核对该 Key 的状态和「" + capability + "」权限。" : "";
    fail("LIFE_HTTP", source + reason + "（HTTP " + status + "）。" + hint, { status, retryAfter: response.headers?.["retry-after"] });
  }
  ctx.signal.throwIfAborted();
  return response;
}
async function request(ctx, source, url, options, capability) {
  const response = await responseFor(ctx, source, url, options, capability);
  if (!response.body || typeof response.body !== "object") invalid(source);
  return response.body;
}

module.exports = { fail, field, integer, limit, secret, text, link, invalid, collect, results, request, responseFor, only, identifier };
