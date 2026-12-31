"use strict";

const { promisify } = require("node:util");
const execFile = promisify(require("node:child_process").execFile);
const { fail, field, limit, secret, text, link, invalid, results, only } = require("./common.cjs");
const { products: hainaProducts } = require("./haina.cjs");
const { nearby: places } = require("./places.cjs");
const { offers } = require("./offers.cjs");
const { mcdSearch, taxiSearch } = require("./local-services.cjs");
const { localProducts } = require("./local-products.cjs");
const { transit } = require("./transit.cjs");
const { fuel } = require("./fuel.cjs");
const { weather } = require("./weather.cjs");
const { parcel } = require("./parcel.cjs");

async function nearby(ctx) {
  const { source } = ctx.input;
  if (source === "weather") return weather(ctx);
  if (source === "fuel") return fuel(ctx);
  if (source === "mcd") return mcdSearch(ctx);
  if (source === "meituan" || source === "flash" || source === "brand" || source === "merchant_coupon") return offers(ctx);
  only(ctx.input, ["source", "city", "query", "district", "center", "radius", "limit"]);
  return places(ctx);
}
function products(ctx) {
  if (ctx.input.parcel != null) return parcel(ctx);
  if (ctx.input.walmart == null) return hainaProducts(ctx);
  return localProducts(ctx);
}

function date(value, label) {
  const date = field(value, label, 10);
  const time = Date.parse(date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date)
    fail("LIFE_INPUT", "请用 YYYY-MM-DD 填写有效的" + label + "。");
  return date;
}
function itinerary(row) {
  if (!Array.isArray(row.journeys)) return;
  const segments = row.journeys.flatMap(j => Array.isArray(j?.segments) ? j.segments : []);
  if (!segments.length || segments.some(s => !text(s?.marketingTransportNo))) return;
  return { segments: segments.map(s => ({
    number: text(s.marketingTransportNo), carrier: text(s.marketingTransportName), seat: text(s.seatClassName),
    from: text(s.depStationName), fromTerminal: text(s.depTerm), departure: text(s.depDateTime),
    to: text(s.arrStationName), toTerminal: text(s.arrTerm), arrival: text(s.arrDateTime),
  })), durationMinutes: text(row.totalDuration), price: text(row.ticketPrice) ?? text(row.price), url: link(row.jumpUrl) };
}
function hotel(row) {
  const name = text(row.name);
  if (!name) return;
  return { name, address: text(row.address), category: text(row.star), nearby: text(row.interestsPoi),
    rating: text(row.rate), price: text(row.price), url: link(row.detailUrl) ?? link(row.jumpUrl) };
}
async function flyai(ctx, args, key) {
  // 只向飞猪子进程传入它自己的凭据，隔离本机的 CLI 配置。
  const env = { HOME: ctx.dataRoot, USERPROFILE: ctx.dataRoot, FLYAI_API_KEY: key };
  for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP", "LANG"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  let cli;
  try {
    cli = require.resolve("@fly-ai/flyai-cli/dist/flyai-bundle.cjs");
  } catch {
    fail("LIFE_DEPENDENCY", "找不到飞猪客户端，请在插件管理中准备依赖。");
  }
  ctx.signal.throwIfAborted();
  let stdout;
  try {
    ({ stdout } = await execFile(process.execPath, [cli, ...args], {
      env, cwd: ctx.dataRoot, signal: ctx.signal, timeout: 20000, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
    }));
  } catch (err) {
    ctx.signal.throwIfAborted();
    if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") fail("LIFE_FLYAI_SIZE", "飞猪客户端输出超过 2 MiB。");
    if (err.killed) fail("LIFE_FLYAI_TIMEOUT", "飞猪查询超过 20 秒。");
    const status = /\b(?:HTTP|status(?: code)?)\D{0,5}([45]\d\d)\b/i.exec(err.stderr)?.[1];
    if (status) fail("LIFE_FLYAI_HTTP", "飞猪查询失败（HTTP " + status + "）。", { status: Number(status) });
    const exit = Number.isInteger(err.code) ? "（退出码 " + err.code + "）" : "";
    fail("LIFE_FLYAI_EXIT", "飞猪客户端运行失败" + exit + "。");
  }
  try { return JSON.parse(stdout); } catch { invalid("飞猪"); }
}
function discovery(row) {
  const info = row.info || row;
  const name = text(info.title) || text(info.name);
  if (name) return { name, price: text(info.price), rating: text(info.scoreDesc), hotel: text(info.hotelName),
    city: text(info.cityName), description: text(info.sellingPoint), url: link(info.jumpUrl) || link(info.detailUrl) };
}
function attraction(row) {
  const name = text(row.name), ticket = row.ticketInfo;
  if (name) return { name, address: text(row.address), ticket: text(ticket?.ticketName), price: text(ticket?.price),
    priceDate: text(ticket?.priceDate), url: link(row.jumpUrl) };
}
function travelRequest(input) {
  const { type } = input;
  const allowed = (...names) => only(input, ["type", "limit", ...names]);
  if (type === "keyword" || type === "ai") {
    allowed("keyword");
    const keyword = field(input.keyword, "旅行需求", 300);
    return { args: [type === "ai" ? "ai-search" : "keyword-search", "--query", keyword],
      context: { type }, convert: discovery };
  }
  if (type === "marriott_package") {
    allowed("destination", "keyword");
    const keyword = field(input.keyword, "套餐关键词", 80);
    const args = ["search-marriott-package", "--keyword", keyword];
    if (input.destination != null) args.push("--province-or-city", field(input.destination, "省市", 40));
    return { args, context: { type }, convert: discovery };
  }
  if (type === "poi") {
    allowed("destination", "keyword");
    const destination = field(input.destination, "景点所在城市", 40);
    const args = ["search-poi", "--city-name", destination];
    if (input.keyword != null) args.push("--keyword", field(input.keyword, "景点关键词", 80));
    return { args, context: { type, destination }, convert: attraction };
  }
  const lodging = type === "hotel" || type === "marriott_hotel";
  if (!lodging && type !== "train" && type !== "flight") fail("LIFE_INPUT", "不支持该出行类型。");
  allowed("destination", "date", ...(lodging ? ["checkOut", "keyword"] : ["origin"]));
  const destination = field(input.destination, "目的地", 40);
  const day = date(input.date, lodging ? "入住日期" : "出发日期");
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
  if (day < today) fail("LIFE_INPUT", "请查询今天或以后的行程。");
  const args = ["search-" + type.replace("_", "-")], context = { type, destination, date: day };
  if (lodging) {
    const out = date(input.checkOut, "离店日期");
    if (out <= day) fail("LIFE_INPUT", "离店日期须晚于入住日期。");
    context.checkOut = out;
    args.push("--dest-name", destination, "--check-in-date", day, "--check-out-date", out);
    if (input.keyword != null) args.push("--key-words", field(input.keyword, "酒店关键词", 80));
  } else {
    const origin = field(input.origin, "出发城市", 40);
    context.origin = origin;
    args.push("--origin", origin, "--destination", destination, "--dep-date", day);
  }
  return { args, context, convert: lodging ? hotel : itinerary };
}
async function travel(ctx, run = flyai) {
  const { input } = ctx;
  if (input.type === "transit") return transit(ctx, date);
  if (input.type === "taxi" || input.type === "taxi_orders") return taxiSearch(ctx);
  const count = limit(input), { args, context, convert } = travelRequest(input);
  const key = await secret(ctx, "flyaiKey", "飞猪 AI API Key");
  const body = await run(ctx, args, key);
  ctx.signal.throwIfAborted();
  if (body?.status === false || /^(fail(ed)?|error|[45]\d\d)$/i.test(body?.status)) fail("LIFE_FLYAI", "飞猪查询失败。");
  let data = body?.data;
  if (input.type === "ai" && typeof data === "string") {
    try { data = JSON.parse(data); } catch { /* 语义搜索也会直接返回自然语言。 */ }
    if (typeof data === "string" && data.trim()) {
      if (data.includes(key)) invalid("飞猪");
      return results("飞猪", [{ summary: text(data, 2400) }], 1, value => value, context);
    }
  }
  return results("飞猪", Array.isArray(data) ? data : data?.itemList, count, convert, context);
}

module.exports = { products, nearby, travel };
