"use strict";

const { fail, field, text, invalid, request } = require("./common.cjs");

const directory = "https://hema-infra-center.oss-cn-zhangjiakou.aliyuncs.com/lnc/store.json";
const source = "盒马公开门店名录";
const formats = new Map([
  ["盒马鲜生", "FRESH"], ["鲜生店", "FRESH"], ["超盒算", "ALZK"], ["超盒算NB", "ALZK"],
  ["盒马NB", "ALZK"], ["盒马奥莱", "AL"], ["奥莱店", "AL"],
]);

function parseDirectory(data) {
  if (!Array.isArray(data) || !data.length) invalid(source);
  const stores = [];
  for (const row of data) {
    if (typeof row?.bizStatus !== "string") invalid(source);
    if (row.bizStatus !== "1") continue;
    const name = text(row.resourceName), city = text(row.city), district = text(row.county);
    if (!name || !city || !district || !text(row.businessFormat)) invalid(source);
    stores.push({ name, city, district, address: text(row.address, 240),
      format: text(row.businessFormatName), code: text(row.businessFormat) });
  }
  return stores;
}

// 只缓存各城市共用的公开名录。城市、区和关键字都在本地筛选。
function createDirectory() {
  let snapshot;
  return async (ctx, city, query, count) => {
    const { input, signal } = ctx;
    if (input.center != null || input.radius != null)
      fail("LIFE_INPUT", "盒马名录只按行政区查询，查地标周边请用高德。");
    const district = input.district == null ? undefined : field(input.district, "区县", 40);
    signal.throwIfAborted();
    if (!snapshot || Date.now() - snapshot.fetched >= 30 * 60 * 1000) {
      const body = await request(ctx, source, directory, { redirect: "error" });
      signal.throwIfAborted();
      snapshot = { stores: parseDirectory(body.data), fetched: Date.now() };
    }
    const keyword = query.replace(/\s/g, "").toUpperCase();
    const format = formats.get(keyword);
    const matches = snapshot.stores.filter(s => {
      if (s.city !== city && s.city !== city + "市") return false;
      if (district && ![district, district + "区", district + "县", district + "市"].includes(s.district)) return false;
      if (format) return s.code === format;
      return keyword === "盒马" || (s.name + " " + (s.address || "")).toUpperCase().includes(keyword);
    });
    const byFormat = new Map();
    for (const s of matches) byFormat.set(s.format || s.code, (byFormat.get(s.format || s.code) || 0) + 1);
    return { source, city, district, query, total: matches.length, byFormat: Object.fromEntries(byFormat),
      fetchedAt: new Date(snapshot.fetched).toISOString(), queriedAt: new Date().toISOString(),
      note: "名录仅列门店，不含库存、配送范围和实时营业信息。",
      items: matches.slice(0, count).map(({ code, ...store }) => store) };
  };
}

module.exports = { hemaStores: createDirectory(), createDirectory };
