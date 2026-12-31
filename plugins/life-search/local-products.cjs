"use strict";

const { fail, field, limit, text, invalid, results } = require("./common.cjs");
const { amap } = require("./places.cjs");

const source = "沃尔玛大卖场（MCP）";

function number(value) {
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function decode(response) {
  if (!response || response.isError || response.success === false) {
    const status = response?.structuredContent?.error?.status;
    if (Number.isInteger(status) && status >= 400 && status <= 599)
      fail("LIFE_STORE_MCP", "沃尔玛商品服务查询失败（HTTP " + status + "）。", { status });
    fail("LIFE_STORE_MCP", "沃尔玛商品服务查询失败。");
  }
  if (response.structuredContent != null) return response.structuredContent;
  const blocks = Array.isArray(response.content) ? response.content.filter(b => b?.type === "text") : [];
  if (blocks.length !== 1 || typeof blocks[0].text !== "string" || blocks[0].text.length > 512 * 1024) invalid(source);
  try { return JSON.parse(blocks[0].text); } catch { invalid(source); }
}

async function searchStore(ctx, serverId, args) {
  let response;
  try {
    response = await ctx.api.callTool({ serverId, name: "search_products", arguments: args, timeoutMs: 30000 });
  } catch (error) {
    ctx.signal.throwIfAborted();
    // MCP 的原始异常可能包含地址和凭据，只转发已知状态。
    const reasons = {
      PLUGIN_TOOL_DENIED: "当前聊天未获准使用沃尔玛商品搜索。",
      PLUGIN_TOOL_UNAVAILABLE: "当前实例未启用所选沃尔玛商品服务。",
      PLUGIN_TOOL_AMBIGUOUS: "沃尔玛服务 ID 匹配到多个服务。",
    };
    if (Object.hasOwn(reasons, error.code)) fail(error.code, reasons[error.code]);
    fail("LIFE_STORE_MCP", "调用沃尔玛商品服务失败。");
  }
  ctx.signal.throwIfAborted();
  return decode(response);
}

async function localProducts(ctx) {
  const { input, signal } = ctx;
  if (input.include != null || input.imageUrl != null)
    fail("LIFE_INPUT", "沃尔玛查询不能与海纳选项或图搜合用。");
  const query = field(input.query, "商品名", 80), count = limit(input);
  const city = field(input.walmart?.city, "城市", 40);
  const center = field(input.walmart?.center, "公共地标", 80);
  const serverId = ctx.config?.walmartServerId?.trim();
  if (!serverId) fail("LIFE_STORE_DISABLED", "本实例未配置沃尔玛商品 MCP 服务。");
  if (typeof ctx.api.callTool !== "function") fail("LIFE_STORE_UNAVAILABLE", "当前实例无法调用 MCP 工具。");
  signal.throwIfAborted();
  const { locate } = await amap(ctx, city);
  const { location, resolved, adcode } = await locate(center);
  if (!/^[1-9]\d{5}$/.test(adcode)) fail("LIFE_CENTER", "高德未返回有效的地标区划代码。");
  const [longitude, latitude] = location.split(",").map(v => Number(Number(v).toFixed(3)));
  signal.throwIfAborted();
  const data = await searchStore(ctx, serverId, { keyword: query, page_size: count, longitude, latitude, area_code: adcode });
  const id = text(data?.store_id);
  if (!id || !Array.isArray(data.products) || (data.keyword != null && data.keyword !== query)) invalid(source);
  let name;
  for (const item of data.products) {
    if (text(item?.store_id) !== id) fail("LIFE_STORE_MISMATCH", "沃尔玛返回的门店编号不一致。");
    const storeName = text(item.store_name);
    if (name && storeName && name !== storeName) fail("LIFE_STORE_MISMATCH", "沃尔玛返回的门店名称不一致。");
    name ||= storeName;
  }
  return results(source, data.products, count, item => {
    const title = text(item.name);
    if (!title) return;
    return { title, barcode: text(item.barcode, 48), price: number(item.price), unit: text(item.unit, 16),
      stock: number(item.stock_num) };
  }, { query, city, center: resolved.name, district: resolved.district, store: { id, name }, currency: "CNY",
    note: "按地标附近位置匹配门店，报价未计运费。实际库存与能否送达以平台为准。" });
}

module.exports = { localProducts };
