"use strict";
const { collect, present } = require("./skill-material.cjs");
const { link, excerpt } = require("./skill-memory.cjs");
const prompts = require("./skill-prompts.cjs");

const TARGET = 16000, MAX = 20000, MAX_CHARS = 64000;
function estimate(text) {
  // Include JSON scaffolding and the system prompt. The host does not expose its tokenizer.
  const ascii = text.length - text.replace(/[\x00-\x7f]+/g, "").length;
  return Math.ceil(text.length - ascii + ascii / 3);
}

function merge(pages, group) {
  const rows = new Map(), memories = new Map(), windows = new Map();
  for (const page of pages) {
    for (const item of page.items.values()) {
      const prior = rows.get(item.id);
      if (prior && prior.version !== item.version) return;
      const merged = { ...item, fresh: item.fresh || !!prior?.fresh,
        teaching: item.teaching || prior?.teaching, focus: item.focus || prior?.focus };
      rows.set(item.id, merged);
      if (!windows.has(item.id)) windows.set(item.id, new Set());
      windows.get(item.id).add(page);
    }
    for (const record of page.pointers) {
      const prior = memories.get(record.id);
      if (prior && prior.revision !== record.revision) return;
      if (!prior?.fresh) memories.set(record.id, record);
    }
  }
  const items = new Map(), speakers = new Map();
  for (const row of [...rows.values()].sort((a,b) => a.seq - b.seq)) {
    if (group && row.speakerId) {
      if (!speakers.has(row.speakerId)) speakers.set(row.speakerId, "成员" + (speakers.size + 1));
      row.speaker = speakers.get(row.speakerId);
    }
    items.set(items.size + 1, row);
  }
  return { items, windows, home: pages[0].home, ...link([...memories.values()], items) };
}

function discovery({ items, notes }, existing, group, scale) {
  const focused = [...items.values()].filter(r => r.focus && r.text.length > 480).length;
  const records = present(items, Math.floor(480 * scale), Math.floor(9000 * scale / Math.max(1, focused)));
  const skills = existing.map(({ name, description, status, pinned }) =>
    ({ name, description: excerpt(description, Math.floor(240 * scale)).text, status, pinned: !!pinned }));
  const memories = notes.length ? notes.map(note => ({ ...note, ...excerpt(note.text, Math.floor(490 * scale)) })) : undefined;
  const prompt = JSON.stringify({ dimension: "skill_discover", records, skills, memories });
  const systemPrompt = prompts.discover(records.some(r => r.teaching), group, !!memories);
  return { prompt, systemPrompt, tokens: estimate(systemPrompt) + estimate(prompt) };
}

// Gate each short window before pooling evidence. Lookahead is never checkpointed
// unless its entire window fits in the request that will be reviewed.
async function pack(ctx, scope, previous, start, store, eligible, existing, beforeStage) {
  const pages = [];
  let batch;
  // Retry failures on a single window so a bad response cannot discard a whole pack.
  const limit = previous.attempts ? 1 : 64;
  for (let i = 0; i < limit; i++) {
    beforeStage("read");
    const page = await collect(ctx, scope, batch?.next || previous, start, store, eligible);
    if (!page) {
      if (batch) batch.next.pending = false;
      break;
    }
    if (page.items) {
      if (pages.length && pages[0].home !== page.home) break;
      const joined = merge([...pages, page], store.group);
      if (!joined) break;
      let request;
      for (const scale of [1, 0.7, 0.45, 0.25, 0.1]) {
        request = discovery(joined, existing, store.group, scale);
        if (request.tokens <= MAX && request.prompt.length <= MAX_CHARS) break;
        if (pages.length) return batch;
      }
      if (request.tokens > MAX || request.prompt.length > MAX_CHARS)
        throw Object.assign(Error("单段技能资料超过初筛容量"), { code: "SKILL_INPUT_LIMIT" });
      batch = { ...joined, request };
      pages.push(page);
    }
    batch ||= {};
    batch.next = page.next;
    if (!page.next.pending || batch.request?.tokens >= TARGET) break;
  }
  return batch;
}
module.exports = { pack, estimate, MAX_CHARS };
