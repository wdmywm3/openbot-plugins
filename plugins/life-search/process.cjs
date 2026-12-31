"use strict";

const { createInterface } = require("node:readline");
const { authorize } = require("./access.cjs");
const { watch, pollParcels, checkParcel } = require("./parcel-watch.cjs");
const handlers = { ...require("./search.cjs"), ...require("./orders.cjs"), watch };
const { checkAccess, bindOrders, revokeOrders } = require("./connections.cjs");
const settings = new Map(Object.entries({ checkAccess, bindOrders, revokeOrders }));
const send = message => process.stdout.write(JSON.stringify(message) + "\n");
const runs = new Map();
let serial = 0;

createInterface({ input: process.stdin }).on("line", async line => {
  const message = JSON.parse(line);
  const { runId } = message;
  const run = runs.get(runId);
  if (message.type === "cancel") {
    run?.controller.abort();
    return;
  }
  if (message.type === "api-result") {
    const call = run?.pending.get(message.id);
    if (!call) return;
    run.pending.delete(message.id);
    if (message.ok) call.resolve(message.result);
    else call.reject(Object.assign(new Error(message.error.message), message.error));
    return;
  }
  if (message.type !== "run") return;
  const controller = new AbortController(), pending = new Map();
  const { signal } = controller;
  runs.set(runId, { controller, pending });
  signal.addEventListener("abort", () => {
    for (const call of pending.values()) call.reject(signal.reason);
    pending.clear();
  }, { once: true });
  const api = Object.fromEntries(message.apiMethods.map(method => [method, (...args) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const id = ++serial;
    pending.set(id, { resolve, reject });
    send({ type: "api", runId, id, method, args });
  })]));
  try {
    const ctx = { ...message.context, api, signal, dataRoot: message.dataRoot };
    if (message.exportName === "pollParcels" || message.exportName === "checkParcel") {
      const runJob = message.exportName === "pollParcels" ? pollParcels : checkParcel;
      send({ type: "result", runId, result: await runJob(ctx) });
      return;
    }
    if (settings.has(message.exportName)) {
      send({ type: "result", runId, result: await settings.get(message.exportName)(ctx) });
      return;
    }
    const account = await authorize(ctx, message.exportName);
    const result = ["prepare", "confirm", "watch"].includes(message.exportName)
      ? await handlers[message.exportName](ctx, account) : await handlers[message.exportName](ctx);
    if (await authorize(ctx, message.exportName) !== account)
      throw Object.assign(Error("实例绑定已变更，未返回本次查询结果。"), { code: "LIFE_BINDING_CHANGED" });
    send({ type: "result", runId, result });
  } catch (error) {
    const { message, code, status, retryAfter, retryable, runtimeIncidentId } = error;
    send({ type: "error", runId, error: { message, code, status, retryAfter, retryable, runtimeIncidentId } });
  } finally {
    runs.delete(runId);
  }
}).on("close", () => {
  for (const { controller } of runs.values()) controller.abort();
});
