"use strict";

const { fail, field, only, identifier, limit, text, invalid, results } = require("./common.cjs");
const { credential, connect } = require("./connections.cjs");

const mcd = "麦当劳";
const taxi = "高德打车";
const clean = v => text(v, 96)?.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "");
const validId = v => /^[a-zA-Z0-9_-]{1,80}$/.test(text(v) || "") ? text(v) : undefined;
const publicStore = r => {
  const storeCode = validId(r.storeCode), name = clean(r.storeName);
  if (storeCode && name) return { storeCode, name, beCode: validId(r.beCode), address: clean(r.address), distance: text(r.distance, 24) };
};
function storeArgs(i) {
  return { searchType: 2, beType: 1, city: field(i.city, "城市", 40), keyword: field(i.center, "取餐地标", 80) };
}
function menuArgs(i) {
  return { storeCode: identifier(i.storeCode, "门店编码"), orderType: 1, beType: 1,
    ...(i.beCode ? { beCode: identifier(i.beCode, "门店业务编码") } : {}) };
}
function orderSummary(d) {
  const orderId = validId(d.orderId);
  if (orderId) return { orderId, status: clean(d.orderStatus), store: clean(d.storeName),
    created: text(d.createTime, 30), amount: text(d.realTotalAmount ?? d.totalAmount, 20),
    items: Array.isArray(d.orderProductList) ? d.orderProductList.slice(0, 10).map(p => ({
      name: clean(p.productName), quantity: text(p.quantity, 6) })) : undefined };
}
function menu(data, count, i) {
  if (!data?.meals || typeof data.meals !== "object") invalid(mcd);
  const query = i.query?.trim().toLowerCase();
  const rows = Object.entries(data.meals).filter(([, r]) => !query || clean(r?.name)?.toLowerCase().includes(query));
  return results(mcd, rows, count, ([code, r]) => {
    if (!validId(code) || !clean(r?.name)) return;
    return { code, name: clean(r.name), price: text(r.currentPrice), originalPrice: text(r.originalPrice),
      condition: clean(r.discountType) };
  }, { storeCode: i.storeCode, fulfillment: "到店自取", currency: "CNY", total: rows.length });
}
async function mcdSearch(ctx) {
  const i = ctx.input, count = limit(i);
  const check = (...keys) => only(i, ["source", "limit", ...keys]);
  let name, args;
  if (i.orders || i.orderId) {
    check("orders", "orderId");
    if (i.orders !== true) fail("LIFE_INPUT", "查订单需明确选择订单查询。");
    name = i.orderId ? "query-order" : "order-list";
    args = i.orderId ? { orderId: identifier(i.orderId, "订单编号") } : {};
  } else if (i.storeCode || i.mealCode) {
    check("storeCode", "beCode", ...(i.mealCode ? ["mealCode"] : ["query"]));
    args = menuArgs(i);
    if (i.query != null) field(i.query, "餐品名", 80);
    name = i.mealCode ? "query-meal-detail" : "query-meals";
    if (i.mealCode) args.code = identifier(i.mealCode, "餐品编码");
  } else {
    check("city", "center");
    name = "query-nearby-stores";
    args = storeArgs(i);
  }
  const client = await connect(ctx, "mcd", await credential(ctx, "mcd"));
  const { data } = await client.query(name, args);
  if (name === "order-list") return results(mcd, data?.list, count, orderSummary);
  if (name === "query-order") {
    if (String(data?.orderId) !== args.orderId) invalid(mcd);
    return results(mcd, [data], 1, orderSummary);
  }
  if (name === "query-nearby-stores") return results(mcd, data, count, publicStore, { fulfillment: "到店自取" });
  if (name === "query-meals") return menu(data, count, i);
  if (String(data?.code) !== args.code || !clean(data.name)) invalid(mcd);
  const options = Array.isArray(data.rounds) ? data.rounds.slice(0, 10).map(r => ({
    name: clean(r.name ?? r.roundName), choices: (Array.isArray(r.items) ? r.items : []).slice(0, 12).map(o => clean(o.name)).filter(Boolean)
  })) : [];
  return results(mcd, [data], 1, row => ({ code: args.code, name: clean(row.name), price: text(row.price), options }),
    { storeCode: args.storeCode, currency: "CNY" });
}

function city(value, label) {
  const name = field(value, label, 40);
  if (!/(市|地区|盟|自治州|县|区)$/.test(name)) fail("LIFE_INPUT", "请用行政区全称，例如杭州市。");
  return name;
}
function taxiArgs(i) {
  const origin_city = city(i.originCity, "出发城市");
  const destination_city = i.destinationCity ? city(i.destinationCity, "到达城市") : origin_city;
  const origin = field(i.origin, "上车点", 80), destination = field(i.destination, "下车点", 80);
  if (origin === destination && origin_city === destination_city) fail("LIFE_INPUT", "请提供不同的上下车点。");
  const vehicle_type = i.vehicle ? [field(i.vehicle, "车型", 12)] : [];
  if (vehicle_type.length && !["经济", "特惠", "优享", "专车", "商务", "豪华", "出租车"].includes(i.vehicle))
    fail("LIFE_INPUT", "该车型不在即时用车范围内。");
  return { agent_name: "OpenBot", origin, destination, origin_city, destination_city,
    vehicle_type, departure_time: "", arrival_time: "", businessData: "" };
}
// 高德的业务上下文只能用于确认同一份报价，不能传给模型。
function taxiCard(payload) {
  const card = payload?.data?.cardScene ? payload.data : payload;
  if (!card?.cardScene) invalid(taxi);
  if (card.cardScene === "amap_car_abnormal" || card.cardScene === "amap_car_default")
    fail("LIFE_TAXI", "高德未返回行程，请在高德地图 App 核对打车授权和服务状态。");
  return card;
}
function taxiItems(card, orders = false) {
  const point = card.cardScene === "amap_car_point";
  const allowed = orders ? ["amap_car_order", "amap_car_order_list"] : ["amap_car_point", "amap_car_plan"];
  if (!allowed.includes(card.cardScene)) invalid(taxi);
  const rows = [];
  function visit(v, depth, selectedGroup = false) {
    if (v == null || depth > 6 || rows.length >= 50) return;
    if (Array.isArray(v)) { for (const child of v.slice(0, 50)) visit(child, depth + 1, selectedGroup); return; }
    if (typeof v !== "object") return;
    if (orders) {
      const status = clean(v.orderStatus ?? v.statusName ?? v.statusText);
      if (status) rows.push({ status, vehicle: clean(v.vehicleName ?? v.carTypeName),
        time: clean(v.departureTime ?? v.createTime), estimatedPrice: clean(v.estimatePrice) });
    } else if (point) {
      const name = clean(v.poiName ?? v.name ?? v.title);
      if (name) rows.push({ name, address: clean(v.address ?? v.addr) });
    } else {
      const vehicle = clean(v.vehicleName ?? v.vehicleType ?? v.carTypeName ?? v.carName ?? v.carType ?? v.typeName ?? v.productName ?? v.name ?? v.title);
      const estimatedPrice = clean(v.estimatePrice ?? v.estimatedPrice ?? v.priceText ?? v.priceRange ?? v.price ?? v.fee ?? v.estimateFee);
      if (vehicle && estimatedPrice && /\d/.test(estimatedPrice)) {
        const flag = v.selected ?? v.checked ?? v.isSelected ?? v.isChecked;
        rows.push({ vehicle, estimatedPrice, selected: flag == null ? selectedGroup || undefined : [true, 1, "true", "1"].includes(flag) });
      }
    }
    for (const [key, child] of Object.entries(v)) {
      if (/businessData|token|phone|passenger|driver|userInfo|orderInfoUrl/i.test(key)) continue;
      if (child && typeof child === "object") visit(child, depth + 1, /^(?:selected|checked)(?:Cars|Vehicles|CarList|VehicleList|CarTypes|CarTypeList)$/.test(key));
    }
  }
  visit(card, 0);
  if (!rows.length && !orders && !point) {
    const lines = [card.text, card.content, card.description, card.message, card.data?.text].filter(x => typeof x === "string");
    for (const line of lines) {
      for (const match of line.slice(0, 5000).matchAll(/(经济|特惠|优享|专车|商务|豪华|出租车)[^0-9\n]{0,12}(\d+(?:\.\d+)?(?:[-~至]\d+(?:\.\d+)?)?)\s*元/g))
        rows.push({ vehicle: match[1], estimatedPrice: match[2] + "元" });
    }
  }
  if (!rows.length && !(orders && (card.orderList ?? card.data?.orderList)?.length === 0)) invalid(taxi);
  return rows;
}
async function taxiSearch(ctx) {
  const i = ctx.input, count = limit(i), orders = i.type === "taxi_orders";
  only(i, ["type", "limit", ...(orders ? [] : ["origin", "destination", "originCity", "destinationCity", "vehicle"])]);
  const args = orders ? { agent_name: "OpenBot", scene: "列表" } : taxiArgs(i);
  const client = await connect(ctx, "taxi", await credential(ctx, "taxi"));
  const card = taxiCard(await client.query(orders ? "query_orders" : "get_taxi_service", args));
  const point = card.cardScene === "amap_car_point";
  return results(taxi, taxiItems(card, orders), count, item => item, { type: i.type,
    note: orders ? undefined : point ? "请选定具体地点后重新询价。" : "仅为预估价，尚未叫车。",
    clarify: point ? clean(card.cardSubScene) : undefined });
}

module.exports = { mcdSearch, taxiSearch, taxiCard, taxiItems, taxiArgs, storeArgs, publicStore, clean };
