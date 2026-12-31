"use strict";

const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const host = path.resolve(process.env.OPENBOT_HOST_ROOT || process.argv[2] || path.join(__dirname, "../../openbot"));
const lib = file => require(path.join(host, "electron/lib", file));
// Skip the host's per-site waiting time only in this isolated, fully mocked test process.
if (!process.argv.includes("--live-hema")) {
  const pace = lib("features/website-request-pacer.cjs");
  pace.websiteRequests = pace.createWebsiteRequestPacer({ sleep: async () => {} });
}
const fromHost = require("node:module").createRequire(path.join(host, "package.json"));
const { Client } = fromHost("@modelcontextprotocol/client");
const { StdioClientTransport } = fromHost("@modelcontextprotocol/client/stdio");
const pluginPath = path.resolve(process.env.LIFE_SEARCH_PACKAGE || path.join(__dirname, "../plugins/life-search"));
const proc = lib("plugins/plugin-process.cjs"), createProcess = proc.createPluginProcessRuntime;
const { createChannelPluginRuntimeService, shutdownPluginWorkers } = lib("features/channels/channel-plugin-runtime-service.cjs");
const { decidePluginAuthorization, pluginAuthorization } = lib("plugins/plugin-authorization.cjs");

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-life-search-"));
  let runtime, storage, mcp;
  try {
    const owner = "123456", chatId = "onebot:private:" + owner;
    const channel = { id: "life", enabled: true, platform: "qq", connected: true, chatSessions: { [chatId]: "session" },
      config: { ownerUsers: [owner], selfId: "456789", agentId: "assistant", provider: "onebot" } };
    const store = { root, data: { channels: [channel], settings: {}, sessions: [{ id: "session", channelId: "life", channelChatId: chatId }] },
      save() {}, async flush() {} };
    const array = key => store.data[key] ||= [];
    const commands = lib("commands/extensions/plugin-commands.cjs").createPluginCommands({
      fs, path, getStore: () => store, getCommands: () => ({}), ensureStoreArray: array });
    const imported = await commands.importPluginFromPath({ pluginPath });
    assert.equal(imported.authorization.status, "pending");
    const [saved] = array("plugins");
    decidePluginAuthorization(saved, pluginAuthorization(saved).fingerprint, true);
    const entry = { id: "grocery-test", channelId: channel.id, mcpType: "stdio", enabled: true };
    channel.config.botPlugins[0].config.walmartServerId = entry.id;
    let permitStore = true;
    const storeCalls = [];
    mcp = new Client({ name: "openbot-fixture", version: "1.0.0" });
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(__dirname, "fixtures/life-search-store.cjs")],
      cwd: root, stderr: "pipe" }));
    const pluginTools = lib("plugins/plugin-tools.cjs").createPluginToolService({
      entries: () => [entry],
      allowedTools: async () => permitStore ? ["mcp__grocery-test__search_products"] : [],
      async request(id, method, params) {
        assert.equal(id, entry.id);
        if (method === "tools/list") return mcp.listTools();
        assert.equal(method, "tools/call");
        assert.equal(params.name, "search_products");
        storeCalls.push(params.arguments);
        return mcp.callTool(params);
      },
    });
    const registry = lib("features/channels/channel-plugin-registry-service.cjs").createChannelPluginRegistryService({
      store, ensureStoreArray: array, scheduleSave() {} });
    const [plugin] = registry.botPluginsFor(channel);
    assert.deepEqual(plugin.ui.sections[0].widgets.filter(w => w.type === "secret").map(w => w.key),
      ["hainaKey", "amapKey", "flyaiKey", "haodankuKey", "mcdToken", "taxiKey"]);
    assert.deepEqual(plugin.ui.sections.find(s => s.id === "daily").widgets.filter(w => w.type === "secret").map(w => w.key),
      ["kuaidiKey", "kuaidiCustomer", "qweatherHost", "qweatherKey", "fuelKey"]);
    if (process.argv.includes("--prepare")) {
      const environment = lib("plugins/plugin-environment.cjs");
      const receipt = await environment.prepareEnvironment(root, plugin);
      const cli = require.resolve("@fly-ai/flyai-cli/dist/flyai-bundle.cjs", { paths: [receipt.packageRoot] });
      const node = environment.availableAsset(root, "node").executable;
      for (const [name, flag] of Object.entries({ "search-train": "--dep-date", "search-flight": "--dep-date",
        "search-hotel": "--check-in-date", "keyword-search": "--query", "ai-search": "--query",
        "search-poi": "--city-name", "search-marriott-hotel": "--key-words", "search-marriott-package": "--province-or-city" })) {
        const help = require("node:child_process").execFileSync(node, [cli, name, "--help"],
          { encoding: "utf8", windowsHide: true, timeout: 5000, env: { HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot } });
        assert.ok(help.includes(flag), name);
      }
      console.log("Host prepared the locked CLI and verified all eight search commands.");
    }
    // Run the imported package in a fresh host process with a local CLI double. No provider credentials are used.
    const fixture = path.join(root, "fixture"), client = path.join(fixture, "node_modules/@fly-ai/flyai-cli/dist");
    fs.cpSync(plugin.basePath, fixture, { recursive: true });
    fs.mkdirSync(client, { recursive: true });
    fs.writeFileSync(path.join(client, "flyai-bundle.cjs"), [
      'const assert = require("node:assert/strict");',
      'assert.equal(process.env.FLYAI_API_KEY, "fixture-flyai");',
      'assert.deepEqual(process.argv.slice(2), ["search-train","--origin","上海","--destination","杭州","--dep-date","2099-03-01"]);',
      'const item = { journeys: [{segments:[{marketingTransportNo:"G1"}]}], price:"5x" };',
      'console.log(JSON.stringify({data:{itemList:[item]}}));',
    ].join("\n"));
    proc.createPluginProcessRuntime = options => createProcess({ ...options, resolveLaunch(spec) {
      return { ...spec, command: process.execPath, pluginRoot: fixture, args: [path.join(fixture, path.basename(spec.args[0]))],
        runtimeEnv: {}, runtimePath: path.dirname(process.execPath) };
    } });
    const paths = lib("context/context-paths.cjs").createContextPaths({ root });
    storage = lib("context/channel-storage-repository.cjs").createChannelStorageRepository({ fs, paths });
    let seq = 0;
    const makeId = prefix => prefix + "-" + ++seq;
    const secrets = new Map([["secret:hainaKey", "fixture-ha"], ["secret:amapKey", "fixture-map"]]);
    const urls = [], replies = [], writes = [], notices = [];
    let delivered = false;
    runtime = createChannelPluginRuntimeService({ fs, path, store, pluginTools, ensureStoreArray: array, resolveChannel: () => channel,
      sendChannelSystemReply: async (_, chat, result) => replies.push({ chat, result }),
      replyToMentionedMessageId: () => "",
      async publishConversationEvent({ input, chatId: target }, options) {
        options.assertActive();
        assert.equal(target, chatId);
        notices.push(input);
        return { id: input.id, accepted: true };
      },
      botPluginsFor: registry.botPluginsFor, makeId, safeError: err => err.message || String(err), isNapCatOneBotChannel: () => true,
      getTaskRepository: () => storage.backgroundAgentRepository, pluginData: storage.pluginDataStore.background,
      pluginStateScopeId: registry.pluginStateScopeId, setPluginState: registry.setPluginState,
      getPluginState(...args) { return secrets.has(args[4]) ? { value: secrets.get(args[4]) } : registry.getPluginState(...args); },
      secretStore: { isSecretEnvelope: e => !!e?.value, decryptSecret: e => e.value },
      readResponseBytes: async response => Buffer.from(await response.arrayBuffer()),
      async guardedFetch(url, opts) {
        const { hostname, pathname, searchParams } = new URL(url);
        urls.push(pathname);
        if (hostname === "poll.kuaidi100.com") {
          const form = new URLSearchParams(opts.body), param = JSON.parse(form.get("param"));
          assert.equal(form.get("customer"), "fixture-customer");
          assert.equal(opts.method, "POST");
          return Response.json({ status: "200", com: param.com, nu: param.num,
            ischeck: delivered ? "1" : "0", state: delivered ? "3" : "0",
            data: [{ time: "2026-12-29 10:30:00", context: delivered ? "已签收" : "发往杭州" }] });
        }
        if (hostname === "apis.juhe.cn") {
          assert.equal(pathname, "/gnyj/query");
          assert.equal(new URLSearchParams(opts.body).get("key"), "fixture-fuel");
          return Response.json({ error_code: 0, result: [{ city: "浙江", "92h": "7.23" }] });
        }
        if (hostname === "user.xy.qweatherapi.com") {
          assert.equal(opts.headers["x-qw-api-key"], "fixture-weather");
          if (pathname === "/geo/v2/city/lookup") return Response.json({ code: "200",
            location: [{ name: "杭州", adm1: "浙江", adm2: "杭州", lat: "30.25", lon: "120.16" }] });
          assert.equal(pathname, "/weather/v1/current/30.25/120.16");
          return Response.json({ temperature: { value: 21, unit: "°C" }, condition: { text: "多云" } });
        }
        if (hostname === "v3.api.haodanku.com") {
          assert.equal(searchParams.get("apikey"), "fixture-hdk");
          assert.equal(searchParams.get("latitude"), "30200000");
          assert.equal(searchParams.get("sortField"), "6");
          return Response.json({ code: 200, data: [{ name: "奶茶券", sellPrice: "8.90", distributionCost: "3" }] });
        }
        if (hostname === "mcp.mcd.cn" || hostname === "mcp.amap.com") {
          assert.equal(opts.method, "POST");
          if (hostname === "mcp.mcd.cn") assert.equal(opts.headers.authorization, "Bearer fixture-mcd");
          else assert.equal(searchParams.get("key"), "fixture-taxi");
          const { method, params, id } = JSON.parse(opts.body);
          const rpc = result => Response.json({ jsonrpc: "2.0", id, result }, { headers: { "mcp-session-id": "session1" } });
          if (method === "initialize") return rpc({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
          assert.equal(opts.headers["mcp-session-id"], "session1");
          if (method === "notifications/initialized") return new Response(null, { status: 202 });
          if (method === "tools/list") return rpc({ tools: ["query-nearby-stores", "calculate-price", "get_taxi_service", "confirm_order", "create-order"].map(name => ({ name })) });
          assert.equal(method, "tools/call");
          const reply = body => rpc({ content: [{ type: "text", text: JSON.stringify(body) }] });
          if (params.name === "query-nearby-stores") return reply({ success: true,
            data: [{ storeCode: "s1", storeName: "测试餐厅", address: "测试门店地址" }] });
          if (params.name === "calculate-price") return reply({ success: true, data: { price: 1350,
            productList: [{ productCode: "101", productName: "汉堡", quantity: 1 }], takeWayList: [{ code: "T", name: "外带" }] } });
          if (params.name === "get_taxi_service") return reply({ cardScene: "amap_car_plan", businessData: "opaque-plan",
            cars: [{ selected: true, name: "经济", price: "36元" }] });
          if (params.name === "create-order") {
            assert.deepEqual(params.arguments, { storeCode: "s1", takeWayCode: "T", beType: 1, items: [{ productCode: "101", quantity: 1 }] });
            writes.push(params.name);
            return reply({ success: true, data: { orderId: "M01" } });
          }
          assert.equal(params.name, "confirm_order");
          assert.deepEqual(params.arguments, { agent_name: "OpenBot", cardScene: "amap_car_plan", businessData: "opaque-plan" });
          writes.push(params.name);
          return reply({ cardScene: "amap_car_order" });
        }
        if (hostname === "hema-infra-center.oss-cn-zhangjiakou.aliyuncs.com") {
          assert.equal(String(url), "https://hema-infra-center.oss-cn-zhangjiakou.aliyuncs.com/lnc/store.json");
          assert.equal(opts.method, "GET");
          assert.ok(!JSON.stringify(opts.headers).includes("fixture-"));
          if (process.argv.includes("--live-hema")) return fetch(url, opts);
          return Response.json({ data: [{ resourceName: "测试门店", city: "深圳市", county: "福田区",
            businessFormat: "FRESH", businessFormatName: "鲜生店", bizStatus: "1" }] });
        }
        if (hostname === "gw-openapi.zhidemai.com") {
          assert.equal(opts.headers["x-api-key"], "fixture-ha");
          const body = JSON.parse(opts.body);
          if (pathname === "/img-search-service/v1/img_search_by_pic") {
            assert.deepEqual(body, { img_url: "https://example.org/photo.jpg" });
            return Response.json({ error_code: 0, data: [{ pro_name: "相似键盘" }] });
          }
          if (pathname.startsWith("/kg_")) {
            assert.deepEqual(body, { query: "键盘" });
            if (pathname.includes("comment")) return Response.json({}, { status: 403 });
            return Response.json({ success: true, search_result: [] });
          }
          if (pathname === "/hn_ranking/v1/search") {
            assert.deepEqual(body, { query: "键盘", limit: 2 });
            return Response.json({ boards: [], items: [], degraded: true, degradations: ["no_board_matched"] });
          }
          assert.equal(body.product_query, "键盘");
          return Response.json({ error_code: 0, data: { rows: [{ title: "机械键盘", price: 88 }] } });
        }
        assert.equal(hostname, "restapi.amap.com");
        assert.equal(searchParams.get("key"), "fixture-map");
        if (pathname === "/v5/direction/transit/integrated") {
          assert.equal(searchParams.get("city1"), "0571");
          assert.equal(searchParams.get("destination"), "120.155,30.25");
          return Response.json({ status: "1", route: { transits: [{ cost: { duration: "1620", transit_fee: "4" },
            segments: [{ bus: { buslines: [{ name: "地铁1号线", departure_stop: { name: "火车东站" }, arrival_stop: { name: "龙翔桥" } }] } }] }] } });
        }
        if (searchParams.get("region") === "深圳") {
          const name = searchParams.get("keywords");
          const futian = name === "市民中心";
          return Response.json({ status: "1", pois: [{ name, adcode: futian ? "440304" : "440305",
            location: futian ? "114.060500,22.543700" : "113.974000,22.537000", adname: futian ? "福田区" : "南山区" }] });
        }
        if (pathname.endsWith("/text")) return Response.json({ status: "1", pois: [searchParams.get("keywords") === "龙翔桥" ?
          { name: "龙翔桥", location: "120.155,30.25", citycode: "0571" } : { name: "杭州东站", location: "120.2,30.2", citycode: "0571" }] });
        assert.equal(searchParams.get("location"), "120.2,30.2");
        return Response.json({ status: "1", pois: [{ name: "咖啡店", distance: "120" }] });
      },
    });
    const principal = lib("features/channels/channel-permissions.cjs").channelPrincipalForMessage;
    function context(sender = owner, messageType = "private") {
      const row = { id: makeId("msg"), chatId: "onebot:" + messageType + ":" + sender, messageType, sender: { id: sender },
        direction: "in", content: "搜索", createdAt: Date.now() };
      return { row, purpose: "chat", requestId: makeId("turn"), channelPrincipal: principal(channel, row) };
    }
    const prefix = "plugin__life-search__search_";
    const tools = ctx => runtime.pluginToolSchemas(ctx).filter(t => t.function.name.startsWith(prefix));
    assert.equal(tools(context()).length, 3);
    assert.equal(tools(context("199999")).length, 0);
    assert.equal(tools(context(owner, "group")).length, 0);
    const stale = context();
    channel.config.ownerUsers = [];
    assert.equal(tools(context()).length, 0);
    assert.equal(tools(stale).length, 0);
    channel.config.ownerUsers = ["199999"];
    assert.equal(tools(context("199999")).length, 3);
    assert.equal(tools(context(owner)).length, 0);
    const other = context(owner);
    other.channelPrincipal.role = "owner";
    assert.equal(tools(other).length, 0);
    async function assertBlocked(ctx) {
      await assert.rejects(async () => runtime.runNativePluginTool(prefix + "products",
        { action: "start", input: { query: "键盘" }, requestKey: makeId("blocked") }, ctx), /工具已不可用/);
    }
    await assertBlocked(stale);
    await assertBlocked(other);
    await assertBlocked(context("199999", "group"));
    assert.deepEqual([urls, storeCalls], [[], []]);
    channel.config.ownerUsers = [owner];
    async function search(name, input, expected = "completed") {
      const ctx = context();
      const tool = name === "prepare" ? "plugin__life-search__prepare_order" : prefix + name;
      let job = await runtime.runNativePluginTool(tool, { action: "start", input, requestKey: makeId("tool") }, ctx);
      for (let i = 0; i < 180 && job.status === "running"; ++i) {
        await delay(80);
        job = await runtime.runPluginTool({ action: "status", pluginId: plugin.id, jobId: job.id }, ctx);
      }
      assert.equal(job.status, expected, JSON.stringify(job));
      assert.doesNotMatch(JSON.stringify(job), /fixture-(map|ha|flyai|mcd|hdk|taxi|weather|customer|fuel|parcel)|opaque-plan/);
      return job.result ?? job.error;
    }
    const route = { type: "train", origin: "上海", destination: "杭州", date: "2099-03-01" };
    assert.match(JSON.stringify(await search("travel", route, "failed")), /飞猪 AI API Key/);
    secrets.set("secret:flyaiKey", "fixture-flyai");
    const [products, nearby, travel] = await Promise.all([
      search("products", { query: "键盘" }), search("nearby", { city: "杭州", center: "杭州东站", query: "咖啡" }), search("travel", route),
    ]);
    assert.equal(products.items[0].price, "88");
    assert.equal(nearby.items[0].distanceMeters, 120);
    assert.equal(travel.items[0].price, "5x");
    assert.deepEqual(urls.sort(), ["/product/v1", "/v5/place/around", "/v5/place/text"]);
    urls.length = 0;
    const bundle = await search("products", { query: "键盘", include: ["deals", "rankings", "overview", "variants", "specs", "reviews"], limit: 2 });
    assert.equal(bundle.deals[0].price, "88");
    assert.equal(bundle.errors.length, 1);
    assert.equal(bundle.errors[0].status, 403);
    assert.match(bundle.errors[0].message, /商品评论信息/);
    assert.equal(bundle.degraded, true);
    const similar = await search("products", { imageUrl: "https://example.org/photo.jpg" });
    assert.equal(similar.items[0].title, "相似键盘");
    assert.deepEqual(urls.sort(), ["/hj-search/discount/v2", "/hn_ranking/v1/search", "/img-search-service/v1/img_search_by_pic",
      "/kg_basic/api/v1/search", "/kg_comment/api/v1/search", "/kg_parameter/api/v1/search", "/kg_sku/api/v1/search"]);
    urls.length = 0;
    const cityStores = await search("nearby", { city: "深圳", source: "hema", query: "盒马", limit: 1 });
    const districtStores = await search("nearby", { city: "深圳", district: "福田区", source: "hema", query: "盒马鲜生" });
    assert.ok(cityStores.total >= districtStores.total && districtStores.total > 0);
    assert.equal(cityStores.items.length, 1);
    assert.ok(districtStores.items.every(item => item.district === "福田区" && item.format === "鲜生店"));
    assert.deepEqual(urls, ["/lnc/store.json"]);
    if (process.argv.includes("--live-hema")) console.log("Live Hema directory, Shenzhen", cityStores.byFormat, "Futian", districtStores.byFormat);
    assert.equal(storeCalls.length, 0);
    const shop = (center, status) => search("products", { query: "蒙牛纯牛奶", walmart: { city: "深圳", center } }, status);
    const futian = await shop("市民中心"), nanshan = await shop("世界之窗");
    assert.deepEqual([futian.store.id, nanshan.store.id], ["20269", "20272"]);
    assert.deepEqual(futian.items.map(i => i.stock), [248, 104]);
    assert.deepEqual(nanshan.items.map(i => i.stock), [90, 195]);
    assert.deepEqual(futian.items.map(i => i.barcode), nanshan.items.map(i => i.barcode));
    assert.deepEqual(storeCalls.map(c => c.area_code), ["440304", "440305"]);
    assert.equal(storeCalls.some(c => JSON.stringify(c).includes("fixture-map")), false);
    permitStore = false;
    assert.match(JSON.stringify(await shop("市民中心", "failed")), /未获准/);
    assert.equal(storeCalls.length, 2);
    console.log("Offline MCP replay passed for two Shenzhen stores and denied access.");
    secrets.set("secret:taxiKey", "fixture-taxi");
    secrets.set("secret:mcdToken", "fixture-mcd");
    secrets.set("secret:haodankuKey", "fixture-hdk");
    const check = await runtime.runPluginAction(channel, plugin, plugin.actions.find(a => a.id === "check-access"), {});
    assert.match(check.message, /麦当劳查询工具可见/);
    const cafe = await search("nearby", { source: "meituan", city: "杭州", center: "杭州东站", query: "奶茶" });
    assert.equal(cafe.items[0].price, "8.90");
    const taxi = { originCity: "杭州市", origin: "杭州东站", destination: "西湖", vehicle: "经济" };
    const quote = await search("travel", { ...taxi, type: "taxi" });
    assert.equal(quote.items[0].estimatedPrice, "36元");
    const visible = () => runtime.pluginToolSchemas(context()).some(t => t.function.name === "plugin__life-search__prepare_order");
    assert.equal(visible(), false);
    Object.assign(channel.config.botPlugins[0].config, { enableOrders: true, mcdOrders: true, taxiSigned: true });
    assert.equal(visible(), true);
    const settingsAction = id => runtime.runPluginAction(channel, registry.botPluginsFor(channel)[0], plugin.actions.find(a => a.id === id), {});
    assert.match((await settingsAction("bind-orders")).message, /已绑定/);
    async function command(content) {
      const { row, channelPrincipal } = context();
      const before = replies.length;
      Object.assign(row, { content, channelPrincipal });
      assert.equal(runtime.handleBotPluginMessage(channel, row, channelPrincipal, {}), true);
      for (let i = 0; i < 600 && replies.length === before; i++) await delay(50);
      assert.equal(replies.length, before + 1);
      assert.equal(replies.at(-1).chat, chatId);
      return replies.at(-1).result;
    }
    const meal = await search("prepare", { service: "mcd", city: "杭州", center: "东站", storeCode: "s1",
      items: [{ productCode: "101", quantity: 1 }] });
    assert.match(meal.command, /13\.50元/);
    assert.deepEqual(writes, []);
    assert.match(await command(meal.command), /M01/);
    assert.match(await command(meal.command), /失效/);
    const ride = await search("prepare", { ...taxi, service: "taxi" });
    assert.match(ride.command, /免密/);
    assert.match(await command(ride.command), /高德已创建/);
    assert.deepEqual(writes, ["create-order", "confirm_order"]);
    const pending = await search("prepare", { ...taxi, service: "taxi" });
    assert.match((await settingsAction("revoke-orders")).message, /撤销/);
    assert.match(await command(pending.command), /绑定/);
    assert.equal(writes.length, 2);
    for (const [key, value] of Object.entries({ kuaidiKey: "fixture-parcel", kuaidiCustomer: "fixture-customer",
      qweatherHost: "user.xy.qweatherapi.com", qweatherKey: "fixture-weather", fuelKey: "fixture-fuel" })) secrets.set("secret:" + key, value);
    const bus = await search("travel", { type: "transit", originCity: "杭州", origin: "杭州东站", destination: "龙翔桥" });
    assert.equal(bus.items[0].fare, 4);
    assert.equal(bus.items[0].durationMinutes, 27);
    assert.equal((await search("nearby", { source: "weather", city: "杭州" })).items[0].temperature.value, 21);
    assert.equal((await search("nearby", { source: "fuel", city: "浙江省" })).items[0].prices["92"], "7.23");
    assert.equal((await search("products", { parcel: { carrier: "圆通", number: "YT-TEST-0001" } })).status, "在途");
    assert.match(await command("/订阅快递 圆通 YT-TEST-0001"), /启用快递提醒/);
    channel.config.botPlugins[0].config.parcelAlerts = true;
    assert.match(await command("/订阅快递 圆通 YT-TEST-0001"), /已订阅/);
    const stateArgs = [channel, plugin.id, "channel", channel.id, "parcel.subscriptions.v1"];
    const watches = registry.getPluginState(...stateArgs);
    assert.equal(watches.length, 1);
    assert.doesNotMatch(JSON.stringify(watches), /YT-TEST-0001|fixture-parcel/);
    registry.setPluginState(...stateArgs, [{ ...watches[0], due: Date.now() - 5000 }]);
    delivered = true;
    await runtime.runPluginPoll(channel, registry.botPluginsFor(channel)[0], true);
    for (let i = 0; i < 200 && (!notices.length || registry.getPluginState(...stateArgs).length); ++i) await delay(50);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].ownerPrivate, true);
    assert.ok(notices[0].expectedAccount);
    assert.match(notices[0].text, /已签收/);
    assert.doesNotMatch(notices[0].text, /YT-TEST-0001/);
    assert.equal(registry.getPluginState(...stateArgs).length, 0);
    console.log("Simulated transit, weather, fuel and courier calls plus owner-scoped scheduled delivery passed.");
    console.log("Isolated owner command and consent gates passed with simulated McDonald’s and Amap transactions.");
    console.log("Life Search passed host import, owner permissions, all eight simulated Haina endpoints, Amap and FlyAI.");
  } finally {
    proc.createPluginProcessRuntime = createProcess;
    await runtime?.stopAllPluginPolls();
    await shutdownPluginWorkers();
    await mcp?.close();
    await storage?.pauseForDataSnapshot();
    storage?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
