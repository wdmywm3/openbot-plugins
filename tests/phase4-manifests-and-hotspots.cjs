"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");

const root = path.resolve(__dirname, "..");

async function checkManifests() {
  const pluginsDir = path.join(root, "plugins");
  const entries = fs.readdirSync(pluginsDir, { withFileTypes: true }).filter(d => d.isDirectory());
  let toolCount = 0;
  const specialTools = new Map();

  for (const entry of entries) {
    const manifestPath = path.join(pluginsDir, entry.name, "plugin.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const hostExt = (manifest.extensions && manifest.extensions["com.openbot"]) || {};
    for (const tool of hostExt.tools || []) {
      toolCount += 1;
      assert.ok(
        ["read", "write", "external"].includes(tool.effect),
        `${entry.name}/${tool.name} has valid effect (got ${tool.effect})`
      );
      assert.equal(
        tool.mutating,
        tool.effect !== "read",
        `${entry.name}/${tool.name} mutating matches effect !== "read"`
      );
      if (["watch_start", "watch_zoom", "scan", "classify"].includes(tool.name)) {
        specialTools.set(`${entry.name}/${tool.name}`, tool);
      }
    }
  }

  assert.equal(toolCount, 83, "expected 83 declared tools across all plugin manifests");
  for (const name of ["watch/watch_start", "watch/watch_zoom", "bilibili-explorer/scan", "bilibili-explorer/classify"]) {
    const tool = specialTools.get(name);
    assert.ok(tool, `missing expected tool ${name}`);
    assert.equal(tool.effect, "write", `${name} effect should be write`);
    assert.equal(tool.mutating, true, `${name} mutating should be true`);
  }

  const memeManifest = JSON.parse(fs.readFileSync(path.join(pluginsDir, "meme-library/plugin.json"), "utf8"));
  const memeExt = (memeManifest.extensions && memeManifest.extensions["com.openbot"]) || {};
  const memeHosts = new Set(memeExt.networkHosts || []);
  for (const removed of ["huggingface.co", "hf-mirror.com", "*.hf.co", "*.huggingface.co"]) {
    assert.equal(memeHosts.has(removed), false, `meme-library should not retain unused host ${removed}`);
  }
}

function checkSkills() {
  const watchSkill = fs.readFileSync(path.join(root, "plugins/watch/skills/watch/SKILL.md"), "utf8");
  assert.equal(watchSkill.includes("action=start"), false, "watch skill should not mention action=start");
  assert.equal(watchSkill.includes("followup"), false, "watch skill should not mention legacy followup");
  assert.equal(watchSkill.includes('action: "send"'), true, "watch skill should mention action: \"send\"");
  assert.equal(watchSkill.includes('action: "resume"'), true, "watch skill should mention action: \"resume\"");
  assert.equal(watchSkill.includes('mode: "worker"'), true, "watch skill should mention mode: \"worker\"");

  const stickersSkill = fs.readFileSync(path.join(root, "plugins/meme-library/skills/stickers/SKILL.md"), "utf8");
  assert.equal(stickersSkill.includes("action=start"), false, "stickers skill should not mention action=start");
  assert.equal(stickersSkill.includes("_requestKey"), true, "stickers skill should mention _requestKey");

  const gptImageSkill = fs.readFileSync(path.join(root, "plugins/image-studio/skills/gpt-image/SKILL.md"), "utf8");
  assert.equal(gptImageSkill.includes('useSkill(skill="image-studio:imagegen"'), true);
  assert.equal(fs.existsSync(path.join(root, "plugins/image-studio/skills/gpt-image/references/prompting.md")), false);
  assert.equal(fs.existsSync(path.join(root, "plugins/image-studio/skills/gpt-image/references/sample-prompts.md")), false);
  assert.equal(fs.existsSync(path.join(root, "plugins/image-studio/skills/imagegen/references/prompting.md")), true);

  const skillMarkdowns = [];
  const walkSkills = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkSkills(full);
      else if (entry.name.endsWith(".md")) skillMarkdowns.push(full);
    }
  };
  for (const pluginDir of fs.readdirSync(path.join(root, "plugins"), { withFileTypes: true })) {
    if (!pluginDir.isDirectory()) continue;
    const skillsDir = path.join(root, "plugins", pluginDir.name, "skills");
    if (fs.existsSync(skillsDir)) walkSkills(skillsDir);
  }
  const legacyStartPatterns = [/action\s*=\s*["']?start/i, /action\s*:\s*["']start["']/i];
  const legacyStatusPatterns = [/action\s*=\s*["']?status/i, /action\s*:\s*["']status["']/i];
  for (const file of skillMarkdowns) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    const nonSubagent = lines.filter(line => !/subagent|mode:\s*"worker"/.test(line)).join("\n");
    const nonBuiltinPlugin = lines.filter(line => !/(?:内置|通用).*plugin|plugin\s*工具|`task` 的 `plugin`/.test(line)).join("\n")
      .replace(/task\(\{\s*plugin:\s*\{\s*action:\s*"status"/g, "");
    for (const pattern of legacyStartPatterns) {
      assert.equal(
        pattern.test(nonSubagent),
        false,
        `${path.relative(root, file)} should not contain legacy start envelope wording (${pattern})`
      );
    }
    for (const pattern of legacyStatusPatterns) {
      assert.equal(
        pattern.test(nonBuiltinPlugin),
        false,
        `${path.relative(root, file)} should not contain legacy tool status polling wording (${pattern})`
      );
    }
  }
}

async function checkMemeEngineExportTtlAndAbort() {
  const memeRoot = path.join(root, "plugins/meme-library");
  const localRequire = createRequire(path.join(memeRoot, "package.json"));
  const { createEngine } = localRequire("./engine/server.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-phase4-meme-"));
  let engine;
  try {
    engine = createEngine(dir, { exportTtlMs: 30 });
    const makeId = n => crypto.createHash("sha256").update(`export-${n}`).digest("hex");

    for (let i = 0; i < 8; i += 1) {
      const started = await engine.call({ action: "exportBegin", id: makeId(i), instance: "inst-1" });
      assert.equal(started.started, true);
    }
    await assert.rejects(
      engine.call({ action: "exportBegin", id: makeId(8), instance: "inst-1" }),
      /导出任务过多/,
      "9th export before TTL should hit limit"
    );

    await new Promise(resolve => setTimeout(resolve, 60));

    const ninth = await engine.call({ action: "exportBegin", id: makeId(8), instance: "inst-1" });
    assert.equal(ninth.started, true, "9th export after TTL expiry should succeed");

    await assert.rejects(
      engine.call({ action: "exportFinish", id: makeId(0) }),
      /导出已中断/,
      "expired export id should no longer be active"
    );

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      engine.call({ action: "has", hash: makeId(0) }, ac.signal),
      /abort/i,
      "aborted engine.call should reject with abort error"
    );
  } finally {
    engine?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function checkWatchHistoryLimit() {
  const watchModule = require(path.join(root, "plugins/watch/index.js"));
  let historyCalls = 0;
  const cappedCtx = {
    input: { message_id: "missing-msg-id" },
    plugin: { scopeNamespace: "a".repeat(64) },
    message: { id: "other-msg", providerMessageId: "other-provider" },
    api: {
      async readHistory() {
        historyCalls += 1;
        return { items: [{ id: `m-${historyCalls}` }], nextCursor: `cursor-${historyCalls}` };
      }
    }
  };
  await assert.rejects(
    watchModule.watch_start(cappedCtx),
    /在最近 5000 条聊天记录中找不到指定的视频消息/,
    "watch_start should cap history scanning at 50 pages"
  );
  assert.equal(historyCalls, 50, "readHistory should be called at most MAX_HISTORY_SCAN_PAGES (50) times");

  let exhaustedCalls = 0;
  const exhaustedCtx = {
    ...cappedCtx,
    api: {
      async readHistory() {
        exhaustedCalls += 1;
        return { items: [] };
      }
    }
  };
  await assert.rejects(
    watchModule.watch_start(exhaustedCtx),
    /当前聊天中找不到指定的视频消息/,
    "watch_start should report exhausted history distinctly"
  );
  assert.equal(exhaustedCalls, 1, "exhausted history should stop on page 1");
}

async function checkMemeIndexAbort() {
  const memeModule = require(path.join(root, "plugins/meme-library/index.js"));
  const ac = new AbortController();
  let calls = 0;
  const ctx = {
    signal: ac.signal,
    config: {},
    message: { chatId: "chat-1", chatType: "group" },
    channel: { id: "ch-1", selfId: "self-1", kind: "group" },
    plugin: { scopeNamespace: "b".repeat(64) },
    api: {
      async getCapabilities() {
        return { features: { persistentContextItems: true } };
      },
      async getConfig() {
        return {};
      },
      async getState() {
        return {};
      },
      async database(input) {
        if (input?.collection === "items" && input?.action === "query") {
          calls += 1;
          ac.abort();
          return { records: [], nextCursor: `next-${calls}` };
        }
        return { record: null, records: [] };
      }
    }
  };
  await assert.rejects(
    memeModule.beforeModel(ctx),
    /abort/i,
    "hasVisible loop in meme-library should stop when ctx.signal aborts"
  );
  assert.equal(calls, 1, "should abort before fetching second page");
}

async function main() {
  await checkManifests();
  checkSkills();
  await checkMemeEngineExportTtlAndAbort();
  await checkWatchHistoryLimit();
  await checkMemeIndexAbort();
  console.log("phase4-manifests-and-hotspots passed");
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
