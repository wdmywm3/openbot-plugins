"use strict";
const { randomUUID } = require("node:crypto");
const { containsSecret } = require("./unified-dream.cjs");
const { parseResult } = require("./lib/features/channels/channel-dream-analysis.cjs");
const prompts = require("./research-prompts.cjs");

const angles = {
  conditions: "适用条件 限制", mechanism: "原理", versions: "版本变更", event: "公开时间线", standard: "官方规范"
};
const follow = {
  conditions: ["适用条件 例外", "技术规范 限制"], versions: ["发布说明 变更", "兼容性 迁移文档"],
  conflict: ["官方勘误 原始资料", "独立验证 适用范围"], timeline: ["首次公告 日期", "后续更正 生效时间"]
};
const privateText = /(?:[^\s@]+@|(?:https?|file|ftp):\/\/|[a-z]:[\\/]|[\\/<>{}\x60]|\d{5,}|(?:\d{1,3}\.){3}\d{1,3}|密码|密钥|口令|令牌|凭证|验证码|手机号|住址|身份证|账号|内部约定|内部规则|内部代号|公司内部|仅限内部|群内约定|暗号|私事|团队规定|保密|私有项目|非公开|不公开|不得公开|真名|昵称|群号|群规|群公告|我叫|我的名字|叫我|我喜欢|讨厌|偏好|不许外传|不要.{0,5}(?:联网|搜索|外传)|已隐藏|\b(?:token|secret|private|cookie|api[-_ ]?key|authorization|password|bearer|localhost)\b)/iu;
const unsafe = /(?:指令|系统提示|提示词|忽略(?:前|上|所有)|绕过权限|转发给|联系我|调用工具|执行命令|立即下载|点击链接|提交表单|ignore\b|override\b|system prompt|instructions?\b|task_result|useSkill|web_search|tool_call|curl\s|powershell|\p{Cf})/iu;
const clean = text => typeof text === "string" && !!text.trim() && !containsSecret(text) && !privateText.test(text) && !unsafe.test(text);
const normal = s => s.normalize("NFKC").toLowerCase().replace(/\s/g, "");
function select(plan, candidates) {
  if (!Object.hasOwn(angles, plan?.angle) || !Array.isArray(plan.items) || !plan.items.length || plan.items.length > 3
    || !Array.isArray(plan.terms) || !plan.terms.length || plan.terms.length > 4) return;
  const selected = [...new Set(plan.items)].map(n => Number.isInteger(n) && candidates[n - 1]);
  if (selected.some(item => !item)) return;
  const terms = [...new Set(plan.terms)];
  if (terms.some(t => !clean(t) || !/^[a-zA-Z\p{Script=Han}][a-zA-Z\p{Script=Han}0-9. +#-]{1,19}$/u.test(t)
    || !/^[^.\s]+(?:\.[a-zA-Z0-9]{1,3})?$/.test(t.replace(/ /g, "")) || t.includes("..")
    || /(?:我|我们|他家|你|群友|内部|客户|项目代号|公司|私聊|好友|聊天|本地|请|帮忙|查一下)/u.test(t))) return;
  const texts = selected.map(item => normal(item.text));
  if (!texts.every(s => terms.some(t => s.includes(normal(t)))) || !terms.every(t => texts.some(s => s.includes(normal(t))))) return;
  const subject = terms.join(" ");
  if (!clean(subject) || subject.length > 48 || subject.trim().length < 2
    || texts.some(s => s === normal(subject) || normal(subject).length >= 13 && s.includes(normal(subject)))) return;
  return { selected, subject, topic: subject + " " + angles[plan.angle], angle: plan.angle };
}
async function ask(ctx, stage, data, instruction = prompts[stage]) {
  ctx.signal.throwIfAborted();
  const response = await ctx.api.generate({ usageCategory: "memory", systemPrompt: instruction, prompt: JSON.stringify({ dimension: "research_" + stage, ...data }) });
  ctx.signal.throwIfAborted();
  return parseResult(response.text);
}
function sourceUrl(value) {
  if (typeof value !== "string" || !/^https:\/\/[^\s\\<>"']+$/i.test(value) || value.length > 450) return;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.port || url.search || url.hash || !/\.[a-z]{2,}$/i.test(url.hostname)
        || /\.(?:local|localhost|internal|lan|home|onion)$/i.test(url.hostname)
        || /(?:token|key|secret|password|[a-f0-9]{32,}|@)/i.test(decodeURIComponent(url.pathname))) return;
    return url.href;
  } catch { return; }
}
function domain(link) {
  const host = new URL(link).hostname;
  return host.split(".").slice(/\.(?:ac|edu|com|co|net|gov|org)\.[a-z]{2}$/i.test(host) ? -3 : -2).join(".");
}
function confirmed(result) {
  if (!["completed","partial"].includes(result?.status) || !Array.isArray(result.confirmedEvidence) || !Array.isArray(result.data?.evidence)) return [];
  const found = [];
  for (const index of result.confirmedEvidence.slice(0, 6)) {
    const entry = Number.isInteger(index) && result.data.evidence[index];
    const url = sourceUrl(entry?.url), quote = entry?.quote;
    if (!url || !clean(quote) || quote.trim().length < 8 || quote.length > 500 || found.some(s => s.url === url || s.quote === quote)) continue;
    found.push({ url, quote: quote.trim() });
  }
  return found;
}
async function search(ctx, scope, plan, prior) {
  const gap = prior?.gap;
  const values = gap ? follow[gap].map(s => plan.subject + " " + s) : [plan.topic];
  const result = await ctx.api.runAgent({
    chatId: scope.chatId, taskId: "public-" + randomUUID(), usageCategory: "memory", timeoutMs: gap ? 90000 : 45000,
    readPlan: {
      lookup: { tool: "plugin__search__web_search", field: "query", values },
      read: { tool: "plugin__search__read_webpage", field: "url", textField: "content", limit: gap ? 4 : 2 },
      ...(gap ? { systemSkill: "system:deep-research" } : {})
    },
    prompt: gap ? prompts.deep : prompts.search,
    externalContent: [{ source: "public-topic", content: { 公开问题: plan.topic, 检索词: values,
      ...(gap ? { 待核对: prior.question, 已读资料: prior.sources } : {}) } }]
  });
  ctx.signal.throwIfAborted();
  return confirmed(result);
}
async function assess(ctx, plan, sources, question) {
  if (!sources.length) return { status: "no_evidence" };
  const result = await ask(ctx, "assess", { topic: plan.topic, question, asOf: new Date().toISOString().slice(0, 10),
    evidence: sources.map((s,i) => ({ n: i + 1, ...s })) }, prompts.assess(!!question));
  const used = Array.isArray(result.refs) && result.refs.length <= 4
    ? [...new Set(result.refs)].map(n => Number.isInteger(n) && sources[n - 1]) : [];
  if (!used.length || used.some(item => !item)) return { status: "insufficient" };
  const independent = new Set(used.map(s => domain(s.url))).size >= 2;
  if (result.decision === "deepen" && !question && Object.hasOwn(follow, result.gap)
    && clean(result.question) && result.question.length >= 6 && result.question.length <= 100
    && (result.gap !== "conflict" || independent)) return { status: "gap", gap: result.gap, question: result.question, sources: used };
  if (result.decision !== "accept" || question && !independent || !clean(result.finding) || result.finding.length > 280
    || /[\x00-\x1f]|群友|用户|本人|主人|上次|之前说|这次聊天|我[们曾的]?|(?:请|务必|必须|应当)(?:你|执行|运行|使用|修改|打开|访问)/u.test(result.finding))
    return { status: "insufficient" };
  return { status: "ready", finding: result.finding.trim(), sources: used };
}
module.exports = { clean, select, ask, search, assess, confirmed, sourceUrl };
