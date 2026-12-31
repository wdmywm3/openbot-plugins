"use strict";

// Offline MCP test double. Only these two product records per store are from the
// Shenzhen samples of 2026-12-31. No plugin build includes these fixtures.
const { createInterface } = require("node:readline");
const stores = {
  "440304": [20269, "沃尔玛购物广场深圳福星店", 248, 104],
  "440305": [20272, "沃尔玛购物广场深圳华侨城店", 90, 195],
};

function rpc({ method, params }) {
  if (method === "initialize") return { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
    serverInfo: { name: "life-search-fixture", version: "1.0.0" } };
  if (method === "tools/list") return { tools: [{ name: "search_products", inputSchema: { type: "object" } }] };
  if (method !== "tools/call" || params.name !== "search_products") throw Error("Unexpected MCP call");
  const { keyword, area_code, page_size } = params.arguments;
  if (keyword !== "蒙牛纯牛奶" || !Object.hasOwn(stores, area_code)) throw Error("No fixture");
  const [store_id, store_name, first, second] = stores[area_code];
  const products = [
    { name: "蒙牛 纯牛奶梦幻盖250mL*10盒", barcode: "692364429725", price: 49.9, stock_num: first },
    { name: "蒙牛 特仑苏 有机纯牛奶250mL*12盒", barcode: "692364429980", price: 59.9, stock_num: second },
  ].slice(0, page_size).map(p => ({ ...p, store_id, store_name, unit: "箱" }));
  return { content: [{ type: "text", text: JSON.stringify({ keyword, store_id, products }) }] };
}

createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.id == null) return;
  const reply = { jsonrpc: "2.0", id: message.id, result: rpc(message) };
  process.stdout.write(JSON.stringify(reply) + "\n");
});
