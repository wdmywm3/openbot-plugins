function integer(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.max(minimum, Math.min(maximum, parsed)) : fallback;
}

function text(value) {
  return String(value ?? "").trim();
}

function list(value) {
  return Array.isArray(value) ? value.map(text).filter(Boolean) : [];
}

function decodeXml(value) {
  return text(value)
    .replace(/^<!\[CDATA\[|\]\]>$/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function xmlTag(block, names) {
  for (const name of names) {
    const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, "i").exec(block);
    if (match) return decodeXml(match[1]);
  }
  return "";
}

function xmlAttribute(block, tag, attribute) {
  const match = new RegExp(`<${tag}\\b[^>]*\\b${attribute}=["']([^"']+)["'][^>]*>`, "i").exec(block);
  return match ? decodeXml(match[1]) : "";
}

function parseFeed(xml, source) {
  const blocks = String(xml || "").match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) || [];
  return blocks.slice(0, 50).map((block, index) => {
    const title = xmlTag(block, ["title"]);
    const link = xmlTag(block, ["link"]) || xmlAttribute(block, "link", "href");
    const published = xmlTag(block, ["pubDate", "published", "updated", "dc:date"]);
    const summary = xmlTag(block, ["description", "summary", "content", "content:encoded"]);
    const id = xmlTag(block, ["guid", "id"]) || link || `${title}:${published}`;
    const image = xmlAttribute(block, "media:thumbnail", "url")
      || xmlAttribute(block, "media:content", "url")
      || xmlAttribute(block, "enclosure", "url");
    return {
      id,
      type: "post",
      title: title || "Feed 更新",
      summary,
      link: link || source,
      image,
      author: xmlTag(block, ["author", "dc:creator"]),
      publishedAt: Number.isFinite(Date.parse(published)) ? Date.parse(published) : 0,
      order: index,
    };
  }).filter((item) => item.id);
}

function bilibiliUid(source) {
  const value = text(source);
  const match = /(?:space\.bilibili\.com\/)?(\d{1,20})/.exec(value);
  if (!match) throw new Error("Bilibili 来源必须是 UP 主 UID 或空间链接");
  return match[1];
}

function bilibiliDynamicItem(item) {
  const author = item?.modules?.module_author || {};
  const dynamic = item?.modules?.module_dynamic || {};
  const major = dynamic.major || {};
  const archive = major.archive || {};
  const opus = major.opus || {};
  const draw = major.draw || {};
  const isVideo = item?.type === "DYNAMIC_TYPE_AV" || !!archive.bvid;
  const summary = text(dynamic.desc?.text || opus.summary?.text || opus.summary || archive.desc);
  const title = text(archive.title || opus.title || summary.slice(0, 80) || (isVideo ? "发布了新视频" : "发布了新动态"));
  const jump = text(archive.jump_url || opus.jump_url || item?.jump_url);
  const link = jump.startsWith("//") ? `https:${jump}` : (jump || `https://t.bilibili.com/${item?.id_str || item?.id}`);
  const image = text(archive.cover || opus.pics?.[0]?.url || draw.items?.[0]?.src);
  return {
    id: text(item?.id_str || item?.id),
    type: isVideo ? "video" : "post",
    title,
    summary,
    link,
    image,
    author: text(author.name),
    publishedAt: Number(author.pub_ts || 0) * 1000,
  };
}

function checkBilibiliResponse(payload, operation) {
  const code = payload?.code;
  if (!Number.isSafeInteger(code)) throw Object.assign(new Error(operation + "响应缺少有效状态码。"), { code: "BILIBILI_RESPONSE_INVALID" });
  if (code !== 0) throw Object.assign(new Error(operation + "失败（错误码 " + code + "）。"),
    { code: "BILIBILI_API_ERROR", details: { upstreamCode: code } });
}

async function fetchBilibili(api, subscription) {
  const uid = bilibiliUid(subscription.source);
  const wantsContent = subscription.events.some((event) => event === "post" || event === "video");
  let items = [];
  if (wantsContent) {
    const cookie = await api.getSecret("bilibiliCookie");
    if (!cookie) throw new Error("监控 Bilibili 动态或视频需要先配置登录 Cookie");
    const endpoint = `https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?host_mid=${encodeURIComponent(uid)}&features=itemOpusStyle`;
    const payload = await api.fetchJson(endpoint, { headers: { referer: `https://space.bilibili.com/${uid}/dynamic`, cookie } });
    checkBilibiliResponse(payload, "读取 B 站动态");
    items = Array.isArray(payload?.data?.items)
      ? payload.data.items.map(bilibiliDynamicItem).filter((item) => item.id)
      : [];
  }
  let live = null;
  if (subscription.events.some((event) => event === "liveStart" || event === "liveEnd")) {
    const livePayload = await api.fetchJson("https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids", {
      method: "POST",
      body: { uids: [Number(uid)] },
      headers: { referer: `https://space.bilibili.com/${uid}` },
    });
    checkBilibiliResponse(livePayload, "读取 B 站直播状态");
    const row = livePayload?.data?.[uid] || livePayload?.data?.[Number(uid)] || null;
    if (row) live = {
      status: Number(row.live_status) === 1 ? "live" : "offline",
      title: text(row.title || "直播"),
      author: text(row.uname),
      image: text(row.cover_from_user || row.keyframe || row.face),
      link: `https://live.bilibili.com/${row.room_id || row.short_id || ""}`,
    };
  }
  return { items, live };
}

async function fetchRss(api, subscription) {
  const source = text(subscription.source);
  if (!/^https?:\/\//i.test(source)) throw new Error("RSS 来源必须是 HTTP 或 HTTPS Feed 地址");
  return { items: parseFeed(await api.fetchText(source, { headers: { accept: "application/rss+xml, application/atom+xml, application/xml, text/xml" } }), source), live: null };
}

function normalizeSubscription(value, index) {
  const item = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const provider = item.provider === "rss" ? "rss" : "bilibili";
  const events = list(item.events).filter((event) => ["post", "video", "liveStart", "liveEnd"].includes(event));
  const targets = Array.isArray(item.targetChatIds) ? item.targetChatIds.filter(id => typeof id === "string") : [];
  return {
    id: text(item.id) || `monitor-${index + 1}`,
    name: text(item.name) || (provider === "rss" ? "RSS 订阅" : "Bilibili 订阅"),
    enabled: item.enabled !== false,
    provider,
    source: text(item.source),
    events: events.length ? events : (provider === "rss" ? ["post"] : ["post", "video", "liveStart"]),
    targetChatIds: list(targets).filter(id => id.length <= 256),
    reportMode: item.reportMode ?? "direct",
    include: list(item.include),
    exclude: list(item.exclude),
    semantic: item.semantic === true,
    template: text(item.template),
  };
}

function fingerprint(value) {
  let hash = 14695981039346656037n;
  for (const char of value) hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 1099511628211n);
  return hash.toString(16);
}

async function prepareFilter(ctx, subscription, cursor) {
  const caps = await ctx.api.getCapabilities?.();
  if (!ctx.api.vectorIndex || !caps?.features?.hybridRetrieval) throw Error("语义检索不可用");
  const collection = "subscription-" + fingerprint(subscription.id);
  const records = subscription.include.map((text, index) => ({ id: index + "-" + fingerprint(text), revision: 1, text }));
  const model = await ctx.api.embeddings?.({ action: "status" });
  if (model && !model.ready) throw Error("检索模型尚未就绪");
  const version = fingerprint(JSON.stringify([subscription.include, model?.id, model?.version]));
  if (cursor.filterVersion !== version) {
    await ctx.api.vectorIndex({ action: "sync", collection, scope: "channel", records, complete: true, timeoutMs: 60000 });
    cursor.filterVersion = version;
  }
  return { collection, scope: "channel", records };
}

async function filterUpdates(ctx, subscription, cursor, allItems, force) {
  const source = fingerprint(JSON.stringify([subscription.provider, subscription.source]));
  const deferred = cursor.filterSource === source ? cursor.pendingFilters || [] : [];
  const seen = new Set(list(cursor.seenIds));
  const candidates = new Map(deferred.map(entry => [entry.item.id, entry]));
  for (const item of allItems) {
    if (!candidates.has(item.id)) candidates.set(item.id, { item, attempts: 0 });
  }
  const fresh = [], pending = [];
  let prepared, errorCode = "", pendingSize = 0;
  for (const entry of candidates.values()) {
    const { item } = entry;
    if (seen.has(item.id) || !subscription.events.includes(item.type)) continue;
    const content = `${item.title} ${item.summary} ${item.author}`;
    const haystack = content.toLowerCase();
    const contains = word => haystack.includes(word.toLowerCase());
    if (subscription.exclude.some(contains)) continue;
    if (!subscription.include.length || subscription.include.some(contains)) {
      fresh.push(item);
      continue;
    }
    if (!subscription.semantic) continue;
    throwIfCanceled(ctx);
    if ((entry.attempts < 3 || force) && hasBudget(ctx, prepared ? 15000 : 75000)) {
      try {
        // A failed setup is shared by the rest of this batch as well.
        prepared ??= prepareFilter(ctx, subscription, cursor);
        const result = await ctx.api.vectorIndex({ ...await prepared, action: "rank", semanticOnly: true, query: content.slice(0, 4000),
          limit: 1, threshold: 0.72, timeoutMs: 15000 });
        if (result?.mode === "text" || result?.missing > 0 || !Array.isArray(result?.matches)) throw Error("未取得语义检索结果");
        if (result.matches.some(hit => hit.similarity >= 0.72)) fresh.push(item);
        continue;
      } catch (error) {
        throwIfCanceled(ctx);
        delete cursor.filterVersion;
        entry.errorCode = error?.code || "MONITOR_FILTER_FAILED";
        entry.attempts = Math.min(3, entry.attempts + 1);
      }
    }
    // Retain an unconfirmed item even if it rolls off the next feed page.
    errorCode ||= entry.errorCode || "";
    pendingSize += JSON.stringify(entry).length;
    if (pending.length >= 100) throw Error("待复查的订阅内容超过 100 条，请恢复检索后执行 /monitorcheck");
    if (pendingSize > 180000) throw Error(`待复查的订阅内容共 ${pendingSize} 字符，超过 180000 字符上限`);
    pending.push(entry);
  }
  // Keep recovered items until the corresponding delivery has a durable marker.
  const matched = new Set(fresh.map(item => item.id));
  cursor.pendingFilters = [...pending, ...deferred.filter(entry => matched.has(entry.item.id))];
  cursor.filterSource = source;
  const blocked = new Set(pending.map(entry => entry.item.id));
  const warning = pending.length ? `${pending.length} 条更新待语义复查` +
    (pending.some(entry => entry.attempts >= 3) ? "，请恢复检索后执行 /monitorcheck" : "") : "";
  return { fresh, blocked, warning, errorCode };
}

function renderEvent(subscription, item, eventType) {
  const labels = { post: "发布了新动态", video: "发布了新视频", liveStart: "开播了", liveEnd: "下播了" };
  const defaultText = [
    `${item.author || subscription.name} ${labels[eventType]}`,
    item.title,
    item.summary && item.summary !== item.title ? item.summary.slice(0, 300) : "",
    item.link,
  ].filter(Boolean).join("\n");
  if (!subscription.template) return defaultText;
  return subscription.template
    .replaceAll("{author}", item.author || subscription.name)
    .replaceAll("{event}", labels[eventType])
    .replaceAll("{title}", item.title || "")
    .replaceAll("{summary}", item.summary || "")
    .replaceAll("{link}", item.link || "");
}

function throwIfCanceled(ctx) {
  if (ctx.signal?.aborted) throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("内容监控已取消");
}

function hasBudget(ctx, reserveMs) {
  throwIfCanceled(ctx);
  return !Number.isFinite(ctx.deadlineAt) || Date.now() + reserveMs + 5000 < ctx.deadlineAt;
}

function deliveryKey(item, eventType) {
  return `${eventType}:${text(item.id || item.status || item.link).slice(0, 256)}`;
}

function pendingDeliveries(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).slice(-100).filter(([, entry]) => entry && typeof entry === "object" && !Array.isArray(entry) && entry.item));
}

async function pushEvent(ctx, subscription, delivery, commit) {
  const blocks = [{ type: "text", text: renderEvent(subscription, delivery.item, delivery.eventType) }];
  if (delivery.item.image) blocks.push({ type: "image", url: delivery.item.image });
  const mode = delivery.reportMode || "direct";
  if (mode === "silent") return true;
  const delivered = new Set(list(delivery.deliveredChatIds));
  const retryTargets = delivery.retryChatIds && new Set(list(delivery.retryChatIds));
  let routingError;
  for (const chatId of [...new Set(subscription.targetChatIds)]) {
    if (delivered.has(chatId) || retryTargets && !retryTargets.has(chatId)) continue;
    if (!hasBudget(ctx, 30000)) return false;
    if (list(delivery.uncertainChatIds).includes(chatId)) {
      const previous = delivery.deliveryError;
      if (previous?.chatId === chatId) throw Object.assign(new Error(previous.message), { code: previous.code });
      throw new Error(`推送到 ${chatId} 的结果尚未确认，已暂停这条更新以避免重复发送`);
    }
    if (mode !== "direct") {
      if (!["main", "deputy", "auto", "flush", "inject", "piggyback"].includes(mode)) throw new Error("订阅的通知方式无效");
      if (!ctx.api.publishConversationEvent) throw new Error("当前宿主不支持将更新交给 Bot");
      if (delivery.expiresAt <= Date.now()) continue;
      try {
        const receipt = await ctx.api.publishConversationEvent({ chatId, kind: "notice", id: delivery.noticeId,
          expiresAt: delivery.expiresAt, text: delivery.noticeText,
          ...(["flush", "inject", "piggyback"].includes(mode) ? { reportTo: "main", delivery: mode } : { reportTo: mode }) });
        if (!receipt?.accepted || !receipt.id) throw new Error("订阅更新尚未受理");
      } catch (error) {
        throwIfCanceled(ctx);
        // An unavailable target must not prevent another group's review.
        routingError ||= Object.assign(new Error(`${chatId}：${String(error?.message || error).slice(0, 500)}`), { code: error?.code });
        continue;
      }
      delivered.add(chatId);
      delivery.deliveredChatIds = [...delivered];
      await commit();
      continue;
    }
    // Save an in-flight marker before the side effect. A worker interruption
    // must not silently resend a message whose delivery is unknown.
    delivery.uncertainChatIds = [...list(delivery.uncertainChatIds), chatId];
    await commit();
    let notSent = false;
    try {
      const result = await ctx.api.push(chatId, blocks);
      if (result?.skipped || result?.networkStatus === "canceled") {
        notSent = true;
        const reason = result.reason === "disabled_for_chat" ? "插件在目标聊天中不可用" : result.reason;
        const detail = result.note || reason || (result.skipped ? "宿主跳过了本次推送" : "已取消发送");
        throw Object.assign(new Error(`推送到 ${chatId} 尚未发送：${detail}`), { code: result.code });
      }
      if (!["sent", "ok"].includes(result?.networkStatus)) {
        const status = result?.networkStatus;
        const detail = status === "partial" ? "仅部分送达" : status ? `上游状态为 ${status}` : "未收到送达状态";
        throw Object.assign(new Error(`推送到 ${chatId}：${detail}${result?.note ? `（${result.note}）` : ""}`), { code: result?.code });
      }
    } catch (error) {
      if (notSent || ["PLUGIN_PUSH_UNBOUND_CHAT", "PLUGIN_PUSH_INVALID_TARGET"].includes(error?.code)) {
        delivery.uncertainChatIds = delivery.uncertainChatIds.filter(id => id !== chatId);
      } else {
        delivery.deliveryError = { chatId, message: String(error?.message || error).slice(0, 1000), code: error?.code || "" };
      }
      await commit();
      throw error;
    }
    delivery.uncertainChatIds = list(delivery.uncertainChatIds).filter(id => id !== chatId);
    delivered.add(chatId);
    delivery.deliveredChatIds = [...delivered];
    await commit();
  }
  if (routingError && !delivered.size) throw routingError;
  if (routingError) return { error: routingError };
  return true;
}

function cursorParts(value) {
  const json = JSON.stringify(value), chunks = [];
  let start = 0, bytes = 0;
  for (let index = 0; index < json.length; index++) {
    const code = json.charCodeAt(index), pair = code >= 0xd800 && code <= 0xdbff;
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : pair ? 4 : 3;
    // A chunk is itself JSON-encoded by the SDK. Leave room for escaping and
    // keep a legacy 1 MiB cursor plus its old chunks within one 50-op batch.
    if (bytes + size > 48 * 1024) { chunks.push(json.slice(start, index)); start = index; bytes = 0; }
    bytes += size;
    if (pair) index++;
  }
  chunks.push(json.slice(start));
  if (chunks.length > 24) throw new Error("单条订阅进度过大，已保留原记录，请先处理待确认推送");
  return chunks;
}

async function cursorStorage(api, subscriptionIds) {
  const asMap = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
  if (typeof api.database !== "function") {
    const cursors = asMap(await api.getState("cursors", "channel"));
    return { cursors,
      save: async (id, value) => { cursors[id] = value; await api.setState("cursors", cursors, "channel"); },
      finish: () => api.setState("cursors", cursors, "channel"),
    };
  }
  const cursors = {}, revisions = new Map(), storedParts = new Map();
  const database = input => api.database({ name: "subscriptions", scope: "channel", ...input });
  let oldCursors;
  for (const id of new Set(subscriptionIds)) {
    const { record } = await database({ action: "get", collection: "cursors", key: id });
    if (!record && !oldCursors) oldCursors = api.getState("cursors", "channel");
    // Do not mutate or delete the old map. It remains a recovery copy, including
    // disabled subscriptions that have not been used on the new host yet.
    const parts = [];
    if (record?.value?.storageFormat === "cursor-parts-v1") {
      if (!Array.isArray(record.value.parts) || !record.value.parts.length || record.value.parts.length > 24) throw new Error("订阅进度分块索引无效");
      for (const key of record.value.parts) {
        const part = (await database({ action: "get", collection: "cursor_parts", key })).record;
        if (!part || typeof part.value?.text !== "string") throw new Error("订阅进度分块缺失，已暂停检查以保留发送记录");
        parts.push(part);
      }
      cursors[id] = asMap(JSON.parse(parts.map(part => part.value.text).join("")));
    } else cursors[id] = record ? asMap(record.value) : JSON.parse(JSON.stringify(asMap(asMap(await oldCursors)[id])));
    storedParts.set(id, parts);
    revisions.set(id, record?.revision || 0);
  }
  return { cursors,
    save: async (id, value) => {
      const chunks = cursorParts(value), generation = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      const additions = chunks.length === 1 ? [] : chunks.map((text, index) => ({ action: "put", collection: "cursor_parts",
        key: `${generation}:${index}`, expectedRevision: 0, value: { text } }));
      const saved = await database({ action: "batch", operations: [
        ...additions,
        { action: "put", collection: "cursors", key: id, expectedRevision: revisions.get(id) || 0,
          value: additions.length ? { storageFormat: "cursor-parts-v1", parts: additions.map(part => part.key) } : value },
        ...(storedParts.get(id) || []).map(part => ({ action: "delete", collection: "cursor_parts", key: part.key, expectedRevision: part.revision })),
      ] });
      revisions.set(id, saved.results[additions.length].record.revision);
      storedParts.set(id, saved.results.slice(0, additions.length).map(result => result.record));
      cursors[id] = value;
    },
    finish: async () => {},
  };
}

async function poll(ctx, options = {}) {
  const config = ctx.config || {};
  const subscriptions = (Array.isArray(config.subscriptions) ? config.subscriptions : [])
    .slice(0, 100)
    .map(normalizeSubscription)
    .filter((item) => item.enabled && item.source && item.targetChatIds.length);
  const storage = await cursorStorage(ctx.api, subscriptions.map(item => item.id));
  const cursors = storage.cursors;
  subscriptions.sort((a, b) => {
    const aCursor = cursors[a.id] || {};
    const bCursor = cursors[b.id] || {};
    const pendingOrder = Number(!Object.keys(pendingDeliveries(aCursor.pendingDeliveries)).length)
      - Number(!Object.keys(pendingDeliveries(bCursor.pendingDeliveries)).length);
    return pendingOrder || Number(aCursor.lastCheckedAt || 0) - Number(bCursor.lastCheckedAt || 0);
  });
  const summaries = [];
  let checked = 0;
  let fetchedCount = 0;
  let pushed = 0, processed = 0;
  let budgetReached = false;
  const requestIntervalMs = integer(config.requestIntervalMs, 800, 0, 30000);

  for (const subscription of subscriptions) {
    throwIfCanceled(ctx);
    const previous = cursors[subscription.id] && typeof cursors[subscription.id] === "object" ? cursors[subscription.id] : {};
    if (!options.force && Number(previous.nextRetryAt || 0) > Date.now()) continue;
    let cursor = { ...previous, pendingDeliveries: pendingDeliveries(previous.pendingDeliveries) };
    const commit = async () => {
      cursors[subscription.id] = cursor;
      await storage.save(subscription.id, cursor);
    };
    let partialError;
    const attempt = async (key, delivery) => {
      const result = await pushEvent(ctx, subscription, delivery, commit);
      if (!result) return false;
      delete cursor.pendingDeliveries[key];
      if (result.error) {
        partialError ||= result.error;
        // Keep the original event ID for retries. Advance the feed once so a
        // delayed group cannot block new posts or roll back a live transition.
        cursor.pendingDeliveries["retry:" + delivery.noticeId] = { ...delivery,
          retryChatIds: delivery.retryChatIds || subscription.targetChatIds.filter(id => !delivery.deliveredChatIds.includes(id)) };
      }
      if (!delivery.retryChatIds) {
        if (["post", "video"].includes(delivery.eventType) && delivery.item.id) {
          cursor.seenIds = [...new Set([delivery.item.id, ...list(cursor.seenIds)])].slice(0, 100);
        } else if (["liveStart", "liveEnd"].includes(delivery.eventType)) {
          cursor.liveStatus = delivery.item.status;
        }
        processed++;
        if (!delivery.reportMode || delivery.reportMode === "direct") pushed++;
      }
      cursor.lastCheckedAt = Date.now();
      await commit();
      return true;
    };
    checked += 1;
    try {
      for (const [key, delivery] of Object.entries(cursor.pendingDeliveries)) {
        if (!await attempt(key, delivery)) {
          budgetReached = true;
          break;
        }
      }
      if (budgetReached) {
        summaries.push(`${subscription.name}：等待下轮继续推送`);
        break;
      }

      if (!hasBudget(ctx, requestIntervalMs + 30000)) {
        checked -= 1;
        budgetReached = true;
        break;
      }
      if (fetchedCount > 0 && requestIntervalMs) await ctx.api.sleep(requestIntervalMs);
      fetchedCount += 1;
      const fetched = subscription.provider === "rss"
        ? await fetchRss(ctx.api, subscription)
        : await fetchBilibili(ctx.api, subscription);
      const allItems = fetched.items;
      const itemIds = [...new Set(allItems.map(item => item.id).filter(Boolean))].slice(0, 100);
      const checkedAt = Date.now();
      if (!cursor.initializedAt) {
        cursor = {
          initializedAt: checkedAt,
          seenIds: itemIds,
          lastPublishedAt: Math.max(0, ...allItems.map((item) => Number(item.publishedAt || 0))),
          liveStatus: fetched.live?.status || "unknown",
          lastCheckedAt: checkedAt,
          consecutiveFailures: 0,
          nextRetryAt: 0,
          pendingDeliveries: {},
        };
        await commit();
        summaries.push(`${subscription.name}：已建立基线`);
        continue;
      }

      const deliver = async (item, eventType) => {
        const key = deliveryKey(item, eventType);
        if (Object.keys(cursor.pendingDeliveries).length >= 100) throw new Error("已有 100 条更新等待投递，请检查接收会话");
        const delivery = cursor.pendingDeliveries[key] || { item, eventType, deliveredChatIds: [],
          reportMode: subscription.reportMode };
        if (!delivery.noticeId && delivery.reportMode && delivery.reportMode !== "direct") {
          delivery.noticeId = "monitor-" + checkedAt + "-" + Math.random().toString(36).slice(2);
          delivery.expiresAt = checkedAt + 86400000;
          delivery.noticeText = JSON.stringify({ title: subscription.name.slice(0, 100),
            summary: renderEvent(subscription, item, eventType).slice(0, 2000), link: String(item.link || "").slice(0, 500) });
        }
        if (delivery.reportMode === "silent") cursor.lastRecorded = { eventType, at: checkedAt, text: delivery.noticeText };
        cursor.pendingDeliveries[key] = delivery;
        if (item.id) cursor.pendingFilters = cursor.pendingFilters.filter(entry => entry.item.id !== item.id);
        await commit();
        return attempt(key, delivery);
      };
      const { fresh, blocked, warning, errorCode } = await filterUpdates(ctx, subscription, cursor, allItems, options.force);
      fresh.sort((a, b) => Number(a.publishedAt || 0) - Number(b.publishedAt || 0) || Number(b.order || 0) - Number(a.order || 0));
      for (const item of fresh) {
        if (!await deliver(item, item.type)) {
          budgetReached = true;
          break;
        }
      }
      if (!budgetReached && fetched.live && cursor.liveStatus !== "unknown" && fetched.live.status !== cursor.liveStatus) {
        const eventType = fetched.live.status === "live" ? "liveStart" : "liveEnd";
        if (subscription.events.includes(eventType) && !await deliver({ ...fetched.live, summary: "" }, eventType)) budgetReached = true;
      }
      if (budgetReached) {
        summaries.push(`${subscription.name}：等待下轮继续推送`);
        break;
      }
      const issue = [partialError?.message, warning].filter(Boolean).join("，");
      cursor = {
        ...cursor,
        seenIds: [...new Set([...itemIds.filter(id => !blocked.has(id)), ...list(cursor.seenIds)])].slice(0, 100),
        lastPublishedAt: Math.max(Number(cursor.lastPublishedAt || 0), ...allItems.map((item) => Number(item.publishedAt || 0))),
        liveStatus: fetched.live?.status || cursor.liveStatus || "unknown",
        lastCheckedAt: checkedAt,
        lastSuccessAt: checkedAt,
        lastError: issue,
        lastErrorCode: partialError?.code || errorCode,
        consecutiveFailures: 0,
        nextRetryAt: 0,
      };
      await commit();
      const summary = [fresh.length ? `发现 ${fresh.length} 条更新` : "", issue].filter(Boolean).join("，");
      summaries.push(`${subscription.name}：${summary || "无更新"}`);
    } catch (error) {
      throwIfCanceled(ctx);
      const current = cursors[subscription.id] && typeof cursors[subscription.id] === "object" ? cursors[subscription.id] : cursor;
      const failures = Number(current.consecutiveFailures || 0) + 1;
      const failedAt = Date.now();
      const base = integer(config.pollIntervalSeconds, 120, 30, 86400) * 1000;
      cursor = {
        ...current,
        lastCheckedAt: failedAt,
        lastError: error && error.message ? error.message : String(error),
        lastErrorCode: error?.code || "",
        consecutiveFailures: failures,
        nextRetryAt: failedAt + Math.min(6 * 3600000, base * (2 ** Math.min(failures, 8))),
      };
      await commit();
      summaries.push(`${subscription.name}：${cursor.lastError}`);
    }
  }

  await storage.finish();
  return { checked, pushed, processed, subscriptions: subscriptions.length, summaries, budgetReached };
}

async function handle(ctx) {
  if (ctx.command?.name === "monitorresolve") {
    const [subscriptionId, encodedKey, chatId, action] = String(ctx.args || "").trim().split(/\s+/);
    if (!subscriptionId || !encodedKey || !chatId || !["delivered", "retry"].includes(action)) return { text: "确认聊天记录后使用：/monitorresolve 订阅ID 事件ID 会话ID delivered（已送达）或 retry（未送达，允许重试）" };
    let key; try { key = decodeURIComponent(encodedKey); } catch { return { text: "事件ID无效，请从监控状态中复制" }; }
    const storage = await cursorStorage(ctx.api, [subscriptionId]);
    const cursors = storage.cursors;
    const cursor = cursors[subscriptionId], delivery = cursor?.pendingDeliveries?.[key];
    if (!delivery || !list(delivery.uncertainChatIds).includes(chatId)) return { text: "没有找到这条待确认推送，请查看 /monitorstatus" };
    delivery.uncertainChatIds = list(delivery.uncertainChatIds).filter(id => id !== chatId);
    if (delivery.deliveryError?.chatId === chatId) delete delivery.deliveryError;
    if (action === "delivered") delivery.deliveredChatIds = [...new Set([...list(delivery.deliveredChatIds), chatId])];
    cursor.nextRetryAt = 0; cursor.lastError = ""; cursor.lastErrorCode = "";
    await storage.save(subscriptionId, cursor);
    return { text: action === "delivered" ? "已标记送达，下一轮继续检查" : "已允许这条推送在下一轮重试" };
  }
  if (ctx.command?.name === "monitorcheck") {
    const result = await poll(ctx, { force: true });
    const count = result.processed === result.pushed ? `推送 ${result.pushed} 条` : `处理 ${result.processed} 条更新`;
    return { text: `已检查 ${result.checked}/${result.subscriptions} 个订阅，${count}\n${result.summaries.join("\n")}`.trim() };
  }
  const config = ctx.config || {};
  const subscriptions = (Array.isArray(config.subscriptions) ? config.subscriptions : []).map(normalizeSubscription);
  const cursors = (await cursorStorage(ctx.api, subscriptions.map(item => item.id))).cursors;
  if (!subscriptions.length) return { text: "还没有内容监控订阅，请在桌面端机器人插件配置中添加" };
  return { text: subscriptions.map((subscription) => {
    const cursor = cursors[subscription.id] || {};
    const status = cursor.lastError || (cursor.initializedAt ? "运行中" : "等待首次检查");
    const unresolved = Object.entries(pendingDeliveries(cursor.pendingDeliveries)).flatMap(([key, item]) => list(item.uncertainChatIds)
      .map(chatId => `${subscription.id} ${encodeURIComponent(key)} ${chatId}`)).slice(0, 5);
    return `${subscription.enabled ? "启用" : "停用"} · ${subscription.name} · ${status}${unresolved.length ? `\n待确认：\n${unresolved.join("\n")}\n核对聊天记录后用 /monitorresolve 加上述一行及 delivered 或 retry` : ""}`;
  }).join("\n") };
}

module.exports = { handle, poll };
