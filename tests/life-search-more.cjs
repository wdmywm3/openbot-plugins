"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { travel, nearby } = require("../plugins/life-search/search.cjs");
const { prepare, confirm } = require("../plugins/life-search/orders.cjs");
const { authorize } = require("../plugins/life-search/access.cjs");
const { connect, checkAccess, bindOrders, revokeOrders } = require("../plugins/life-search/connections.cjs");
const ride = { service: "taxi", originCity: "北京市", origin: "北京站", destination: "西站", vehicle: "经济" };
const pickup = { service: "mcd", city: "北京", center: "北京站", storeCode: "M1", items: [{ productCode: "P1", quantity: 2 }] };
function env(input, extra = {}) {
  const chatId = "onebot:private:123";
  const state = { version: 0 }, config = { enableOrders: true, mcdOrders: true, taxiSigned: true };
  const access = { version: 0 };
  const ctx = {
    input, config, state, http: [], calls: [], reads: [], key: "testing_token", price: 2800, signal: new AbortController().signal,
    message: { id: "msg", direction: "in", chatId, messageType: "private", sender: { id: "123" } },
    tool: "prepare_order",
    principal: { source: "channel", channelId: "one", role: "owner", chatId, senderId: "123", messageType: "private",
      interactionOrigin: { chatId, requesterIds: ["123"] } },
    api: {
      getConfig: () => config,
      getCapabilities: () => ({ conversationBinding: { account: "binding", privateOwner: true } }),
      getSecret: name => { ctx.reads.push(name); return ctx.key; },
      getState: () => access.value,
      setState: (_, value) => { access.value = value; access.version++; },
      getStateVersion: (_, scope) => ({ ...(scope === "channel" ? access : state) }),
      compareAndSetState: (id, version, value, scope) => {
        if (scope === "channel") {
          if (version !== access.version) return { applied: false };
          access.value = value;
          access.version++;
          return { applied: true };
        }
        assert.equal(scope, "chat");
        if (version !== state.version) return { applied: false };
        state.value = value;
        state.version++;
        return { applied: true };
      },
      request: async (url, opts) => {
        ctx.http.push({ url, opts });
        if (ctx.request) return ctx.request(new URL(url), opts);
        const { method, id, params } = opts.body;
        const reply = result => ({ status: 200, ok: true, body: 'event: message\r\ndata: ' +
          JSON.stringify({ jsonrpc: "2.0", id, result }) + '\r\n\r\n' });
        if (method === "initialize") return reply({ protocolVersion: "2025-06-18" });
        if (method === "notifications/initialized") return { status: 202, ok: true, body: "" };
        if (method === "tools/list") return reply({ tools: ["get_taxi_service", "confirm_order", "query-nearby-stores",
          "calculate-price", "create-order"].map(name => ({ name })) });
        assert.equal(method, "tools/call");
        const name = params.name;
        ctx.calls.push(name);
        const data = {
          "query-nearby-stores": [{ storeCode: "M1", storeName: "测试店", address: "测试路 1 号" }],
          "calculate-price": { price: ctx.price, takeWayList: [{ code: "2", name: "外带" }],
            productList: [{ productCode: "P1", quantity: 2, productName: "汉堡" }] },
          "create-order": { orderId: "9700", payH5Url: "https://test.invalid/payment" },
          get_taxi_service: { cardScene: "amap_car_plan", businessData: "secret-plan", cars: [{ name: "经济", price: "38元", selected: true }] },
          confirm_order: { cardScene: "amap_car_order" },
          ...extra,
        }[name];
        if (data instanceof Error) throw data;
        return reply({ structuredContent: { success: true, data } });
      },
    },
  };
  return ctx;
}
const asDesktop = ctx => ({ ...ctx, tool: undefined, principal: { source: "desktop", role: "owner", channelId: "one" } });
const bind = ctx => bindOrders(asDesktop(ctx));
function direct(ctx, command) {
  return { ...ctx, tool: undefined, command: { name: "lifeconfirm", prefix: "/", invokedName: "确认订单" },
    message: { ...ctx.message, content: command }, args: command.slice(6) };
}
test("five FlyAI searches each run one explicit command, with correct result envelopes", async () => {
  for (const [type, fields, args, data, expected] of [
    ["keyword", { keyword: "潜水" }, ["keyword-search", "--query", "潜水"], { itemList: [{ info: { title: "体验", price: "3xx" } }] }, { price: "3xx" }],
    ["ai", { keyword: "杭州周末" }, ["ai-search", "--query", "杭州周末"], "行程建议", { summary: "行程建议" }],
    ["poi", { destination: "杭州", keyword: "西湖" }, ["search-poi", "--city-name", "杭州", "--keyword", "西湖"],
      { itemList: [{ name: "西湖", ticketInfo: { price: 0, ticketName: "免费门票" } }] }, { price: "0" }],
    ["marriott_hotel", { destination: "北京", date: "2099-05-01", checkOut: "2099-05-02", keyword: "JW" },
      ["search-marriott-hotel", "--dest-name", "北京", "--check-in-date", "2099-05-01", "--check-out-date", "2099-05-02", "--key-words", "JW"],
      { itemList: [{ name: "酒店" }] }, { name: "酒店" }],
    ["marriott_package", { destination: "上海", keyword: "下午茶" }, ["search-marriott-package", "--keyword", "下午茶", "--province-or-city", "上海"],
      { itemList: [{ name: "下午茶", hotelName: "丽思" }] }, { hotel: "丽思" }],
  ]) {
    const ctx = env({ type, ...fields });
    const value = await travel(ctx, async (_, actual) => { assert.deepEqual(actual, args); return { data }; });
    for (const [key, v] of Object.entries(expected)) assert.equal(value.items[0][key], v);
    assert.deepEqual(ctx.reads, ["flyaiKey"]);
  }
  for (const input of [{ type: "ai" }, { type: "keyword", keyword: "--version" }, { type: "poi", destination: "西安", date: "2051-02-01" }]) {
    const ctx = env(input);
    await assert.rejects(travel(ctx, assert.fail), { code: "LIFE_INPUT" });
    assert.equal(ctx.reads.length, 0);
  }
});
test("Haodanku requests only the selected source; no location fallback or invented fees", async () => {
  for (const [input, path, data] of [
    [{ source: "meituan", query: "奶茶" }, "mt_goods_query", [{ name: "券", sellPrice: "22.50", distributionCost: "" }]],
    [{ source: "flash" }, "elm_activity_list", [{ activity_name: "活动", activity_id: 102 }]],
    [{ source: "flash", activityId: "102" }, "elm_activity_ratesurl", { h5_url: "https://ele.me/offer" }],
    [{ source: "brand", query: "瑞幸" }, "hv_ratesurl", { link: "https://example.org/brand" }],
    [{ source: "merchant_coupon", query: "https://dpurl.cn/demo" }, "meituan_bonus_query", { shop_name: "门店", coupon_amount: 300 }],
  ]) {
    const ctx = env(input);
    ctx.request = (url, opts) => {
      assert.equal(url.origin, "https://v3.api.haodanku.com");
      assert.equal(url.pathname, "/" + path);
      assert.equal(opts.redirect, "error");
      const fields = opts.method === "POST" ? new URLSearchParams(opts.body) : url.searchParams;
      assert.equal(fields.get("apikey"), ctx.key);
      assert.equal(fields.has("longitude"), false);
      return { ok: true, body: { code: 200, data } };
    };
    const result = await nearby(ctx);
    assert.equal(result.promotion, true);
    assert.equal(result.items[0].deliveryFee, undefined);
    assert.deepEqual(ctx.reads, ["haodankuKey"]);
    assert.equal(ctx.http.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /testing_token/);
  }
  for (const input of [{ source: "meituan", query: "茶", city: "杭州" }, { source: "brand", query: "unknown" },
    { source: "flash", query: "下单" }, { source: "merchant_coupon", query: "https://evil.org/" }]) {
    const ctx = env(input);
    await assert.rejects(nearby(ctx), { code: "LIFE_INPUT" });
    assert.equal(ctx.http.length, 0);
  }
  const ctx = env({ source: "flash" });
  ctx.request = () => ({ ok: true, body: { code: 0, msg: "testing_token" } });
  await assert.rejects(nearby(ctx), { code: "LIFE_HDK" });
});
test("menu, detail and personal order results omit identity, historical preferences and payment data", async () => {
  const menu = env({ source: "mcd", storeCode: "M1", query: "汉堡" }, {
    "query-meals": { frequent: ["PRIVATE"], meals: { p: { name: "汉堡", currentPrice: "16", discountType: "随单购" }, z: { name: "薯条" } } },
    "query-meal-detail": { code: "p", name: "汉堡", price: "16", rounds: [] },
    "order-list": { list: [{ orderId: "001", orderStatus: "已完成", phone: "PRIVATE", address: "PRIVATE" }] },
    "query-order": { orderId: "001", orderStatus: "已完成", payH5Url: "PRIVATE" },
  });
  const found = await nearby(menu);
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].code, "p");
  assert.doesNotMatch(JSON.stringify(found), /PRIVATE/);
  menu.input = { source: "mcd", storeCode: "M1", mealCode: "p" };
  assert.equal((await nearby(menu)).items[0].price, "16");
  for (const orderId of [undefined, "001"]) {
    menu.input = { source: "mcd", orders: true, orderId };
    assert.doesNotMatch(JSON.stringify(await nearby(menu)), /PRIVATE/);
  }
  const client = await connect(menu, "mcd", "test-key");
  for (const name of ["create-order", "mall-create-order", "auto-bind-coupons", "cancel-order", "confirm_order", "pay"]) {
    assert.throws(() => client.query(name, {}), { code: "LIFE_TOOL_DENIED" });
  }
  await assert.rejects(checkAccess(menu), { code: "LIFE_TOOL_DENIED" });
});
test("preparation switches and signature are mandatory; raw fields cannot opt a user in", async () => {
  for (const [input, field] of [[ride, "enableOrders"], [ride, "taxiSigned"], [pickup, "mcdOrders"]]) {
    const ctx = env(input);
    ctx.config[field] = false;
    await assert.rejects(prepare(ctx, "binding"));
    assert.equal(ctx.http.length, 0);
  }
  for (const input of [{ ...ride, businessData: "bad" }, { ...ride, cardScene: "amap_car_order" },
    { ...pickup, items: [{ ...pickup.items[0], couponId: "fake" }] }, { ...pickup, confirm: true }]) {
    const ctx = env(input);
    await assert.rejects(prepare(ctx, "binding"), { code: "LIFE_INPUT" });
    assert.equal(ctx.http.length, 0);
  }
});
test("only the instance settings can bind or revoke, and re-binding invalidates previous drafts", async () => {
  const ctx = env(ride);
  await assert.rejects(prepare(ctx, "binding"), { code: "LIFE_GRANT" });
  await assert.rejects(bindOrders(ctx), { code: "LIFE_TOOL_DENIED" });
  await assert.rejects(revokeOrders(ctx), { code: "LIFE_TOOL_DENIED" });
  await bind(ctx);
  const first = await prepare(ctx, "binding");
  await revokeOrders(asDesktop(ctx));
  await assert.rejects(confirm(direct(ctx, first.command), "binding"), { code: "LIFE_GRANT" });
  await bind(ctx);
  await assert.rejects(confirm(direct(ctx, first.command), "binding"), { code: "LIFE_CONFIRM" });
  const second = await prepare(ctx, "binding");
  const other = direct(ctx, second.command);
  other.principal = { ...other.principal, senderId: "99" };
  await assert.rejects(confirm(other, "binding"));
  const stale = direct(ctx, second.command);
  stale.principal = { ...stale.principal, channelId: "other" };
  await assert.rejects(confirm(stale, "binding"));
  assert.equal(ctx.calls.includes("confirm_order"), false);
});
test("order history, credentials and service errors stay scoped", async () => {
  const ctx = env({ type: "taxi_orders" }, { query_orders: { cardScene: "amap_car_order_list", orderList: [
    { orderStatus: "进行中", driver: { phone: "PRIVATE" }, businessData: "PRIVATE" } ] } });
  const result = await travel(ctx);
  assert.equal(result.items[0].status, "进行中");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|testing_token/);
  assert.deepEqual(ctx.reads, ["taxiKey"]);
  ctx.request = async url => { throw new Error(url.href); };
  await assert.rejects(travel(ctx), err => err.code === "LIFE_NETWORK" && !err.message.includes(ctx.key));
  ctx.request = () => ({ ok: false, status: 401 });
  const check = await checkAccess(asDesktop(ctx));
  assert.match(check.message, /授权被拒/);
  assert.doesNotMatch(check.message, /testing_token/);
  await assert.rejects(bind(ctx), { code: "LIFE_HTTP" });
});
test("direct owner command, fresh credentials and atomic compare-and-set protect every submission", async () => {
  for (const input of [pickup, ride]) {
    const ctx = env(input);
    await bind(ctx);
    const draft = await prepare(ctx, "binding");
    assert.doesNotMatch(JSON.stringify([draft, ctx.state]), /secret-plan|testing_token/);
    const user = direct(ctx, draft.command);
    assert.equal(await authorize(user, "confirm"), "binding");
    await assert.rejects(authorize(ctx, "confirm"));
    await assert.rejects(authorize({ ...user, tool: "prepare_order" }, "confirm"));
    await assert.rejects(authorize({ ...user, message: { ...user.message, direction: "out" } }, "confirm"));
    await assert.rejects(confirm(direct(ctx, draft.command + "改"), "binding"));
    await assert.rejects(confirm(user, "other"));
    ctx.key = "changed-token";
    await assert.rejects(confirm(user, "binding"));
    ctx.key = "testing_token";
    const result = await Promise.allSettled([confirm(user, "binding"), confirm(user, "binding")]);
    assert.equal(result.filter(a => a.status === "fulfilled").length, 1);
    await assert.rejects(confirm(user, "binding"));
    assert.equal(ctx.calls.filter(n => ["create-order", "confirm_order"].includes(n)).length, 1);
  }
});
test("price change, expiry, key revocation and uncertain delivery never cause an automatic retry", async () => {
  const ctx = env(pickup);
  await bind(ctx);
  const first = await prepare(ctx, "binding");
  ctx.price++;
  await assert.rejects(confirm(direct(ctx, first.command), "binding"), { code: "LIFE_CHANGED" });
  const second = await prepare(ctx, "binding");
  const original = Date.now;
  try {
    Date.now = () => original() + 121000;
    await assert.rejects(confirm(direct(ctx, second.command), "binding"), { code: "LIFE_CONFIRM" });
  } finally { Date.now = original; }
  ctx.config.mcdOrders = false;
  await assert.rejects(confirm(direct(ctx, second.command), "binding"), { code: "LIFE_SIGN" });
  assert.equal(ctx.calls.includes("create-order"), false);
  const failed = env(ride, { confirm_order: new Error("testing_token") });
  await bind(failed);
  const draft = await prepare(failed, "binding");
  await assert.rejects(confirm(direct(failed, draft.command), "binding"), { code: "LIFE_UNCERTAIN" });
  await assert.rejects(confirm(direct(failed, draft.command), "binding"), { code: "LIFE_CONFIRM" });
  assert.equal(failed.calls.filter(n => n === "confirm_order").length, 1);
});
test("ambiguous places, no selected vehicle or order-like cards cannot turn into a booking", async () => {
  for (const card of [{ cardScene: "amap_car_point", pois: [{ name: "东站", address: "市区" }] },
    { cardScene: "amap_car_plan", cars: [{ name: "经济", price: "32" }] },
    { cardScene: "amap_car_order", name: "经济", price: "32", selected: true, businessData: "xxx" }]) {
    const ctx = env(ride, { get_taxi_service: card });
    await bind(ctx);
    if (card.cardScene === "amap_car_point") assert.ok((await prepare(ctx, "binding")).choices);
    else await assert.rejects(prepare(ctx, "binding"));
    assert.equal(ctx.state.value, undefined);
  }
});
