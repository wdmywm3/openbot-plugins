"use strict";
const { amap } = require("./places.cjs");
const { field, fail, invalid, limit, only, results, text } = require("./common.cjs");

const source = "高德公交";
const strategies = new Map([["recommended", 0], ["cheapest", 1], ["transfers", 2],
  ["walking", 3], ["no_subway", 5], ["subway", 7], ["fastest", 8]]);
function number(v) {
  const s = text(v);
  if (s && /^\d+(?:\.\d+)?$/.test(s) && Number.isFinite(Number(s))) return Number(s);
}
function leg(row) {
  const name = text(row?.name ?? row?.trip ?? row?.busname);
  const from = text(row?.departure_stop?.name ?? row?.departure_station?.name);
  const to = text(row?.arrival_stop?.name ?? row?.arrival_station?.name);
  if (name || (from && to)) return { name, from, to, type: text(row.type),
    viaStops: number(row.via_num), direction: text(row.direction) };
}
function itinerary(row) {
  if (!Array.isArray(row.segments)) return;
  const segments = [];
  for (const part of row.segments.slice(0, 24)) {
    const walk = number(part?.walking?.distance);
    const lines = part?.bus?.buslines;
    const options = Array.isArray(lines) ? lines.slice(0, 5).map(leg).filter(Boolean) : [];
    if (walk > 0) segments.push({ walkMeters: walk });
    if (options.length) segments.push({ options });
    const rail = leg(part?.railway);
    if (rail) segments.push({ rail });
    const taxi = number(part?.taxi?.distance);
    if (taxi > 0) segments.push({ taxiMeters: taxi, estimatedFare: number(part.taxi.price) });
  }
  if (!segments.length) return;
  const seconds = number(row.cost?.duration ?? row.duration);
  return { durationMinutes: seconds == null ? undefined : Math.ceil(seconds / 60),
    fare: number(row.cost?.transit_fee ?? row.transit_fee ?? row.price),
    walkingMeters: number(row.walking_distance), distanceMeters: number(row.distance), segments };
}
async function transit(ctx, date) {
  const i = ctx.input;
  only(i, ["type", "originCity", "destinationCity", "origin", "destination", "strategy", "date", "time", "limit"]);
  const count = limit(i), origin = field(i.origin, "出发地标", 80), destination = field(i.destination, "目的地标", 80);
  const city1 = field(i.originCity, "出发城市", 40);
  const city2 = i.destinationCity == null ? city1 : field(i.destinationCity, "到达城市", 40);
  const strategy = strategies.get(i.strategy ?? "recommended");
  if (strategy == null) fail("LIFE_INPUT", "不支持该公交换乘偏好。");
  const options = { strategy, AlternativeRoute: count, show_fields: "cost" };
  if (i.date != null) options.date = date(i.date, "乘车日期");
  if (i.time != null) {
    if (typeof i.time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(i.time)) fail("LIFE_INPUT", "乘车时间请用 HH:mm。");
    options.time = i.time.replace(":", "-");
  }
  if (city1 === city2 && origin === destination) fail("LIFE_INPUT", "请提供不同的起终点。");
  const client = await amap(ctx, city1);
  const start = await client.locate(origin), end = await client.locate(destination, city2);
  if (![start, end].every(p => /^\d{3,5}$/.test(p.citycode))) fail("LIFE_CENTER", "高德未返回起终点的城市编码。");
  if (start.location === end.location) fail("LIFE_CENTER", "两个地标定位到了同一位置。");
  const format = location => location.split(",").map(n => Number(Number(n).toFixed(6))).join(",");
  const body = await client.transit({ ...options, origin: format(start.location), destination: format(end.location),
    city1: start.citycode, city2: end.citycode });
  const rows = body.route?.transits ?? (String(body.count) === "0" ? [] : undefined);
  if (!Array.isArray(rows)) invalid(source);
  return results(source, rows, count, itinerary, { origin: start.resolved, destination: end.resolved,
    strategy: i.strategy ?? "recommended", date: i.date, time: i.time, currency: "CNY" });
}
module.exports = { transit };
