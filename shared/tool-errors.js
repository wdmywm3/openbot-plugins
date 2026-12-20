// Only bundled workers may supply a human-readable explanation. External
// services have no control over the message or the plugin's error code.
function serviceFailure(response, code, title, workerText = "") {
  const error = response?.structuredContent?.error;
  const details = {}, reasons = [];
  const status = error?.status, upstream = error?.code, param = error?.param;
  const http = Number.isInteger(status) && status >= 400 && status <= 599;
  const sensitive = value => /\bgh[pousr]_[a-z0-9_]{12,}/i.test(value);
  if (http) reasons.push("HTTP " + status);
  if (Number.isSafeInteger(upstream) || typeof upstream === "string" && /^[a-z][a-z0-9_]{0,99}$/i.test(upstream) && !sensitive(upstream)) {
    details.upstreamCode = upstream;
    reasons.push("错误码 " + upstream);
  }
  if (typeof param === "string" && param.length <= 160 && /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*|\[\d{0,6}\])*$/i.test(param) && !sensitive(param)) {
    details.upstreamParam = param;
    reasons.push("参数 " + param);
  }
  const explanation = typeof workerText === "string" && workerText.trim().slice(0, 600);
  const message = explanation || title + (reasons.length ? "（" + reasons.join("，") + "）。" : "。");
  return Object.assign(new Error(message), { code, ...(http ? { status } : {}), ...(reasons.length ? { details } : {}) });
}
