"use strict";
const fs = require("node:fs"), path = require("node:path");
const root = path.resolve(__dirname, "..");
function syncShared(title, source, plugins) {
  const start = "// BEGIN " + title, end = "// END " + title;
  const block = `${start}\n${fs.readFileSync(path.join(root, "shared", source), "utf8").trim()}\n${end}\n`;
  for (const plugin of plugins) {
    const file = path.join(root, "plugins", plugin, "index.js"), before = fs.readFileSync(file, "utf8");
    const a = before.indexOf(start), b = before.indexOf(end);
    if (a !== -1 && b < a) throw Error(`${plugin}: missing ${end}`);
    const next = a < 0 ? before + "\n" + block : before.slice(0, a) + block + before.slice(b + end.length).replace(/^\r?\n/, "");
    if (before === next) continue;
    if (process.argv.includes("--check")) throw Error(`${plugin}: run node scripts/sync-learning.cjs`);
    fs.writeFileSync(file, next);
  }
}
syncShared("SHARED ACTIVITY LEARNING", "activity-learning.js", ["bilibili-explorer", "android-roamer"]);
syncShared("BILI TEXT READER", "bili-text-reader.js", ["bilibili-explorer"]);
syncShared("SHARED TOOL ERRORS", "tool-errors.js", ["bilibili-explorer", "android-roamer", "watch", "meme-library", "computer-use", "memewiki", "search"]);
