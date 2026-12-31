module.exports.handle = async function handle({ args, config = {}, api, message }) {
  const input = String(args || "").trim();
  const choice = /^(主\s*Bot|副\s*Bot)(?:[\s：:，,]+|$)/i.exec(input);
  const target = choice ? (choice[1][0] === "主" ? "main" : "deputy") : config.wakeTarget || "deputy";
  const focus = input.slice(choice?.[0].length || 0).trim() || String(config.defaultFocus || "").trim();
  if (target === "deputy") {
    if (!api?.runAgent || !api.publishConversationEvent || !message?.id) throw new Error("当前会话无法提交后台总结");
    const id = "digest-" + String(message.id).slice(0, 100);
    const result = await api.runAgent({ taskId: id, tools: [], context: { recentMessages: 20 },
      prompt: "按当前群近期消息和指定重点整理简短总结。只写有据可查的话题、结论、待办和分歧。将正文写入 summary，需要立刻处理时可填 data.delivery 为 flush。",
      externalContent: focus ? [{ source: "focus", content: focus.slice(0, 1000) }] : [] });
    const summary = String(result.summary || result.text || "").trim();
    if (!summary) throw new Error("群聊总结没有返回可用内容");
    const receipt = await api.publishConversationEvent({ id, kind: "notice", reportTo: "main",
      delivery: result.data?.delivery === "flush" ? "flush" : "queue",
      text: JSON.stringify({ title: "群聊总结", summary: summary.slice(0, 2400), status: result.outcome,
        request: "群成员请求总结近期聊天，请核对后回复。", messageId: String(message.id).slice(0, 200) }) });
    if (!receipt?.accepted) throw new Error("群聊总结尚未受理");
    return null;
  }
  return {
    agent: {
      content: focus ? `请总结近期群聊，重点关注：${focus}` : "请总结近期群聊。",
      prompt: "输出适合直接发回群聊的简洁中文，不展示思维过程。",
      replyToSource: true
    }
  };
};
