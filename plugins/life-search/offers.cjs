"use strict";

const { fail, field, only, limit, text, invalid, results, request, link } = require("./common.cjs");
const { amap } = require("./places.cjs");
const { credential } = require("./connections.cjs");

const brands = new Map(["星巴克", "华莱士", "瑞幸咖啡", "汉堡王", "肯德基", "喜茶", "电影票", "奈雪的茶", "麦当劳"]
  .map((name, index) => [name, index + 1]));
const source = "好单库";
const base = "https://v3.api.haodanku.com/";

async function offers(ctx) {
  const { input: i } = ctx, count = limit(i);
  const check = (...names) => only(i, ["source", "limit", ...names]);
  let endpoint, params = {}, post = false;
  if (i.source === "meituan") {
    check("city", "center", "query");
    endpoint = "mt_goods_query";
    params = { keyword: field(i.query, "商品券关键词", 80), back: count, min_id: 1 };
    if (i.center != null || i.city != null) {
      field(i.city, "城市", 40);
      field(i.center, "附近的公共地标", 80);
    }
  } else if (i.source === "merchant_coupon") {
    check("query");
    const content = field(i.query, "美团门店分享链接", 512);
    const u = link(content);
    if (!u || !/^https?:\/\/(?:[a-z0-9-]+\.)*(?:meituan\.com|dpurl\.cn|dianping\.com)\//i.test(u))
      fail("LIFE_INPUT", "请提供美团门店分享链接。");
    endpoint = "meituan_bonus_query";
    post = true;
    params = { content: u };
  } else if (i.source === "flash") {
    check("activityId");
    if (i.activityId != null) {
      if (typeof i.activityId !== "string" || !/^\d{1,20}$/.test(i.activityId)) fail("LIFE_INPUT", "闪购活动编号无效。");
      endpoint = "elm_activity_ratesurl";
      post = true;
      params = { activity_id: i.activityId };
    } else {
      endpoint = "elm_activity_list";
      params = { min_id: 1, back: 10 };
    }
  } else if (i.source === "brand") {
    check("query");
    const name = field(i.query, "品牌", 20);
    const id = brands.get(name === "瑞幸" ? "瑞幸咖啡" : name);
    if (!id) fail("LIFE_INPUT", "该品牌没有对应的好单库入口。");
    endpoint = "hv_ratesurl";
    post = true;
    params = { platform: id };
  } else fail("LIFE_INPUT", "不支持该推广来源。");

  const key = await credential(ctx, "haodanku");
  if (i.center) {
    const { locate } = await amap(ctx, i.city.trim());
    const { location } = await locate(i.center.trim());
    const [longitude, latitude] = location.split(",").map(x => Math.round(Number(x) * 1e6));
    Object.assign(params, { longitude, latitude, sortField: 6 });
  }
  const form = new URLSearchParams({ ...params, apikey: key }).toString();
  const response = await request(ctx, source, base + endpoint + (post ? "" : "?" + form), post ? {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form,
  } : {});
  if (String(response.code) !== "200") {
    const code = /^\d{1,6}$/.test(response.code) ? "（" + response.code + "）" : "";
    fail("LIFE_HDK", String(response.code) === "0" ? "好单库返回 0，可能没有匹配项或请求失败。" : "好单库查询失败" + code + "。");
  }
  const data = response.data;
  if (!data || typeof data !== "object") invalid(source);
  const rows = Array.isArray(data) ? data : data.list ?? [data];
  const result = results(source, rows, count, row => {
    if (i.source === "meituan") {
      const name = text(row.name);
      if (!name) return;
      return { name, platform: "美团", store: text(row.poiName), price: text(row.sellPrice),
        deliveryFee: text(row.distributionCost), durationMinutes: text(row.deliveryDuration),
        minimum: text(row.lastDeliveryFee), skuViewId: text(row.skuViewId, 96) };
    }
    if (i.source === "merchant_coupon") {
      const name = text(row.shop_name);
      if (name) return { name, couponFen: text(row.coupon_amount), thresholdFen: text(row.order_amount_limit) };
    } else if (i.source === "flash" && !post) {
      const activityId = text(row.activity_id);
      if (activityId && text(row.activity_name)) return { activityId, name: text(row.activity_name), description: text(row.activity_desc) };
    } else {
      const url = link(row.h5_url) || link(row.h5_short_link) || link(row.link);
      const qr = i.source === "flash" ? link(row.mini_qrcode) : undefined;
      if (url || qr) return { name: text(row.name ?? row.title) || i.query || "淘宝闪购", url, qr };
    }
  }, { promotion: true, currency: "CNY", note: "推广结果，券价不代表门店库存或最终结算价。", center: i.center });
  if (JSON.stringify(result).includes(key) || JSON.stringify(result).includes(encodeURIComponent(key))) invalid(source);
  return result;
}

module.exports = { offers };
