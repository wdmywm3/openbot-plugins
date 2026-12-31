"use strict";

const crypto = require("node:crypto");
const { seal, open } = require("./protected-state.cjs");
const { field, identifier, integer, only, fail, invalid } = require("./common.cjs");
const { authorize } = require("./access.cjs");
const { connect, credential, binding } = require("./connections.cjs");
const { storeArgs, publicStore, clean, taxiArgs, taxiItems, taxiCard } = require("./local-services.cjs");

const slot = "order.pending.v1";
const ttl = 120000;
function unavailable() {
  fail("LIFE_CONFIRM", "确认内容不匹配、已失效或已用过。请重新核价。");
}
function enabled(config, service) {
  if (config?.enableOrders !== true) fail("LIFE_DISABLED", "本实例未开启订单功能。");
  if (service === "taxi" && config.taxiSigned !== true)
    fail("LIFE_SIGN", "请本人在高德地图 App 完成录音录像授权和免密签约，再到实例设置确认。");
  if (service === "mcd" && config.mcdOrders !== true)
    fail("LIFE_SIGN", "请先在实例设置中允许麦当劳自取下单。");
}
function assertPlain(value, title) {
  if (!value || /[<>\[\]\r\n]|https?:|确认订单|业务上下文/i.test(value)) fail("LIFE_INPUT", "无法核对" + title + "。");
  return value;
}
async function pickupQuote(client, i) {
  const stores = (await client.query("query-nearby-stores", storeArgs(i))).data;
  if (!Array.isArray(stores)) invalid("麦当劳门店");
  const store = stores.filter(Boolean).map(publicStore).find(row => row?.storeCode === i.storeCode);
  if (!store || !store.address) fail("LIFE_STORE", "未核实该取餐门店，请按城市和地标重新查店。");
  const base = { storeCode: store.storeCode, ...(store.beCode ? { beCode: store.beCode } : {}), beType: 1, items: i.items };
  const calc = (await client.query("calculate-price", { ...base, orderType: 1 })).data;
  if (!Number.isSafeInteger(calc?.price) || calc.price <= 0 || !Array.isArray(calc.productList) ||
      calc.productList.length !== i.items.length || !Array.isArray(calc.takeWayList)) invalid("麦当劳算价");
  const names = i.items.map(it => {
    const product = calc.productList.find(p => String(p?.productCode) === it.productCode);
    if (!product || Number(product.quantity) !== it.quantity) fail("LIFE_QUOTE", "核价返回的餐品或数量不一致。");
    return assertPlain(clean(product.productName), "餐品名") + "×" + it.quantity;
  });
  const choices = calc.takeWayList.map(t => ({ code: clean(t?.takeWayCode ?? t?.code),
    name: clean(t?.takeWayName ?? t?.name ?? t?.desc) })).filter(t => t.name && /^[\w-]{1,40}$/.test(t.code || ""));
  if (!choices.length) fail("LIFE_PICKUP", "这家店没有返回可选的到店取餐方式。");
  const way = i.takeWayCode ? choices.find(t => t.code === i.takeWayCode) : choices.length === 1 ? choices[0] : null;
  if (!way) return { choices, note: "请先选取餐方式，再核价。" };
  const total = (calc.price / 100).toFixed(2);
  const summary = ["麦当劳", assertPlain(store.name, "店名"), assertPlain(store.address, "门店地址"),
    assertPlain(way.name, "取餐方式"), names.join("、"), total + "元", "自行付款"].join(" ");
  return { summary, args: { ...base, takeWayCode: way.code } };
}
function pickupRequest(i) {
  only(i, ["service", "city", "center", "storeCode", "takeWayCode", "items"]);
  const { city, keyword } = storeArgs(i);
  if (!Array.isArray(i.items) || !i.items.length || i.items.length > 8) fail("LIFE_INPUT", "每单请选择 1 至 8 种餐品。");
  const items = i.items.map(row => {
    only(row, ["productCode", "quantity"]);
    return { productCode: identifier(row.productCode, "商品编码"), quantity: integer(row.quantity, "份数", 10) };
  });
  if (new Set(items.map(it => it.productCode)).size !== items.length) fail("LIFE_INPUT", "同一餐品请合并份数。");
  return { city, center: keyword, storeCode: identifier(i.storeCode, "门店编码"), items,
    ...(i.takeWayCode != null ? { takeWayCode: identifier(i.takeWayCode, "取餐方式") } : {}) };
}

async function taxiQuote(client, request) {
  const card = taxiCard(await client.query("get_taxi_service", request));
  const rows = taxiItems(card);
  if (card.cardScene === "amap_car_point") return { choices: rows.slice(0, 5), note: "请补全上下车地点后重新询价。" };
  const selected = rows.filter(r => r.selected);
  const row = selected.length === 1 ? selected[0] : undefined;
  if (!row || !row.vehicle.includes(request.vehicle_type[0]) ||
      typeof card.businessData !== "string" || !card.businessData.trim() || card.businessData.length > 32768)
    fail("LIFE_TAXI_QUOTE", "高德未明确返回唯一勾选的车型、预估价与规划凭证，请在高德 App 核对。");
  const vehicle = assertPlain(row.vehicle, "车型");
  const price = assertPlain(row.estimatedPrice, "预估价");
  const from = assertPlain(clean(card.originName ?? card.startPoint?.name ?? request.origin), "上车点");
  const to = assertPlain(clean(card.destinationName ?? card.endPoint?.name ?? request.destination), "下车点");
  if (from === to && request.origin_city === request.destination_city)
    fail("LIFE_TAXI_QUOTE", "起终点相同，请重新选点。");
  const summary = ["高德立即叫车", request.origin_city + from, "到", request.destination_city + to, vehicle,
    "预估" + price + (price.includes("元") ? "" : "元"), "按实际车费免密扣款"].join(" ");
  return { summary, args: { agent_name: "OpenBot", cardScene: "amap_car_plan", businessData: card.businessData } };
}

// 规划凭证、地点和订单明细仅在聊天隔离的状态中短暂有效。换账号、换密钥或换主人后无法复用。
function contextKey(ctx, account, service, key, generation) {
  const scope = [ctx.principal.channelId, account, ctx.principal.senderId, ctx.message.chatId, service, generation];
  return crypto.hkdfSync("sha256", Buffer.from(key), Buffer.from("openbot-life-search-v1"), Buffer.from(JSON.stringify(scope)), 32);
}
async function active(ctx, account, service, key, op, generation) {
  ctx.signal.throwIfAborted();
  enabled(await ctx.api.getConfig(), service);
  if (await credential(ctx, service) !== key || await authorize(ctx, op) !== account ||
      await binding(ctx, service, key) !== generation) unavailable();
}
async function prepare(ctx, account) {
  const i = ctx.input, service = i.service;
  if (!["taxi", "mcd"].includes(service)) fail("LIFE_INPUT", "请选择麦当劳或高德打车。");
  enabled(ctx.config, service);
  let request;
  if (service === "mcd") request = pickupRequest(i);
  else {
    only(i, ["service", "origin", "destination", "originCity", "destinationCity", "vehicle"]);
    field(i.vehicle, "一种车型", 12);
    request = taxiArgs(i);
  }
  const previous = await ctx.api.getStateVersion(slot, "chat");
  const key = await credential(ctx, service);
  const generation = await binding(ctx, service, key);
  const client = await connect(ctx, service, key);
  const quote = service === "mcd" ? await pickupQuote(client, request) : await taxiQuote(client, request);
  if (!quote.summary) return quote;
  await active(ctx, account, service, key, "prepare", generation);
  const issued = Date.now();
  const command = "/确认订单 " + crypto.randomBytes(5).toString("hex") + " " + quote.summary;
  const payload = seal({ issued, command, ...quote, ...(service === "mcd" ? { request } : {}) }, contextKey(ctx, account, service, key, generation));
  const updated = await ctx.api.compareAndSetState(slot, previous.version, { service, payload }, "chat");
  if (!updated.applied) fail("LIFE_STALE", "已有更新的核价，请核对后重新发起。");
  return { summary: quote.summary, command, expiresAt: new Date(issued + ttl).toISOString(),
    note: "尚未提交。请主人在两分钟内直接私聊发送完整确认指令。新核价会替换旧方案。" };
}

async function confirm(ctx, account) {
  const { value, version } = await ctx.api.getStateVersion(slot, "chat");
  if (!["mcd", "taxi"].includes(value?.service)) unavailable();
  const { service } = value;
  enabled(ctx.config, service);
  const key = await credential(ctx, service);
  const generation = await binding(ctx, service, key);
  const draft = open(value.payload, contextKey(ctx, account, service, key, generation));
  if (!draft) unavailable();
  const age = () => Date.now() - draft.issued;
  if (age() < 0 || age() > ttl || ctx.message.content?.trim() !== draft.command ||
      ctx.args?.trim() !== draft.command.slice("/确认订单 ".length)) unavailable();
  const client = await connect(ctx, service, key);
  if (service === "mcd") {
    const fresh = await pickupQuote(client, draft.request);
    if (fresh.summary !== draft.summary || JSON.stringify(fresh.args) !== JSON.stringify(draft.args)) {
      await ctx.api.compareAndSetState(slot, version, null, "chat");
      fail("LIFE_CHANGED", "店铺、餐品、取餐方式或价格已变化，未提交。请重新核价。");
    }
  }
  await active(ctx, account, service, key, "confirm", generation);
  if (age() > ttl || !(await ctx.api.compareAndSetState(slot, version, null, "chat")).applied) unavailable();
  // 已原子清除待确认方案，提交超时也不能重放。
  await active(ctx, account, service, key, "confirm", generation);
  if (age() > ttl) unavailable();
  try {
    const response = await client.submit(draft.args);
    if (service === "mcd") {
      const id = clean(response.data?.orderId);
      if (!id || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) invalid("麦当劳");
      return "麦当劳订单 " + id + " 已创建，请在麦当劳 App 核对并手动付款。";
    }
    if (taxiCard(response).cardScene !== "amap_car_order") invalid("高德打车");
    return "高德已创建用车订单，请在高德地图 App 查看车辆和实际费用。";
  } catch {
    fail("LIFE_UNCERTAIN", "提交结果未确认，请先在" + (service === "mcd" ? "麦当劳" : "高德地图") + " App 查单，不要重复提交。");
  }
}
module.exports = { prepare, confirm };
