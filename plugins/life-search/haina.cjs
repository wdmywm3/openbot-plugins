"use strict";

const { randomUUID } = require("node:crypto");
const { isIP } = require("node:net");
const { fail, field, limit, secret, text, link, invalid, collect, request } = require("./common.cjs");

const source = "什么值得买海纳";
const base = "https://gw-openapi.zhidemai.com";
const list = value => Array.isArray(value) ? value : [];
const titleOf = row => text(row.entity_name) || text(row.title);
const words = (value, n) => list(value).map(v => text(v, 80)).filter(Boolean).slice(0, n);

function imageAddress(value) {
  const address = link(field(value, "公开图片网址", 4096));
  if (!address) fail("LIFE_INPUT", "图搜需要公开的 HTTP 或 HTTPS 图片网址。");
  const url = new URL(address);
  const host = url.hostname.replace(/\.$/, "");
  if (isIP(host) || !host.includes(".") || /\.(?:local|localhost|internal|lan|home\.arpa)$/i.test(host))
    fail("LIFE_INPUT", "请提供带有公开域名的图片网址。");
  url.hash = "";
  return url.href;
}

// 海纳的部分 SKU 链接省略了协议。
function productLink(value) {
  if (typeof value !== "string") return;
  const raw = value.trim();
  if (/^\/\//.test(raw)) return link("https:" + raw);
  if (/^(?:[\w-]+\.)+[a-z]{2,}\//i.test(raw)) return link("https://" + raw);
  return link(raw);
}

function offer(row) {
  const title = text(row.title);
  if (!title) return;
  return { title, platform: text(row.mall_name), shop: text(row.shop_name), brand: text(row.brand_name),
    price: text(row.price), pagePrice: text(row.page_price), url: productLink(row.url),
    commentCount: text(row.comment_cnt), positiveShare: text(row.good_comments_share) };
}

function dealText(value) {
  if (typeof value === "string" && /^[\[{]/.test(value.trim())) {
    try { value = JSON.parse(value); } catch { /* 普通优惠文案也可能以括号开头。 */ }
  }
  const parts = (Array.isArray(value) ? value : [value]).slice(0, 8).map(item =>
    text(item?.content ?? item?.description ?? item?.desc ?? item?.text ?? item?.title ?? item?.name ?? item, 180));
  return text(parts.filter(Boolean).join(" → "), 600);
}

function deal(row) {
  const item = offer(row);
  if (!item) return;
  return { ...item, price: item.price ?? text(row.digital_price), purchaseUrl: productLink(row.direct_link),
    coupon: dealText(row.coupon), activity: dealText(row.activity), steps: dealText(row.product_buy_step) ?? text(row.content, 400),
    published: text(row.pubdate) };
}

function similar(row) {
  const title = text(row.pro_name);
  if (!title) return;
  return { title, score: text(row.score), brand: text(row.brand_name),
    category: text(row.last_cate_name ?? row.cate_name_4 ?? row.cate_name_3 ?? row.cate_name_2 ?? row.cate_name_1),
    url: productLink(row.pro_url), image: productLink(row.img_url) };
}

function ranking(row) {
  const title = text(row.title);
  if (!title) return;
  return { title, platform: text(row.platform), brand: text(row.brand), price: text(row.price),
    url: productLink(row.url), boards: words(row.boards, 4), bestRank: text(row.best_rank), hotness: text(row.hotness) };
}

function overview(row) {
  const name = titleOf(row);
  if (!name) return;
  const images = Object.values(row.picture ?? {}).filter(Array.isArray).flat().map(productLink).filter(Boolean);
  return { name, brand: text(row.brand), description: text(row.entity_description, 320),
    features: words(row.features, 5), series: text(row.car_series), image: images[0] };
}

function specs(row) {
  const name = titleOf(row);
  if (!name || !Array.isArray(row.entity_parameter)) return;
  const parameters = row.entity_parameter.filter(p => text(p?.key) && text(p.value)).slice(0, 30)
    .map(p => ({ key: text(p.key), value: text(p.value), confidence: text(p.confidence) }));
  return { name, parameters };
}

function reviews(row) {
  const name = titleOf(row);
  if (!name || !Array.isArray(row.entity_comments)) return;
  // 海纳会把优点排在前面。分别截取，避免缺点被挤掉。
  const groups = new Map();
  for (const comment of row.entity_comments) {
    const kind = text(comment?.attribute_name), opinion = text(comment?.attribute_value);
    if (!kind || !opinion) continue;
    if (!groups.has(kind)) {
      if (groups.size === 4) continue;
      groups.set(kind, []);
    }
    const group = groups.get(kind);
    if (group.length >= 3) continue;
    const article = list(comment.list_link).find(a => productLink(a?.link));
    const quote = comment.attribute_description;
    group.push({ kind, opinion, dimension: text(comment.dimension), sourceCount: text(comment.count),
      quote: text(Array.isArray(quote) ? quote[0] : quote), sourceUrl: productLink(article?.link) });
  }
  return { name, opinions: [...groups.values()].flat() };
}

function quote(row) {
  const item = offer(row);
  if (!item) return;
  return { ...item, price: text(row.final_price) ?? item.price, shopType: text(row.shop_type), specification: text(row.sku_prop) };
}
function priceNumber(item) {
  const value = item.price?.replace(/^[¥￥]\s*/, "");
  return /^\d+(\.\d+)?$/.test(value) ? Number(value) : Infinity;
}

function variants(rows, count) {
  if (!Array.isArray(rows)) invalid("海纳商品 SKU 信息");
  const groups = [], ungrouped = [];
  for (const row of rows) {
    const model = text(row?.entity_name) ?? text(row?.sku_result?.spu_name);
    const skus = list(row?.sku_result?.sku_list);
    if (!skus.length) {
      // 未归一的商品不能当作同规格报价。
      const item = row && quote(row);
      if (item) ungrouped.push(item);
      else if (!model || (row.sku_result?.sku_list != null && !Array.isArray(row.sku_result.sku_list))) invalid("海纳商品 SKU 信息");
      continue;
    }
    for (const sku of skus) {
      if (!model || !Array.isArray(sku?.sku_products)) invalid("海纳商品 SKU 信息");
      const axes = Object.fromEntries(Object.entries(sku.sku_axes ?? {}).filter(([, v]) => text(v)).slice(0, 10)
        .map(([k, v]) => [text(k, 60), text(v, 80)]));
      const offers = sku.sku_products.filter(Boolean).map(quote).filter(Boolean);
      if (!Object.keys(axes).length) {
        ungrouped.push(...offers);
        continue;
      }
      offers.sort((a, b) => priceNumber(a) - priceNumber(b));
      const unique = collect("海纳商品 SKU 信息", offers, 5, item => item);
      groups.push({ model, axes, offers: unique });
      if (groups.length === count) break;
    }
    if (groups.length === count) break;
  }
  return { variants: groups, ...(ungrouped.length ? { ungroupedOffers: ungrouped.slice(0, count) } : {}),
    priceNote: "规格报价按周期更新，以平台详情页为准。" };
}

const capabilities = {
  items: ["商品检索 Pro", "/product/v1", offer],
  deals: ["好价检索 Pro", "/hj-search/discount/v2", deal],
  rankings: ["热榜检索", "/hn_ranking/v1/search", ranking],
  overview: ["商品基础信息", "/kg_basic/api/v1/search", overview],
  variants: ["商品 SKU 信息", "/kg_sku/api/v1/search"],
  specs: ["商品参数信息", "/kg_parameter/api/v1/search", specs],
  reviews: ["商品评论信息", "/kg_comment/api/v1/search", reviews],
  image: ["图搜商品", "/img-search-service/v1/img_search_by_pic", similar],
};

function payload(kind, query, count) {
  if (kind === "image") return { img_url: query };
  if (kind === "items" || kind === "deals") return { product_query: query, request_from: "haina", question_id: randomUUID() };
  if (kind === "rankings") return { query, limit: count };
  return { query };
}

async function lookup(ctx, key, kind, query, count) {
  const [name, path, convert] = capabilities[kind], label = "海纳" + name;
  const body = await request(ctx, label, base + path, {
    method: "POST", timeoutMs: 30000, headers: { "content-type": "application/json", "x-api-key": key },
    body: payload(kind, query, count),
  }, name);
  if (body.success === false || (body.error_code != null && !["0", "200"].includes(String(body.error_code)))) {
    const code = /^\d{1,10}$/.test(body.error_code) ? String(body.error_code) : "";
    fail("LIFE_HAINA", label + "失败" + (code ? "（错误码 " + code + "）" : "") + "。");
  }
  if (kind === "variants") return variants(body.search_result, count);
  if (kind === "rankings") {
    const rankings = collect(label, body.items, count, convert);
    const boards = list(body.boards).filter(b => text(b?.name)).slice(0, 5).map(b => ({ name: text(b.name), type: text(b.type) }));
    return { rankings, boards, degraded: body.degraded === true, degradations: words(body.degradations, 5) };
  }
  const rows = kind === "image" ? body.data : kind === "items" || kind === "deals" ? body.data?.rows : body.search_result;
  return { [kind === "image" ? "items" : kind]: collect(label, rows, count, convert) };
}

async function products(ctx) {
  const { input, signal } = ctx, count = limit(input);
  const byImage = input.imageUrl != null;
  if (byImage && (input.query != null || input.include != null)) fail("LIFE_INPUT", "图搜只需提供图片网址和可选的结果条数。");
  const query = byImage ? imageAddress(input.imageUrl) : field(input.query, "商品关键词", 200);
  const include = input.include ?? ["items"];
  if (!Array.isArray(include) || !include.length || include.length > 7 ||
      include.some(k => typeof k !== "string" || k === "image" || !Object.hasOwn(capabilities, k)))
    fail("LIFE_INPUT", "请选择有效的商品查询项。");
  const kinds = byImage ? ["image"] : [...new Set(include)];
  signal.throwIfAborted();
  const key = await secret(ctx, "hainaKey", "海纳 API Key");
  signal.throwIfAborted();
  const responses = await Promise.allSettled(kinds.map(kind => lookup(ctx, key, kind, query, count)));
  signal.throwIfAborted();
  const result = { source, ...(byImage ? { byImage: true } : { query }), queriedAt: new Date().toISOString() };
  const errors = [];
  for (const [i, response] of responses.entries()) {
    if (response.status === "fulfilled") Object.assign(result, response.value);
    else {
      const { code, message, status, retryAfter } = response.reason;
      errors.push({ section: kinds[i], code, message, status, retryAfter });
    }
  }
  if (errors.length === kinds.length) {
    if (errors.length === 1) throw responses[0].reason;
    fail("LIFE_HAINA", errors.map(e => e.message).join(""));
  }
  if (errors.length) result.errors = errors;
  return result;
}

module.exports = { products };
