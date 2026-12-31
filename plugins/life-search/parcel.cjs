"use strict";
const crypto = require("node:crypto");
const { fail, field, invalid, limit, only, request, results, secret, text } = require("./common.cjs");

const source = "快递100";
const carriers = new Map(Object.entries({
  顺丰: "shunfeng", 顺丰速运: "shunfeng", 中通: "zhongtong", 中通快递: "zhongtong",
  京东: "jd", 京东快递: "jd", 京东物流: "jd", 极兔: "jtexpress", 极兔速递: "jtexpress",
  圆通: "yuantong", 圆通速递: "yuantong", 韵达: "yunda", 韵达快递: "yunda",
  申通: "shentong", 申通快递: "shentong", 邮政快递包裹: "youzhengguonei", 邮政标准快递: "youzhengbk",
  德邦快递: "debangkuaidi", 德邦物流: "debangwuliu", 菜鸟速递: "danniao", 中通快运: "zhongtongkuaiyun",
}));
const states = new Map(Object.entries({
  0: "在途", 1: "揽收", 2: "疑难", 3: "已签收", 4: "退签", 5: "派件中", 6: "退回中",
  7: "转投", 8: "清关", 10: "待清关", 11: "清关中", 12: "已清关", 13: "清关异常", 14: "拒签",
}));
function parameters(input) {
  only(input, ["carrier", "number", "phoneLast4", "to"]);
  const name = field(input.carrier, "快递公司", 40).toLowerCase();
  const com = carriers.get(name) || name;
  if (!/^[a-z][a-z0-9_]{1,39}$/.test(com)) fail("LIFE_INPUT", "请填写快递100支持的公司名称或编码。");
  const num = field(input.number, "运单号", 40);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{5,39}$/.test(num)) fail("LIFE_INPUT", "请核对快递单号。");
  const param = { com, num, order: "desc", show: "0" };
  if (input.phoneLast4 != null || ["shunfeng", "zhongtong"].includes(com)) {
    if (typeof input.phoneLast4 !== "string" || !/^\d{4}$/.test(input.phoneLast4))
      fail("LIFE_INPUT", "请仅提供收件人或寄件人手机号后四位。");
    param.phone = input.phoneLast4;
  }
  if (input.to != null) {
    const to = field(input.to, "目的省市区", 48);
    if (!/^[\p{Script=Han}]{3,48}(?:区|县|市|旗)$/u.test(to))
      fail("LIFE_INPUT", "预计送达只需目的省市区，勿填详细地址。");
    param.to = to;
    param.resultv2 = "8";
  }
  return param;
}
async function credentials(ctx) {
  const key = await secret(ctx, "kuaidiKey", "快递100 授权 Key");
  const customer = await secret(ctx, "kuaidiCustomer", "快递100 Customer");
  return { key, customer };
}
async function track(ctx, input, count, { key, customer }) {
  const param = JSON.stringify(input);
  // 快递100要求对实际发送的 JSON 文本和两项授权参数按顺序签名。
  const sign = crypto.createHash("md5").update(param + key + customer, "utf8").digest("hex").toUpperCase();
  const body = await request(ctx, source, "https://poll.kuaidi100.com/poll/query.do", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ customer, sign, param }).toString(),
  });
  const status = String(body.returnCode ?? body.status);
  if (body.result === false || status !== "200") {
    const reason = { 400: "快递100未接受授权信息或查询参数", 401: "快递100不支持该承运商", 408: "快递手机号校验未通过",
      500: "快递100暂无此运单的轨迹", 503: "快递100签名校验失败", 504: "快递100查询过于频繁，请在 24 小时后再试",
      601: "快递100授权已过期或没有可用额度" }[status];
    if (!/^\d{3,6}$/.test(status)) invalid(source);
    fail("LIFE_PARCEL", (reason || "快递查询失败") + "（" + status + "）。");
  }
  if (String(body.nu).toLowerCase() !== input.num.toLowerCase() || body.com !== input.com)
    fail("LIFE_PARCEL_MISMATCH", "返回的快递公司或运单号不一致。");
  const signed = String(body.ischeck) === "1";
  const state = text(body.state, 8);
  if (!state && !signed) invalid(source);
  const summary = states.get(state) || (signed ? "已签收" : "状态待核实");
  const result = results(source, body.data, count, row => {
    const event = text(row.context, 420)?.replaceAll(input.num, "本单")
      .replace(/\d{7,}/g, "…").replace(/1\d{2}\*{4}\d{4}/g, "…");
    if (event) return { time: text(row.ftime ?? row.time, 40), event, status: text(row.status, 36) };
  }, { carrier: input.com, numberEnding: input.num.slice(-4), status: summary,
    finished: signed || ["3", "4", "14"].includes(state),
    estimatedArrival: input.to ? text(body.arrivalTime, 42) : undefined });
  const serialized = JSON.stringify(result);
  if ([key, customer, sign, input.num].some(s => s.length >= 6 && serialized.includes(s))) invalid(source);
  return result;
}
async function parcel(ctx) {
  only(ctx.input, ["parcel", "limit"]);
  const params = parameters(ctx.input.parcel);
  const count = limit(ctx.input);
  return track(ctx, params, count, await credentials(ctx));
}

module.exports = { parcel, parameters, credentials, track };
