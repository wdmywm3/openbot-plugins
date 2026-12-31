"use strict";
const { fail, field, invalid, only, request, results, secret, text, limit } = require("./common.cjs");
const source = "聚合数据油价";
function area(name) {
  return name.replace(/(?:壮族自治区|回族自治区|维吾尔自治区|自治区|特别行政区|省|市)$/, "");
}
function price(value) {
  const v = text(value);
  return v && /^\d{1,3}(?:\.\d{1,4})?$/.test(v) && Number(v) > 0 ? v : undefined;
}
async function fuel(ctx) {
  const i = ctx.input;
  only(i, ["source", "city", "limit"]);
  const region = area(field(i.city, "省份或直辖市", 40)), count = limit(i);
  if (!region) fail("LIFE_INPUT", "请指定省份或直辖市。");
  const plan = ctx.config?.fuelPlan ?? "540";
  if (!["48", "540"].includes(plan)) fail("LIFE_INPUT", "请选择已申请的油价接口。");
  const key = await secret(ctx, "fuelKey", "聚合数据油价 Key");
  const path = plan === "540" ? "/gnyj/query" : "/cnoil/oil_city";
  const body = await request(ctx, source, "https://apis.juhe.cn" + path, { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ key }).toString() });
  if (body.error_code == null || !/^\d{1,9}$/.test(String(body.error_code))) invalid(source);
  if (Number(body.error_code) !== 0) {
    const reason = { 10001: "油价 Key 无效", 10002: "请核对油价 Key 是否对应所选接口",
      10012: "油价接口请求次数已达上限" }[body.error_code] || "油价查询失败";
    fail("LIFE_FUEL", reason + "（" + body.error_code + "）。");
  }
  if (!Array.isArray(body.result)) invalid(source);
  const rows = body.result.filter(row => text(row?.city) && area(text(row.city)) === region);
  return results(source, rows, count, row => {
    const prices = {};
    for (const id of ["92", "95", "98", "0"]) {
      const v = price(row[id + "h"]);
      if (v != null) prices[id] = v;
    }
    if (Object.keys(prices).length) return { region: text(row.city), prices };
  }, { region, unit: "元/升", note: rows.length ? "地区参考价，0 代表 0 号柴油。" : "该地区没有报价，可改用省份或直辖市名称。" });
}
module.exports = { fuel };
