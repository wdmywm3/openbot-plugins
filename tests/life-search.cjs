"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { products, nearby, travel } = require("../plugins/life-search/search.cjs");
const { authorize } = require("../plugins/life-search/access.cjs");
const tools = require("../plugins/life-search/plugin.json").extensions["com.openbot"].tools;
const route = { type: "train", date: "2099-03-01", origin: "上海", destination: "杭州" };
const stay = { type: "hotel", date: route.date, destination: "杭州", checkOut: "2099-03-03" };
const shop = { query: "16GB 内存" }, poi = { city: "杭州", query: "咖啡" };
function fixture(input, ...bodies) {
  const calls = [], secrets = [];
  const ctx = { input, signal: new AbortController().signal, calls, secrets, api: {
    async getSecret(name) { secrets.push(name); return "test-" + name; },
    async request(url, options) {
      calls.push({ url: new URL(url), ...options });
      return { ok: true, status: 200, body: bodies.shift() };
    },
  } };
  return ctx;
}

test("only a direct private request from the bound instance owner can enter a declared read handler", async () => {
  const chatId = "onebot:private:123", senderId = "123";
  const origin = { requesterIds: [senderId], chatId };
  const principal = { role: "owner", source: "channel", channelId: "one", chatId, senderId,
    messageType: "private", interactionOrigin: origin };
  const message = { chatId, sender: { id: senderId }, messageType: "private" };
  let binding = { privateOwner: true, account: "instance-account" };
  const api = { getCapabilities: async () => ({ conversationBinding: binding }) };
  const ctx = { principal, message, tool: "search_products", api };
  for (const t of tools) assert.equal(await authorize({ ...ctx, tool: t.name }, t.export), binding.account);
  for (const p of [{ senderId: "" }, { channelId: "" }, { messageType: "group", platformRole: "owner" },
    { source: "desktop" }, { role: "member", platformRole: "admin" }, { chatId: "onebot:private:456" }]) {
    await assert.rejects(authorize({ ...ctx, principal: { ...principal, ...p }, input: { role: "owner", senderId } }, "products"),
      { code: "LIFE_OWNER_ONLY" });
  }
  for (const o of [undefined, {}, { ...origin, unknown: true }, { ...origin, autonomous: true },
    { ...origin, requesterIds: ["456", senderId] }, { ...origin, chatIds: [chatId, "onebot:group:1"] }]) {
    await assert.rejects(authorize({ ...ctx, principal: { ...principal, interactionOrigin: o } }, "products"),
      { code: "LIFE_ORIGIN_DENIED" });
  }
  for (const op of ["auth_status", "list_orders", "nearby", "__proto__"]) {
    await assert.rejects(authorize(ctx, op), { code: "LIFE_TOOL_DENIED" });
  }
  for (binding of [undefined, { account: "account", privateOwner: false }, { privateOwner: true }]) {
    await assert.rejects(authorize(ctx, "products"), { code: "LIFE_BINDING_DENIED" });
  }
});

test("owner-only read tools and missing keys never start a request, including FlyAI", async () => {
  assert.deepEqual(tools.map(t => t.name), ["search_products", "search_nearby", "search_travel", "prepare_order"]);
  for (const tool of tools.slice(0, 3)) assert.deepEqual([tool.permission, tool.scope, tool.effect, tool.mutating], ["owner", "private", "read", false]);
  assert.deepEqual(tools[3].when, { field: "enableOrders", equals: true });
  for (const [fn, input, title] of [[products, shop, /海纳/], [nearby, poi, /高德/], [travel, route, /飞猪/]]) {
    const ctx = fixture(input);
    ctx.api.getSecret = async () => "  ";
    await assert.rejects(fn(ctx, assert.fail), { code: "LIFE_KEY_MISSING", message: title });
    assert.equal(ctx.calls.length, 0);
  }
});

test("Haina authenticates a POST and keeps offer and page prices separate", async () => {
  const offer = { title: "内存", url: "https://example.com/1", price: "98.80", page_price: "118", mall_name: "京东", shop_name: "旗舰店" };
  const ctx = fixture({ ...shop, limit: 2 }, { error_code: 0, data: { rows: [offer, offer, { title: "其他", url: "javascript:bad" }, offer] } });
  const { items } = await products(ctx);
  assert.deepEqual(ctx.secrets, ["hainaKey"]);
  const [request] = ctx.calls;
  assert.equal(request.url.href, "https://gw-openapi.zhidemai.com/product/v1");
  assert.equal(request.method, "POST");
  assert.equal(request.headers["x-api-key"], "test-hainaKey");
  assert.equal(request.body.request_from, "haina");
  assert.equal(request.body.product_query, shop.query);
  assert.ok(request.body.question_id);
  assert.deepEqual(items.map(i => [i.price, i.pagePrice, i.url]), [["98.80", "118", offer.url], [undefined, undefined, undefined]]);
  assert.equal(items[0].shop, "旗舰店");
  assert.deepEqual((await products(fixture(shop, { data: { rows: [] } }))).items, []);
});

test("only requested sections run once, with the correct payload for each endpoint", async () => {
  const include = ["deals", "rankings", "overview", "specs", "reviews", "reviews"];
  const ctx = fixture({ query: "耳机", include, limit: 2 },
    { error_code: 0, data: { rows: [{ title: "无线耳机", url: "https://example.com/post", direct_link: "https://example.com/buy?p=1",
      digital_price: 99, coupon: [{ title: "满减券" }], product_buy_step: ["领券", "拍下"] }] } },
    { degraded: true, degradations: ["no_board_matched"], boards: [], items: [{ title: "耳机", price: null, hotness: 12 }] },
    { success: true, search_result: [{ entity_name: "耳机 A", brand: "示例", features: ["降噪"], picture: { 主图: ["https://example.com/a.jpg"] } }] },
    { success: true, search_result: [{ entity_name: "耳机 B", entity_parameter: [{ key: "重量", value: "5g", confidence: "high" }] }] },
    { success: true, search_result: [{ entity_name: "耳机 A", entity_comments: [
      ...[1, 2, 3, 4].map(n => ({ attribute_name: "优点", attribute_value: "优点" + n })),
      { attribute_name: "缺点", attribute_value: "偏重", dimension: "舒适度", count: 3,
        attribute_description: ["长时间戴着有点累"], list_link: [{ link: "https://example.com/review" }] },
    ] }] });
  const result = await products(ctx);
  assert.deepEqual(ctx.secrets, ["hainaKey"]);
  assert.deepEqual(ctx.calls.map(c => c.url.pathname), ["/hj-search/discount/v2", "/hn_ranking/v1/search",
    "/kg_basic/api/v1/search", "/kg_parameter/api/v1/search", "/kg_comment/api/v1/search"]);
  assert.ok(ctx.calls.every(c => c.url.origin === "https://gw-openapi.zhidemai.com" && c.method === "POST" &&
    c.headers["x-api-key"] === "test-hainaKey" && !c.url.search));
  assert.equal(ctx.calls[0].body.request_from, "haina");
  assert.equal(ctx.calls[0].body.product_query, "耳机");
  assert.ok(ctx.calls[0].body.question_id);
  assert.deepEqual(ctx.calls[1].body, { query: "耳机", limit: 2 });
  for (const call of ctx.calls.slice(2)) assert.deepEqual(call.body, { query: "耳机" });
  assert.equal(result.items, undefined);
  assert.equal(result.deals[0].purchaseUrl, "https://example.com/buy?p=1");
  assert.equal(result.deals[0].price, "99");
  assert.equal(result.deals[0].steps, "领券 → 拍下");
  assert.equal(result.deals[0].coupon, "满减券");
  assert.equal(result.rankings[0].price, undefined);
  assert.equal(result.degraded, true);
  assert.deepEqual(result.degradations, ["no_board_matched"]);
  assert.equal(result.overview[0].image, "https://example.com/a.jpg");
  assert.equal(result.specs[0].name, "耳机 B");
  assert.equal(result.specs[0].parameters[0].confidence, "high");
  const criticism = result.reviews[0].opinions.find(c => c.kind === "缺点");
  assert.equal(criticism.sourceCount, "3");
  assert.equal(criticism.sourceUrl, "https://example.com/review");
});

test("SKU prices are compared only within a model and specification", async () => {
  const listing = (price, url) => ({ title: "手机", final_price: price, url });
  const sku = (capacity, ...rows) => ({ sku_axes: { 容量: capacity }, sku_products: rows });
  const ctx = fixture({ query: "手机", include: ["variants"] }, { success: true, search_result: [
    { entity_name: "手机 A", sku_result: { sku_list: [
      sku("128GB", listing("3200", "https://example.com/y"), listing("999", "example.com/x"),
        listing("999", "https://example.com/x"), listing(null, "https://example.com/u")),
      sku("256GB", listing("1999", "https://example.com/z"))] } },
    { entity_name: "手机 Pro", sku_result: { sku_list: [sku("128GB", listing("2499", "https://example.com/p"))] } },
    { title: "未归类手机", price: "599" },
  ] });
  const result = await products(ctx);
  assert.deepEqual(ctx.calls.map(c => c.url.pathname), ["/kg_sku/api/v1/search"]);
  assert.deepEqual(result.variants.map(v => [v.model, v.axes.容量]), [["手机 A", "128GB"], ["手机 A", "256GB"], ["手机 Pro", "128GB"]]);
  assert.deepEqual(result.variants[0].offers.map(o => o.price), ["999", "3200", undefined]);
  assert.equal(result.variants[0].offers[0].url, "https://example.com/x");
  assert.equal(result.ungroupedOffers[0].title, "未归类手机");
  assert.match(result.priceNote, /周期/);
});

test("a public picture uses only image search without echoing its query string", async () => {
  const imageUrl = "https://example.org/photo.png?ref=private";
  const ctx = fixture({ imageUrl }, { error_code: 0, data: [{ pro_name: "手表", score: 97.5, pro_url: "https://example.com/p",
    img_url: "https://example.com/p.png", brand_name: "示例", last_cate_name: "腕表" }] });
  const result = await products(ctx);
  assert.deepEqual(ctx.calls.map(c => c.url.pathname), ["/img-search-service/v1/img_search_by_pic"]);
  assert.deepEqual(ctx.calls[0].body, { img_url: imageUrl });
  assert.equal(result.items[0].category, "腕表");
  assert.equal(result.items[0].score, "97.5");
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("bad URLs, unknown capabilities and ambiguous requests use no credentials", async () => {
  for (const input of [{}, { ...shop, include: [] }, { ...shop, include: ["image"] }, { ...shop, include: ["__proto__"] },
    { ...shop, include: ["items", "invalid"] }, { ...shop, imageUrl: "https://example.org/a" },
    ...["file:///a", "https://user:pass@example.org/a", "http://localhost/a", "http://10.0.0.1/", "http://[::1]/", "data:image/png,test"]
      .map(imageUrl => ({ imageUrl }))]) {
    const ctx = fixture(input);
    await assert.rejects(products(ctx), { code: "LIFE_INPUT" });
    assert.deepEqual([ctx.secrets, ctx.calls], [[], []]);
  }
});

test("mixed failures keep usable results and identify actual errors without including the raw response", async () => {
  const ctx = fixture({ ...shop, include: ["specs", "reviews", "rankings"] });
  ctx.api.request = async url => {
    if (url.includes("kg_comment")) return { ok: false, status: 403, body: "test-hainaKey" };
    if (url.includes("kg_parameter")) return { ok: true, body: { success: true, search_result: [] } };
    return { ok: true, body: { error_code: 502, error_msg: "test-hainaKey" } };
  };
  const result = await products(ctx);
  assert.deepEqual(result.specs, []);
  assert.equal(result.reviews, undefined);
  assert.deepEqual(result.errors.map(e => [e.section, e.code]), [["reviews", "LIFE_HTTP"], ["rankings", "LIFE_HAINA"]]);
  assert.match(result.errors[0].message, /商品评论信息/);
  assert.doesNotMatch(JSON.stringify(result), /test-hainaKey/);
  await assert.rejects(products(fixture({ ...shop, include: ["overview"] }, { success: false, search_result: [] })), { code: "LIFE_HAINA" });
  await assert.rejects(products(fixture({ ...shop, include: ["variants"] }, { success: true, search_result: [{}] })), { code: "LIFE_RESPONSE" });
  ctx.input.include = ["reviews", "rankings"];
  await assert.rejects(products(ctx), { code: "LIFE_HAINA", message: /403.*502/ });
});

test("a cancelled search cannot return a partially completed product bundle", async () => {
  const ctx = fixture({ ...shop, include: ["items", "deals"] }), controller = new AbortController();
  ctx.signal = controller.signal;
  ctx.api.request = async () => {
    controller.abort();
    return { ok: true, body: { data: { rows: [] } } };
  };
  await assert.rejects(products(ctx), { name: "AbortError" });
});

test("provider failures never look like zero matches or echo URLs and secrets", async () => {
  await assert.rejects(products(fixture(shop, { error_code: 403, error_msg: "test-hainaKey" })), { code: "LIFE_HAINA", message: /403/ });
  await assert.rejects(products(fixture(shop, { data: {} })), { code: "LIFE_RESPONSE" });
  const denied = fixture(shop);
  denied.api.request = async () => ({ ok: false, status: 403 });
  await assert.rejects(products(denied), { status: 403, message: /商品检索 Pro/ });
  await assert.rejects(nearby(fixture(poi, { status: "0", infocode: "10009", info: "test-amapKey" })), { code: "LIFE_AMAP", message: /平台.*10009/ });
  const ctx = fixture(poi);
  ctx.api.request = async url => { throw Object.assign(new Error(url), { code: "ETIMEDOUT" }); };
  await assert.rejects(nearby(ctx), { code: "ETIMEDOUT", message: "高德请求超时。" });
  for (const [status, message] of [[401, /验证/], [403, /拒绝/], [429, /受限/], [503, /503/]]) {
    ctx.api.request = async () => ({ ok: false, status, body: "test-amapKey" });
    await assert.rejects(nearby(ctx), { code: "LIFE_HTTP", status, message });
  }
});

test("Hema filters the public directory locally, separates brands and counts all matches before limiting", async () => {
  const row = { resourceName: "景田店", city: "深圳市", county: "福田区", businessFormat: "FRESH", businessFormatName: "鲜生店", bizStatus: "1" };
  const data = [row, { ...row, resourceName: "益田店" },
    { ...row, resourceName: "南山店", county: "南山区" },
    { ...row, resourceName: "东海店", businessFormat: "ALZK", businessFormatName: "超盒算NB" },
    { ...row, resourceName: "奥莱", businessFormat: "AL", businessFormatName: "奥莱店" },
    { ...row, bizStatus: "0" }, { ...row, city: "广州市" }];
  const input = { source: "hema", city: "深圳", district: "福田", query: "盒马", limit: 1 };
  const ctx = fixture(input, { data });
  const all = await nearby(ctx);
  assert.equal(all.total, 4);
  assert.deepEqual(all.byFormat, { 鲜生店: 2, 超盒算NB: 1, 奥莱店: 1 });
  assert.equal(all.items.length, 1);
  assert.equal(all.items[0].name, "景田店");
  assert.equal(all.items[0].stock, undefined);
  assert.equal(all.items[0].distanceMeters, undefined);
  for (const [query, total] of [["盒马鲜生", 2], ["超盒算 NB", 1], ["盒马奥莱", 1], ["景田", 1], ["未匹配", 0]]) {
    ctx.input = { ...input, city: "深圳市", district: "福田区", query };
    assert.equal((await nearby(ctx)).total, total);
  }
  ctx.input = { ...input, district: "南山区" };
  assert.equal((await nearby(ctx)).items[0].name, "南山店");
  assert.deepEqual(ctx.secrets, []);
  assert.deepEqual(ctx.calls.map(r => r.url.href), ["https://hema-infra-center.oss-cn-zhangjiakou.aliyuncs.com/lnc/store.json"]);
  assert.equal(ctx.calls[0].redirect, "error");
});

test("Hema reports malformed or unavailable directories and refuses proximity claims", async () => {
  const { createDirectory } = require("../plugins/life-search/hema.cjs");
  const input = { source: "hema", city: "深圳", query: "盒马" };
  const read = createDirectory();
  for (const body of [{}, { data: [] }, { data: [{ bizStatus: "1", city: "深圳市" }] }]) {
    await assert.rejects(read(fixture(input, body), input.city, input.query, 1), { code: "LIFE_RESPONSE" });
  }
  const denied = fixture(input);
  denied.api.request = async () => ({ ok: false, status: 403 });
  await assert.rejects(read(denied, input.city, input.query, 1), { code: "LIFE_HTTP", status: 403 });
  for (const mix of [{ center: "东站" }, { radius: 100 }, { source: "amap", district: "福田" }, { source: "fake" }]) {
    const ctx = fixture({ ...input, ...mix });
    await assert.rejects(nearby(ctx), { code: "LIFE_INPUT" });
    assert.deepEqual(ctx.calls, []);
    assert.deepEqual(ctx.secrets, []);
  }
});

const local = { query: "牛奶", walmart: { city: "深圳", center: "市民中心" } };
function storeFixture(response, input = local, adcode = "440304") {
  const ctx = fixture(input, { status: "1", pois: [{ name: "市民中心", adcode, location: "114.060652,22.543712", adname: "福田区" }] });
  ctx.config = { walmartServerId: "walmart-readonly" };
  ctx.tools = [];
  ctx.api.callTool = async params => { ctx.tools.push(params); return response; };
  return ctx;
}

test("local product lookup sends only coarse location and keyword to the configured service", async () => {
  const ctx = storeFixture({ structuredContent: { store_id: 1, keyword: "牛奶", products: [
    { name: "全脂奶", store_id: 1, store_name: "福星店", price: "0", stock_num: 0, unit: "盒", secret: "untrusted" },
    { name: "低脂奶", store_id: "1", price: null, stock_num: "", in_stock: false },
  ] } });
  const result = await products(ctx);
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0].url.hostname, "restapi.amap.com");
  assert.equal(ctx.calls[0].url.searchParams.get("keywords"), "市民中心");
  assert.deepEqual(ctx.secrets, ["amapKey"]);
  assert.deepEqual(ctx.tools, [{ serverId: "walmart-readonly", name: "search_products", timeoutMs: 30000,
    arguments: { keyword: "牛奶", longitude: 114.061, latitude: 22.544, area_code: "440304", page_size: 5 } }]);
  assert.deepEqual(result.store, { id: "1", name: "福星店" });
  assert.deepEqual(result.items.map(i => [i.price, i.stock]), [[0, 0], [undefined, undefined]]);
  assert.doesNotMatch(JSON.stringify(result), /untrusted|114\.060|test-amapKey/);
});

test("unconfigured or ambiguous local searches stop before either service", async () => {
  const disabled = storeFixture(null);
  disabled.config = {};
  await assert.rejects(products(disabled), { code: "LIFE_STORE_DISABLED" });
  assert.deepEqual(disabled.secrets, []);
  for (const extra of [{ include: ["items"] }, { imageUrl: "https://example.org/x.png" }, { walmart: { city: "深圳" } }]) {
    const ctx = storeFixture(null, { ...local, ...extra });
    await assert.rejects(products(ctx), { code: "LIFE_INPUT" });
    assert.deepEqual([ctx.calls, ctx.tools, ctx.secrets], [[], [], []]);
  }
  const missing = storeFixture(null, local, "not-an-area");
  await assert.rejects(products(missing), { code: "LIFE_CENTER" });
  assert.deepEqual(missing.tools, []);
});

test("mixed stores, malformed MCP data and denied requests never fall back to national prices", async () => {
  const bad = { store_id: 1, products: [{ name: "奶", store_id: 2 }] };
  for (const [response, code] of [
    [{ structuredContent: bad }, "LIFE_STORE_MISMATCH"],
    [{ content: [{ type: "text", text: "not JSON" }] }, "LIFE_RESPONSE"],
    [{ structuredContent: { store_id: 1, keyword: "咖啡", products: [] } }, "LIFE_RESPONSE"],
    [{ isError: true, content: [{ type: "text", text: "sensitive" }] }, "LIFE_STORE_MCP"],
  ]) {
    const ctx = storeFixture(response);
    await assert.rejects(products(ctx), err => err.code === code && !err.message.includes("sensitive"));
    assert.equal(ctx.calls.length, 1);
  }
  const empty = storeFixture({ content: [{ type: "text", text: JSON.stringify({ store_id: 1, products: [] }) }] });
  assert.deepEqual((await products(empty)).items, []);
});

test("Amap uses one city lookup or two calls with a verified landmark and radius", async () => {
  const results = { status: "1", pois: [{ name: "咖啡 & 茶", location: "120.1,30", distance: "0",
    business: { cost: [], tel: "0571-00000000", opentime_today: "08:00-17:00" } }] };
  const city = fixture(poi, results);
  const all = await nearby(city);
  assert.equal(all.items[0].distanceMeters, undefined);
  assert.equal(city.calls.length, 1);
  assert.equal(city.calls[0].url.searchParams.get("city_limit"), "true");
  const ctx = fixture({ ...poi, center: "东站", radius: 800 }, { status: "1", pois: [{ name: "杭州东站", location: "120.2,30.1" }] }, results);
  const { items: [spot], center } = await nearby(ctx);
  assert.deepEqual(ctx.secrets, ["amapKey"]);
  assert.deepEqual(ctx.calls.map(call => call.url.pathname), ["/v5/place/text", "/v5/place/around"]);
  const params = ctx.calls[1].url.searchParams;
  assert.equal(params.get("location"), "120.2,30.1");
  assert.equal(params.get("radius"), "800");
  assert.equal(params.get("sortrule"), "distance");
  assert.equal(center.name, "杭州东站");
  assert.equal(spot.distanceMeters, 0);
  assert.equal(spot.averageCost, undefined);
  assert.equal(spot.hoursToday, "08:00-17:00");
  assert.equal(new URL(spot.url).searchParams.get("name"), spot.name);
  assert.ok(!spot.url.includes("test-amapKey"));
});

test("no city-wide fallback if the requested center is missing or malformed", async () => {
  for (const pois of [[], [{ name: "东站", location: "800,800" }]]) {
    const ctx = fixture({ ...poi, center: "东站" }, { status: "1", pois });
    await assert.rejects(nearby(ctx), { code: "LIFE_CENTER" });
    assert.equal(ctx.calls.length, 1);
  }
  await assert.rejects(nearby(fixture({ ...poi, radius: 5 })), { code: "LIFE_INPUT" });
  await assert.rejects(nearby(fixture({ ...poi, radius: 50001, center: "东站" })), /50000/);
});

test("flight, train and hotel keep masked prices, details and route legs", async () => {
  for (const type of ["train", "flight"]) {
    const ctx = fixture({ ...route, type });
    const result = await travel(ctx, async (_, args, key) => {
      assert.equal(key, "test-flyaiKey");
      assert.deepEqual(args, ["search-" + type, "--origin", route.origin, "--destination", route.destination, "--dep-date", route.date]);
      return { data: { itemList: [{ journeys: [{ segments: [{ marketingTransportNo: "A1" }, { marketingTransportNo: "B2" }] }],
        price: "5x", ticketPrice: type === "flight" ? "340.00" : undefined, jumpUrl: "https://router.feizhu.com/detail" }] } };
    });
    assert.equal(result.items[0].price, type === "flight" ? "340.00" : "5x");
    assert.equal(result.items[0].segments.length, 2);
    assert.equal(result.items[0].url, "https://router.feizhu.com/detail");
  }
  const detailUrl = "https://router.feizhu.com/hotel?ref=source%2B1&channel=alpha&channel=beta";
  const stayResult = await travel(fixture({ ...stay, keyword: "西湖" }), async (_, args, key) => {
    assert.equal(key, "test-flyaiKey");
    assert.deepEqual(args, ["search-hotel", "--dest-name", stay.destination, "--check-in-date", stay.date,
      "--check-out-date", stay.checkOut, "--key-words", "西湖"]);
    return { data: { itemList: [{ name: "客栈", price: "¥2xx", detailUrl }] } };
  });
  assert.equal(stayResult.items[0].price, "¥2xx");
  assert.equal(stayResult.items[0].url, detailUrl);
  await assert.rejects(travel(fixture(route), async () => ({ status: "FAILED", data: { itemList: [] } })), { code: "LIFE_FLYAI" });
  await assert.rejects(travel(fixture(route), async () => ({ data: {} })), { code: "LIFE_RESPONSE" });
});

test("invalid requests stop before reading secrets", async () => {
  for (const input of [{ ...route, type: "book" }, { ...route, origin: "--help" }, { ...route, date: "2099-02-29" },
    { ...route, origin: "" }, { ...route, date: "2000-01-01" }, { ...stay, checkOut: stay.date }, { ...stay, checkOut: undefined },
    { ...stay, keyword: "--version" }, { ...stay, limit: 11 }]) {
    const ctx = fixture(input);
    await assert.rejects(travel(ctx, assert.fail), { code: "LIFE_INPUT" });
    assert.deepEqual(ctx.secrets, []);
  }
});
