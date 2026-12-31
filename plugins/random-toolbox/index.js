function integer(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.max(minimum, Math.min(maximum, parsed)) : fallback;
}

module.exports.handle = async function handle({ command, args, principal, message, api, config = {} }) {
  if (command.name === "coin") return { text: Math.random() < 0.5 ? "正面" : "反面" };
  if (command.name === "random") {
    const raw = String(args ?? "").normalize("NFKC").trim();
    const bounds = /^([+-]?\d+)(?:(?:\s+|\s*[-–—~至到,]\s*)([+-]?\d+))?$/.exec(raw || "100");
    if (!bounds || (bounds[2] === undefined && Number(bounds[1]) < 1)) return { text: "请填写正整数上限或两个整数，例如 /random 1-10、/random -5 5" };
    const minimum = bounds[2] === undefined ? 1 : Number(bounds[1]);
    const maximum = Number(bounds[2] ?? bounds[1]);
    const lower = Math.min(minimum, maximum);
    const upper = Math.max(minimum, maximum);
    const maxRange = integer(config.maxRange, 1000000, 1, 1000000000);
    if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) || upper - lower > maxRange) {
      return { text: `随机数范围无效，最大跨度为 ${maxRange}` };
    }
    return { text: `${lower} 到 ${upper}：${lower + Math.floor(Math.random() * (upper - lower + 1))}` };
  }
  if (command.name === "choose") {
    const options = String(args || "").split(/\s*(?:\||还是|，|,)\s*/).map((item) => item.trim()).filter(Boolean);
    const maxOptions = integer(config.maxOptions, 30, 2, 100);
    if (options.length < 2) return { text: "用法：/choose 火锅 | 烧烤 | 拉面" };
    if (options.length > maxOptions) return { text: `最多提供 ${maxOptions} 个选项` };
    return { text: `选择：${options[Math.floor(Math.random() * options.length)]}` };
  }
  if (config.allowPickMember === false) return { text: "当前机器人已关闭群成员抽取" };
  const groupId = String(principal?.groupId || /^(?:onebot|qqbot):group:([^:\s]+)/.exec(String(message?.chatId || ""))?.[1] || "");
  if (!groupId) return { text: "该命令只能在群聊中使用" };
  const capabilities = (await api.getCapabilities()) || {};
  const useGeneric = typeof api.listGroupMembers === "function" && !!capabilities.groupMemberList;
  const useQq = !useGeneric && !!capabilities.qqActions?.includes("get_group_member_list");
  if (!useGeneric && !useQq) return { text: "当前实例无法读取群成员。" };
  const candidates = new Map();
  const maxMembers = 5000, maxPages = 64;
  let cursor = "";
  for (let page = 0; page < maxPages; page++) {
    const result = useGeneric ? await api.listGroupMembers(cursor ? { cursor } : {})
      : await api.callQq("get_group_member_list", { group_id: groupId, limit: maxMembers, ...(cursor ? { cursor } : {}) });
    const members = useGeneric ? result?.members : result?.data;
    if (!Array.isArray(members)) return { text: "群成员列表格式异常，未抽取。" };
    if (result.truncated) return { text: "平台只返回了部分群成员，未抽取。" };
    for (const member of members) {
      const id = useGeneric ? member?.userId : member?.user_id;
      if (!id) return { text: "群成员信息缺少账号，未抽取。" };
      const userId = String(id), name = useGeneric ? member.name : member.card || member.nickname;
      candidates.set(userId, { userId, name: String(name || userId) });
      if (candidates.size > maxMembers) return { text: `群成员超过 ${maxMembers} 人的抽取上限，未抽取。` };
    }
    cursor = useGeneric ? result.nextCursor : result.next_cursor;
    if (!cursor) break;
  }
  if (cursor) return { text: `已读取 ${maxPages} 页，群成员列表仍不完整，未抽取。` };
  if (!candidates.size) return { text: "没有读取到群成员" };
  const selected = [...candidates.values()][Math.floor(Math.random() * candidates.size)];
  const { userId, name } = selected;
  return { segments: [
    { type: "at", data: { qq: userId } },
    { type: "text", data: { text: ` 抽中了 ${name}` } },
  ] };
};
