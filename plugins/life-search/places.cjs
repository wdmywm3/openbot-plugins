"use strict";

const { fail, field, integer, limit, secret, text, invalid, results, request } = require("./common.cjs");
const { hemaStores } = require("./hema.cjs");

function coords(value) {
  if (typeof value !== "string" || !/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(value)) return;
  const [lng, lat] = value.split(",").map(Number);
  if (Math.abs(lng) <= 180 && Math.abs(lat) <= 90) return value;
}
function place(row) {
  const name = text(row.name), position = coords(row.location);
  if (!name) return;
  const marker = position && new URLSearchParams({ position, name, coordinate: "gaode", callnative: "0" });
  return { name, city: text(row.cityname), district: text(row.adname), address: text(row.address),
    url: marker ? "https://uri.amap.com/marker?" + marker : undefined };
}
async function amap(ctx, city) {
  const key = await secret(ctx, "amapKey", "高德 Web 服务 Key");
  async function get(path, params) {
    const search = new URLSearchParams({ key, ...params });
    const body = await request(ctx, "高德", "https://restapi.amap.com/v5/" + path + "?" + search);
    if (String(body.status) === "0") {
      const code = /^\d{5}$/.test(body.infocode) ? String(body.infocode) : "";
      const reason = { 10001: "高德 Key 无效", 10003: "高德调用量已达上限", 10009: "高德 Key 与服务平台不匹配",
        10005: "高德拒绝了当前 IP", 10021: "高德请求频率超限" }[code] || "高德查询失败";
      fail("LIFE_AMAP", reason + (code ? "（" + code + "）" : "") + "。");
    }
    if (String(body.status) !== "1") invalid("高德");
    return body;
  }
  async function pois(method, params, region = city) {
    const body = await get("place/" + method, { region, city_limit: "true", ...params });
    if (!Array.isArray(body.pois)) invalid("高德");
    return body.pois;
  }
  async function locate(center, region = city) {
    const [anchor] = await pois("text", { keywords: center, page_size: 1 }, region);
    if (!anchor) fail("LIFE_CENTER", "在指定城市没有找到这个地标，请补充区名或街道。");
    const location = coords(anchor.location);
    const resolved = place(anchor);
    if (!location || !resolved) fail("LIFE_CENTER", "高德没有返回可用的地标位置。");
    return { location, resolved, adcode: text(anchor.adcode), citycode: text(anchor.citycode) };
  }
  return { pois, locate, transit: params => get("direction/transit/integrated", params) };
}

async function nearby(ctx) {
  const { input } = ctx;
  const count = limit(input), city = field(input.city, "城市", 40), query = field(input.query, "搜索词", 80);
  if (input.source === "hema") return hemaStores(ctx, city, query, count);
  if (input.source != null && input.source !== "amap") fail("LIFE_INPUT", "不支持该门店来源。");
  if (input.district != null) fail("LIFE_INPUT", "区县筛选仅供盒马名录使用。");
  const center = input.center == null ? undefined : field(input.center, "地标", 80);
  if (!center && input.radius != null) fail("LIFE_INPUT", "按半径搜索需要提供附近的地标。");
  const radius = center && integer(input.radius ?? 2000, "搜索半径（米）", 50000);
  const { pois, locate } = await amap(ctx, city);
  const params = { keywords: query, page_size: count, show_fields: "business" };
  const context = { city, query };
  if (center) {
    const { location, resolved } = await locate(center);
    Object.assign(context, { center: resolved, radiusMeters: radius });
    Object.assign(params, { location, radius, sortrule: "distance" });
  }
  const rows = await pois(center ? "around" : "text", params);
  return results("高德地图", rows, count, row => {
    const spot = place(row);
    if (!spot) return;
    const distance = text(row.distance), business = row.business;
    return { ...spot, distanceMeters: center && /^\d+(\.\d+)?$/.test(distance) ? Number(distance) : undefined,
      rating: text(business?.rating), averageCost: text(business?.cost), hoursToday: text(business?.opentime_today),
      phone: text(business?.tel) };
  }, context);
}

module.exports = { nearby, amap };
