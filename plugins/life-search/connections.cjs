"use strict";
const crypto = require("node:crypto");
const { fail, invalid, secret, responseFor } = require("./common.cjs");

const accounts = new Map([
  ["haodanku", ["haodankuKey", "好单库推广应用 API Key"]],
  ["mcd", ["mcdToken", "麦当劳 MCP Token"]],
  ["taxi", ["taxiKey", "高德打车专用 Web 服务 Key"]],
]);

function credential(ctx, service) {
  return secret(ctx, ...accounts.get(service));
}

// 不注册全量 MCP。模型没有原始 tools/call 入口，远端只接受固定站点和操作。
const services = {
  mcd: { label: "麦当劳", endpoint: "https://mcp.mcd.cn/",
    read: ["query-nearby-stores", "query-meals", "query-meal-detail", "calculate-price", "order-list", "query-order"],
    write: "create-order" },
  taxi: { label: "高德打车", endpoint: "https://mcp.amap.com/rest/amap_car/dev/mcp",
    read: ["get_taxi_service", "query_orders"], write: "confirm_order" },
};
function extract(reply, id, label) {
  const raw = reply.body;
  const parts = typeof raw !== "string" ? [raw] : raw.trim().startsWith("{") ? [raw] :
    raw.split(/\r?\n\r?\n/).map(block => block.split(/\r?\n/).filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).trimStart()).join("\n")).filter(Boolean);
  for (const part of parts) {
    let message = part;
    if (typeof part === "string") {
      try { message = JSON.parse(part); } catch { continue; }
    }
    if (message?.id !== id || message.jsonrpc !== "2.0") continue;
    if (message.error || message.result?.isError) fail("LIFE_MCP", label + "未完成请求，请核对授权及参数。");
    if (message.result) return message.result;
  }
  invalid(label);
}
function business(result, label, key) {
  let payload = result.structuredContent;
  if (payload == null) {
    const blocks = result.content?.filter?.(item => item.type === "text");
    if (blocks?.length !== 1 || typeof blocks[0].text !== "string") invalid(label);
    try { payload = JSON.parse(blocks[0].text); } catch { invalid(label); }
  }
  if (!payload || typeof payload !== "object" || JSON.stringify(payload).includes(key)) invalid(label);
  if (payload.success === false || (payload.code != null && !["0", "200"].includes(String(payload.code))))
    fail("LIFE_SERVICE", label + "未完成请求，请在官方应用核对服务状态。");
  return payload;
}
async function connect(ctx, service, key) {
  if (!Object.hasOwn(services, service)) fail("LIFE_TOOL_DENIED", "未授权的服务。");
  const { label, endpoint, read, write } = services[service];
  const url = endpoint + (service === "taxi" ? "?key=" + encodeURIComponent(key) : "");
  const headers = { accept: "application/json, text/event-stream", "content-type": "application/json" };
  if (service === "mcd") headers.authorization = "Bearer " + key;
  let sequence = 0;
  async function rpc(method, params, notify = false) {
    const id = notify ? undefined : ++sequence;
    const reply = await responseFor(ctx, label, url, { method: "POST", responseType: "text", headers: { ...headers },
      body: { jsonrpc: "2.0", id, method, params } });
    if (notify) return;
    const result = extract(reply, id, label);
    if (method === "initialize") {
      const session = reply.headers?.["mcp-session-id"];
      if (session) {
        if (!/^[!-~]{1,1024}$/.test(session)) invalid(label);
        headers["mcp-session-id"] = session;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(result.protocolVersion)) invalid(label);
      headers["mcp-protocol-version"] = result.protocolVersion;
    }
    return result;
  }
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {},
    clientInfo: { name: "OpenBot", version: require("./package.json").version } });
  await rpc("notifications/initialized", {}, true);
  const call = async (name, args) => business(await rpc("tools/call", { name, arguments: args }), label, key);
  return {
    query(name, args) {
      if (!read.includes(name)) fail("LIFE_TOOL_DENIED", "该操作不在查询白名单中。");
      return call(name, args);
    },
    async available() {
      const names = [];
      let cursor;
      for (let page = 0; page < 6; page++) {
        const listing = await rpc("tools/list", cursor ? { cursor } : {});
        if (!Array.isArray(listing.tools)) invalid(label);
        names.push(...listing.tools.map(t => t?.name));
        cursor = listing.nextCursor;
        if (!cursor) break;
        if (typeof cursor !== "string" || cursor.length > 2048) invalid(label);
      }
      const supports = service === "mcd" ? ["query-nearby-stores", "calculate-price", write] : [read[0], write];
      return { query: names.includes(read[0]), create: supports.every(name => names.includes(name)) };
    },
    // 仅供主人直接指令在一次性确认完成后调用，禁止透传工具名。
    submit(args) {
      if (ctx.command?.name !== "lifeconfirm" || ctx.tool || ctx.principal?.role !== "owner")
        fail("LIFE_TOOL_DENIED", "下单仅允许主人私聊确认。");
      if (service === "taxi" && args.cardScene !== "amap_car_plan") fail("LIFE_INPUT", "只能确认行前规划。");
      return call(write, args);
    },
  };
}

const bindingState = "order.access.v1";
function desktop(ctx) {
  if (ctx.principal?.source !== "desktop" || ctx.principal.role !== "owner" || ctx.tool || ctx.command)
    fail("LIFE_TOOL_DENIED", "请在实例设置中检查接入状态。");
}
function tag(ctx, service, key, generation) {
  return crypto.createHmac("sha256", key).update(JSON.stringify([ctx.principal.channelId, service, generation])).digest("hex");
}
async function binding(ctx, service, key) {
  const grant = await ctx.api.getState(bindingState, "channel");
  if (!grant?.generation || grant[service] !== tag(ctx, service, key, grant.generation))
    fail("LIFE_GRANT", "请在实例的「下单授权与签约」中绑定当前凭据。");
  return grant.generation;
}
async function revokeOrders(ctx) {
  desktop(ctx);
  await ctx.api.setState(bindingState, null, "channel");
  return { message: "已撤销本实例的下单授权，未确认的方案已失效。高德免密解约请到高德地图 App 办理。" };
}
async function bindOrders(ctx) {
  desktop(ctx);
  const config = await ctx.api.getConfig();
  const targets = Object.entries({ mcd: config.mcdOrders, taxi: config.taxiSigned }).filter(([, enabled]) => enabled === true);
  if (config.enableOrders !== true || !targets.length) fail("LIFE_DISABLED", "请先启用需要的下单服务并保存。");
  const snapshot = await ctx.api.getStateVersion(bindingState, "channel");
  const grant = { generation: crypto.randomUUID() };
  const labels = await Promise.all(targets.map(async ([service]) => {
    const key = await credential(ctx, service);
    const endpoint = await connect(ctx, service, key);
    if (!(await endpoint.available()).create) fail("LIFE_ACCESS", services[service].label + "缺少下单所需的工具。");
    grant[service] = tag(ctx, service, key, grant.generation);
    return services[service].label;
  }));
  const current = await ctx.api.getConfig();
  if (current.enableOrders !== true || current.taxiSigned !== config.taxiSigned || current.mcdOrders !== config.mcdOrders ||
      !(await ctx.api.compareAndSetState(bindingState, snapshot.version, grant, "channel")).applied)
    fail("LIFE_CHANGED", "授权设置已变化，请重新绑定。");
  return { message: "已绑定" + labels.join("、") + "的下单凭据，每笔仍需主人确认。" };
}

// 服务端工具列表只能证明可见能力，不能代表本人在官方应用内签约。
async function checkAccess(ctx) {
  desktop(ctx);
  const names = { amapKey: "高德地图与公交", hainaKey: "海纳", flyaiKey: "飞猪", haodankuKey: "好单库", fuelKey: "聚合油价" };
  const configured = [];
  for (const [name, label] of Object.entries(names)) if (await ctx.api.getSecret(name)) configured.push(label);
  const daily = [];
  for (const [label, first, second] of [["快递100", "kuaidiKey", "kuaidiCustomer"], ["和风天气", "qweatherKey", "qweatherHost"]]) {
    const a = await ctx.api.getSecret(first), b = await ctx.api.getSecret(second);
    if (!a && !b) continue;
    if (!a || !b) { daily.push(label + "缺少" + (!a ? " Key" : label === "快递100" ? " Customer" : " API Host")); continue; }
    if (second === "qweatherHost") {
      try { require("./weather.cjs").hostOf(b); } catch { daily.push("和风天气 API Host 格式无效"); continue; }
    }
    configured.push(label);
  }
  const checks = await Promise.all(["taxi", "mcd"].map(async service => {
    const label = services[service].label;
    try {
      if (!await ctx.api.getSecret(accounts.get(service)[0])) return label + "未配置";
      const key = await credential(ctx, service);
      const connection = await connect(ctx, service, key);
      const status = await connection.available();
      const bound = await binding(ctx, service, key).catch(() => null);
      const enabled = ctx.config.enableOrders === true && (service === "mcd" ? ctx.config.mcdOrders : ctx.config.taxiSigned) === true;
      return label + (status.query ? "查询工具可见" : "未发现查询工具") +
        (!enabled ? "，下单关闭" : !status.create ? "，缺少下单工具" : bound ? "，下单凭据已绑定" : "，下单凭据未绑定");
    } catch (e) {
      ctx.signal.throwIfAborted();
      return label + ([401, 403].includes(e.status) ? "授权被拒，请更新凭据" : "连接未通过" + (e.status ? "（HTTP " + e.status + "）" : ""));
    }
  }));
  return { message: [configured.length ? "已填凭据：" + configured.join("、") : "未填基础查询凭据", ...daily, ...checks,
    "打车录音录像授权与免密签约须在高德 App 核对"].join("。") + "。" };
}

module.exports = { credential, connect, binding, checkAccess, bindOrders, revokeOrders };
