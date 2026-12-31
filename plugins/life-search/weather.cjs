"use strict";
const { field, invalid, only, results, fail, text, secret, request, limit } = require("./common.cjs");

const source = "和风天气";
const kinds = new Set(["now", "daily", "rain", "air", "indices", "alerts"]);
const credits = "https://developer.qweather.com/attribution.html";
function hostOf(input) {
  const host = input.trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/$/, "");
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,3}qweatherapi\.com$/.test(host))
    fail("LIFE_WEATHER_HOST", "请填写和风天气控制台「设置」中的专属 API Host，不含路径。");
  return host;
}
function area(s) { return (text(s, 40) || "").replace(/[市区县]$/, ""); }
function coordinates(rows, city, district) {
  if (!Array.isArray(rows)) invalid(source);
  const key = area(district || city);
  const matches = rows.filter(r => area(r?.name) === key && (!district || [r.adm1, r.adm2].some(n => area(n) === area(city))));
  if (!matches.length) fail("LIFE_WEATHER_CITY", "没有匹配的天气地点，请填写准确的城市或区县名称。");
  if (matches.length !== 1) fail("LIFE_WEATHER_CITY", "有多个同名地点，请补充所属城市和区县。");
  const { lon, lat, name, adm1, adm2 } = matches[0];
  const coord = (value, bound) => {
    if (!/^-?\d+(?:\.\d+)?$/.test(text(value) || "") || Math.abs(Number(value)) > bound) invalid(source);
    return Number(value).toFixed(2);
  };
  return { lat: coord(lat, 90), lon: coord(lon, 180), area: [...new Set([adm1, adm2, name].map(n => text(n, 40)).filter(Boolean))].join(" ") };
}
function measurement(value) {
  if (Number.isFinite(value?.value) && text(value.unit)) return { value: value.value, unit: text(value.unit, 16) };
}
function percent(value) {
  if (Number.isFinite(value) && value >= 0 && value <= 1) return Math.round(value * 100);
}
async function weather(ctx) {
  const i = ctx.input;
  only(i, ["source", "city", "district", "weather", "limit"]);
  const city = field(i.city, "天气城市", 40);
  const district = i.district == null ? "" : field(i.district, "区县", 40);
  const kind = i.weather ?? "now";
  if (!kinds.has(kind)) fail("LIFE_INPUT", "不支持该天气查询。");
  const count = limit(i);
  const host = hostOf(await secret(ctx, "qweatherHost", "和风天气 API Host"));
  const key = await secret(ctx, "qweatherKey", "和风天气 API KEY");
  async function get(path, params = {}) {
    const query = new URLSearchParams({ lang: "zh", ...params });
    const data = await request(ctx, source, "https://" + host + path + "?" + query, { headers: { "X-QW-Api-Key": key } });
    if (data.code != null && String(data.code) !== "200") {
      if (String(data.code) === "204") fail("LIFE_WEATHER_EMPTY", "和风天气暂无该地点的数据。");
      fail("LIFE_WEATHER", "和风天气查询失败" + (/^\d{3}$/.test(data.code) ? "（" + data.code + "）" : "") + "。");
    }
    return data;
  }
  const geo = await get("/geo/v2/city/lookup", { location: district || city, range: "cn", number: 10, ...(district ? { adm: city } : {}) });
  const { lat, lon, area: location } = coordinates(geo.location, city, district);
  const point = "/" + lat + "/" + lon;
  const coords = lon + "," + lat;
  const endpoints = {
    now: ["/weather/v1/current" + point, { localTime: true }],
    daily: ["/weather/v1/daily" + point, { localTime: true, days: count }],
    rain: ["/v7/minutely/5m", { location: coords }],
    air: ["/airquality/v1/current" + point],
    indices: ["/v7/indices/1d", { location: coords, type: "1,2,3,4,5" }],
    alerts: ["/weatheralert/v1/current" + point],
  };
  const data = await get(...endpoints[kind]);
  const context = { location, kind, attribution: credits, updatedAt: text(data.validTime ?? data.updateTime, 48) };
  let answer;
  if (kind === "now") {
    const temperature = measurement(data.temperature);
    if (!temperature || !text(data.condition?.text)) invalid(source);
    answer = results(source, [data], 1, r => ({
      condition: text(r.condition.text), temperature, feelsLike: measurement(r.feelsLike),
      humidityPercent: percent(r.humidity), windSpeed: measurement(r.wind?.speed),
      windDirection: text(r.wind?.direction?.compass),
    }), context);
  } else if (kind === "daily") {
    answer = results(source, data.days, count, r => {
      if (!text(r.forecastStartTime) || !measurement(r.temperatureMax)) return;
      return { date: text(r.forecastStartTime, 10), min: measurement(r.temperatureMin), max: measurement(r.temperatureMax),
        daytime: text(r.daytime?.condition?.text), night: text(r.nighttime?.condition?.text),
        dayRainPercent: percent(r.daytime?.precipitation?.probability), nightRainPercent: percent(r.nighttime?.precipitation?.probability) };
    }, context);
  } else if (kind === "rain") {
    answer = results(source, data.minutely, count, r => text(r.fxTime) ? {
      time: text(r.fxTime, 48), precipitationMm: text(r.precip, 16), type: text(r.type, 16) } : undefined,
    { ...context, summary: text(data.summary, 200), intervalMinutes: 5 });
  } else if (kind === "air") {
    answer = results(source, data.indexes, count, r => text(r.name) && text(r.aqiDisplay ?? r.aqi) ? {
      standard: text(r.name), aqi: text(r.aqiDisplay ?? r.aqi), category: text(r.category),
      primary: text(r.primaryPollutant?.name) } : undefined, context);
  } else if (kind === "indices") {
    answer = results(source, data.daily, count, r => text(r.name) ? { date: text(r.date), name: text(r.name),
      level: text(r.category), advice: text(r.text, 260) } : undefined, context);
  } else {
    answer = results(source, data.alerts ?? (data.metadata?.zeroResult === true ? [] : undefined), count, r => text(r.headline) ? {
      title: text(r.headline), sender: text(r.senderName), severity: text(r.severity), issued: text(r.issuedTime),
      expires: text(r.expireTime), details: text(r.description, 480) } : undefined,
    { ...context, note: "预警可能存在延迟，以当地气象部门发布为准。" });
  }
  const rendered = JSON.stringify(answer);
  if (rendered.includes(key) || rendered.includes(host)) invalid(source);
  return answer;
}

module.exports = { weather, hostOf };
