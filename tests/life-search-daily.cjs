"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { travel, nearby, products } = require("../plugins/life-search/search.cjs");
const { watch, pollParcels, checkParcel } = require("../plugins/life-search/parcel-watch.cjs");
const { authorize } = require("../plugins/life-search/access.cjs");
const { checkAccess } = require("../plugins/life-search/connections.cjs");

const keys = { amapKey: "map-credential", fuelKey: "oil-credential", qweatherKey: "weather-credential",
  qweatherHost: "account.xy.qweatherapi.com", kuaidiKey: "courier-credential", kuaidiCustomer: "customer-id" };
function context(input, ...responses) {
  const ctx = { input, config: {}, keys: { ...keys }, calls: [], reads: [], signal: new AbortController().signal };
  ctx.api = {
    getSecret: async name => { ctx.reads.push(name); return ctx.keys[name]; },
    request: async (url, opts) => {
      ctx.calls.push({ url: new URL(url), ...opts });
      const body = responses.shift();
      if (body instanceof Error) throw body;
      return { ok: true, status: 200, body };
    },
  };
  return ctx;
}
const route = { type: "transit", origin: "杭州东站", destination: "上海南站", originCity: "杭州", destinationCity: "上海" };
const start = { status: "1", pois: [{ name: "杭州东站", location: "120.2,30.2", citycode: "0571" }] };
const end = { status: "1", pois: [{ name: "上海南站", location: "121.42,31.15", citycode: "021" }] };
test("bus and metro reuse only the map key, with authoritative city codes and cost fields", async () => {
  const ctx = context({ ...route, strategy: "transfers", date: "2099-01-01", time: "09:45", limit: 1 }, start, end,
    { status: "1", route: { transits: [{ distance: "51000", walking_distance: "310", cost: { duration: "3610", transit_fee: "15.50" },
      segments: [{ walking: { distance: "200" }, bus: { buslines: [
        { name: "地铁", departure_stop: { name: "A" }, arrival_stop: { name: "B" }, via_num: "4" },
      ] } }, { railway: { trip: "G1", departure_station: { name: "B" }, arrival_station: { name: "C" } } }] }] } });
  const result = await travel(ctx, assert.fail);
  assert.deepEqual(ctx.reads, ["amapKey"]);
  assert.deepEqual(ctx.calls.map(c => c.url.pathname), ["/v5/place/text", "/v5/place/text", "/v5/direction/transit/integrated"]);
  assert.equal(ctx.calls[1].url.searchParams.get("region"), "上海");
  const q = ctx.calls[2].url.searchParams;
  for (const [key, value] of Object.entries({ key: keys.amapKey, city1: "0571", city2: "021", show_fields: "cost",
    AlternativeRoute: "1", strategy: "2", time: "09-45", date: "2099-01-01" })) assert.equal(q.get(key), value);
  assert.equal(result.items[0].durationMinutes, 61);
  assert.equal(result.items[0].fare, 15.5);
  assert.equal(result.items[0].segments[1].options[0].from, "A");
  assert.equal(result.items[0].segments[2].rail.name, "G1");
  assert.doesNotMatch(JSON.stringify(result), /map-credential/);
});
test("invalid modes, unresolved stops, bad time and missing city codes cannot become a route", async () => {
  for (const arg of [{ strategy: "fly" }, { date: "2026-02-30" }, { time: "24:99" }, { vehicle: "商务" }]) {
    const ctx = context({ ...route, ...arg });
    await assert.rejects(travel(ctx), { code: "LIFE_INPUT" });
    assert.equal(ctx.reads.length, 0);
  }
  await assert.rejects(travel(context(route, { status: "1", pois: [] })), { code: "LIFE_CENTER" });
  await assert.rejects(travel(context(route, start, { status: "1", pois: [{ name: "上海南站", location: "121,31" }] })), { code: "LIFE_CENTER" });
  const noService = await travel(context(route, start, end, { status: "1", count: "0" }));
  assert.equal(noService.items.length, 0);
  await assert.rejects(travel(context(route, start, end, { status: "0", infocode: "10009" })), { code: "LIFE_AMAP" });
});
test("fuel endpoint is chosen by account configuration only; missing fuel prices stay absent", async () => {
  for (const [id, path] of [["540", "/gnyj/query"], ["48", "/cnoil/oil_city"]]) {
    const ctx = context({ source: "fuel", city: "广西壮族自治区" }, { error_code: 0,
      result: [{ city: "广东", "95h": "9.10" }, { city: "广西", "0h": "6.99", "92h": "7.01", "95h": "-", b90: "1", "98h": null }] });
    ctx.config.fuelPlan = id;
    const result = await nearby(ctx);
    assert.deepEqual(result.items, [{ region: "广西", prices: { 0: "6.99", 92: "7.01" } }]);
    assert.equal(ctx.calls[0].url.pathname, path);
    assert.equal(ctx.calls[0].url.search, "");
    assert.equal(new URLSearchParams(ctx.calls[0].body).get("key"), keys.fuelKey);
    assert.deepEqual(ctx.reads, ["fuelKey"]);
  }
  await assert.rejects(nearby(context({ source: "fuel", city: "浙江" }, { error_code: 10002, reason: keys.fuelKey })),
    { code: "LIFE_FUEL", message: /所选接口/ });
});
const geo = { code: "200", location: [{ name: "西湖", adm2: "杭州", adm1: "浙江", lon: "120.1321", lat: "30.258" }] };
const forecast = { city: "杭州市", district: "西湖区", source: "weather" };
test("six weather products use dedicated host, correct coordinate order, no other site or API key", async () => {
  const samples = [
    ["now", "/weather/v1/current/30.26/120.13", { condition: { text: "晴" }, temperature: { value: 0, unit: "°C" }, humidity: 0.66 }, "humidityPercent", 66],
    ["daily", "/weather/v1/daily/30.26/120.13", { days: [{ forecastStartTime: "2099-10-20T05:00+08:00", temperatureMax: { value: 17, unit: "°C" },
      daytime: { precipitation: { probability: 0.29 } } }] }, "dayRainPercent", 29],
    ["air", "/airquality/v1/current/30.26/120.13", { indexes: [{ name: "CN", aqi: 0 }] }, "aqi", "0"],
    ["rain", "/v7/minutely/5m", { code: "200", summary: "有雨", minutely: [{ fxTime: "12:55", precip: 0 }] }, "precipitationMm", "0"],
    ["indices", "/v7/indices/1d", { code: "200", daily: [{ name: "穿衣", category: "舒适" }] }, "level", "舒适"],
    ["alerts", "/weatheralert/v1/current/30.26/120.13", { alerts: [{ headline: "大风预警", senderName: "气象台" }] }, "sender", "气象台"],
  ];
  for (const [weather, endpoint, payload, key, expected] of samples) {
    const ctx = context({ ...forecast, weather }, geo, payload);
    const result = await nearby(ctx);
    assert.equal(result.items[0][key], expected);
    assert.deepEqual(ctx.calls.map(c => c.url.pathname), ["/geo/v2/city/lookup", endpoint]);
    assert.equal(ctx.calls[0].url.searchParams.get("adm"), "杭州市");
    if (endpoint.startsWith("/v7")) assert.equal(ctx.calls[1].url.searchParams.get("location"), "120.13,30.26");
    for (const req of ctx.calls) {
      assert.equal(req.url.host, keys.qweatherHost);
      assert.equal(req.headers["X-QW-Api-Key"], keys.qweatherKey);
      assert.equal(req.redirect, "error");
    }
    assert.doesNotMatch(JSON.stringify(result), /qweatherapi|credential/);
  }
  const empty = await nearby(context({ ...forecast, weather: "alerts" }, geo, { metadata: { zeroResult: true } }));
  assert.deepEqual(empty.items, []);
});
test("weather refuses wrong hosts, insufficient credentials and ambiguous locations before sending a key", async () => {
  for (const host of ["api.example", "x.qweatherapi.com/secret", "example@host.qweatherapi.com", "user.qweatherapi.com.test", "127.0.0.1", "user.qweatherapi.com:8443"]) {
    const ctx = context(forecast);
    ctx.keys.qweatherHost = host;
    await assert.rejects(nearby(ctx), { code: "LIFE_WEATHER_HOST" });
    assert.equal(ctx.calls.length, 0);
    assert.deepEqual(ctx.reads, ["qweatherHost"]);
  }
  const ctx = context(forecast, { location: [geo.location[0], geo.location[0]] });
  await assert.rejects(nearby(ctx), { code: "LIFE_WEATHER_CITY" });
  assert.equal(ctx.calls.length, 1);
  ctx.keys.qweatherHost = "";
  ctx.keys.kuaidiCustomer = "";
  ctx.principal = { role: "owner", source: "desktop" };
  const hint = await checkAccess(ctx);
  assert.match(hint.message, /Customer/);
  assert.match(hint.message, /API Host/);
});
const parcel = { carrier: "顺丰", number: "SF-TEST-4567", phoneLast4: "0001" };
function trace(state = "0") {
  return { nu: parcel.number, com: "shunfeng", status: "200", state, ischeck: "0", data: [
    { context: "运单 " + parcel.number + " 由 " + "0".repeat(11) + " 派送", ftime: "2099-01-02 11:00" }] };
}
test("parcel signing covers actual posted JSON and returns only masked traces and explicit ETA", async () => {
  const ctx = context({ parcel: { ...parcel, to: "浙江省杭州市西湖区" } }, { ...trace(), arrivalTime: "2099-01-03 12" });
  const result = await products(ctx);
  const call = ctx.calls[0], form = new URLSearchParams(call.body);
  assert.equal(call.url.href, "https://poll.kuaidi100.com/poll/query.do");
  assert.equal(form.get("customer"), keys.kuaidiCustomer);
  assert.equal(form.get("sign"), crypto.createHash("md5").update(form.get("param") + keys.kuaidiKey + keys.kuaidiCustomer).digest("hex").toUpperCase());
  const params = JSON.parse(form.get("param"));
  assert.equal(params.resultv2, "8");
  assert.equal(params.phone, "0001");
  assert.equal(result.estimatedArrival, "2099-01-03 12");
  assert.doesNotMatch(JSON.stringify(result), /SF-TEST-4567|0{7}|credential|customer-id/);
  assert.equal(result.numberEnding, "4567");
  assert.deepEqual(ctx.reads, ["kuaidiKey", "kuaidiCustomer"]);
});
test("parcel rejects full phone, ambiguous requests, provider failures and a mismatched waybill", async () => {
  for (const input of [{ parcel, query: "订单" }, { parcel: { ...parcel, phoneLast4: "" } },
    { parcel: { ...parcel, phoneLast4: "0".repeat(11) } }, { parcel: { ...parcel, to: "地址1号" } }]) {
    const ctx = context(input);
    await assert.rejects(products(ctx), { code: "LIFE_INPUT" });
    assert.deepEqual(ctx.reads, []);
  }
  await assert.rejects(products(context({ parcel }, { ...trace(), nu: "other" })), { code: "LIFE_PARCEL_MISMATCH" });
  await assert.rejects(products(context({ parcel }, { result: false, returnCode: "408" })), { code: "LIFE_PARCEL" });
  const empty = context({ parcel });
  empty.keys.kuaidiCustomer = "";
  await assert.rejects(products(empty), { code: "LIFE_KEY_MISSING" });
  assert.equal(empty.calls.length, 0);
});

function subscription(...replies) {
  const chatId = "onebot:private:123";
  const ctx = context({}, ...replies), data = { version: 0, value: [], notices: [], jobs: [], account: "ownerA", owner: true };
  const api = {
    ...ctx.api,
    getState: () => structuredClone(data.value),
    getStateVersion: () => ({ version: data.version, value: structuredClone(data.value) }),
    compareAndSetState: (_, version, value) => {
      if (version !== data.version) return { applied: false };
      data.version++;
      data.value = structuredClone(value);
      return { applied: true };
    },
    getCapabilities: () => ({ conversationBinding: { account: data.account, privateOwner: data.owner } }),
    getConfig: () => ctx.config,
    isOwnerPrivateChat: async id => data.owner && id === chatId,
    jobs: async job => data.jobs.push(job),
    publishConversationEvent: async event => { data.notices.push(event); return { accepted: true }; },
  };
  ctx.api = api;
  ctx.config.parcelAlerts = true;
  const direct = args => ({ ...ctx, args, tool: undefined, command: { name: "parcelwatch", prefix: "/", invokedName: "订阅快递" },
    message: { chatId, id: "msg", messageType: "private", sender: { id: "123" }, direction: "in", content: "/订阅快递 " + args },
    principal: { source: "channel", channelId: "test", role: "owner", senderId: "123", chatId, messageType: "private",
      interactionOrigin: { chatId, requesterIds: ["123"] } } });
  const run = async (id = data.value[0]?.id) => checkParcel({ ...ctx, input: { id },
    message: { chatId, messageType: "private" }, principal: { channelId: "test", source: "lifecycle", chatId, role: "owner" } });
  const poll = () => pollParcels({ ...ctx, message: { chatId: "", messageType: "system" } });
  const start = () => watch(direct("顺丰 " + parcel.number + " 0001"), "ownerA");
  return { ctx, data, direct, start, run, poll };
}
test("subscription needs the owner's direct command, protects credentials, deduplicates and honors cancellation", async () => {
  const { ctx, data, direct, start, run, poll } = subscription(trace());
  const action = direct("列表");
  await assert.rejects(authorize({ ...action, tool: "search_products" }, "watch"));
  await assert.rejects(authorize({ ...action, principal: { ...action.principal, role: "member" } }, "watch"));
  ctx.config.parcelAlerts = false;
  await assert.rejects(start(), { code: "LIFE_WATCH_OFF" });
  assert.equal(ctx.calls.length, 0);
  ctx.config.parcelAlerts = true;
  await start();
  await start();
  assert.equal(data.value.length, 1);
  assert.doesNotMatch(JSON.stringify(data.value), /SF-TEST-4567|credential|customer-id/);
  assert.match(await watch(action, "ownerA"), /尾号 4567/);
  const id = data.value[0].id;
  await poll();
  assert.equal(data.jobs.length, 0);
  data.value[0].due = Date.now() - 10;
  await poll();
  assert.deepEqual(data.jobs[0].input, { id });
  await watch(direct("停止 " + id), "ownerA");
  await run(id);
  assert.equal(data.value.length, 0);
  assert.equal(ctx.calls.length, 1);
});
test("watcher stops on owner removal, account change, replaced Key, expiry and disablement", async () => {
  for (const kind of ["owner", "account", "key", "expired", "disabled"]) {
    const { ctx, data, start, run, poll } = subscription(trace());
    await start();
    data.value[0].due = Date.now() - 10;
    if (kind === "owner") data.owner = false;
    if (kind === "account") data.account = "different-account";
    if (kind === "key") ctx.keys.kuaidiKey = "new-credential";
    if (kind === "expired") data.value[0].expires = Date.now() - 100;
    if (kind === "disabled") ctx.config.parcelAlerts = false;
    await poll();
    await run();
    assert.equal(ctx.calls.length, 1);
    assert.equal(data.notices.length, 0);
  }
});
test("atomic polling sends changes once, skips unchanged traces and finishes at delivery", async () => {
  const { ctx, data, start, run } = subscription(trace(), trace(), trace("5"), trace("3"));
  await start();
  for (const total of [0, 1, 2]) {
    data.value[0].due = Date.now() - 100;
    await Promise.all([run(), run()]);
    assert.equal(data.notices.length, total);
  }
  assert.equal(ctx.calls.length, 4);
  assert.equal(data.value.length, 0);
  assert.equal(data.notices[0].expectedAccount, "ownerA");
  assert.equal(data.notices[1].ownerPrivate, true);
  assert.match(data.notices[1].text, /签收/);
  assert.doesNotMatch(JSON.stringify(data.notices), /SF-TEST-4567|0{7}/);
});
test("if binding changes while querying, no update is delivered", async () => {
  const { ctx, data, start, run } = subscription(trace());
  await start();
  data.value[0].due = Date.now() - 100;
  ctx.api.request = () => { data.account = "ownerB"; return { ok: true, body: trace("3") }; };
  await run();
  assert.equal(data.notices.length, 0);
});
test("delivery retry uses the same notice ID and does not query the carrier twice", async () => {
  const { ctx, data, start, run } = subscription(trace(), trace("3"));
  await start();
  data.value[0].due = Date.now() - 10;
  ctx.api.publishConversationEvent = async event => {
    data.notices.push(event);
    return { accepted: data.notices.length > 1 };
  };
  await run();
  assert.equal(data.value.length, 1);
  data.value[0].due = Date.now() - 10;
  await run();
  assert.equal(data.notices[0].id, data.notices[1].id);
  assert.equal(ctx.calls.length, 2);
  assert.equal(data.value.length, 0);
});
