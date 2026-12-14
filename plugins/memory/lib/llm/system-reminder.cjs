"use strict";

// Migration only. The caller has selected a host outbox receipt, never plain
// participant text. Current hosts pass a structured replyDelivery instead.
function legacyDelivery(content) {
  if (typeof content !== "string") return null;
  const envelope = content.match(/^<system-reminder type="runtime" source="channel_reply_delivery" usage="host_state"( format="markdown")?>\n[^\n]*\n([\s\S]*)\n<\/system-reminder>$/);
  if (!envelope || /<\/?system-reminder\b/.test(envelope[2])) return null;
  try {
    if (!envelope[1]) {
      const data = envelope[2].match(/^<reminder-data>\n([^\n]+)\n<\/reminder-data>$/);
      return data ? JSON.parse(data[1]) : null;
    }
    const lines = envelope[2].split("\n");
    const fields = {};
    for (let i = 0; i < lines.length; i++) {
      const field = lines[i].match(/^- (status|publicContent|reactionOnly): (.*)$/);
      if (!field) continue;
      if (Object.hasOwn(fields, field[1])) return null;
      let value = field[2];
      if (value === "|") {
        const text = [];
        while (lines[i + 1]?.startsWith("  > ")) text.push(lines[++i].slice(4));
        if (!text.length) return null;
        value = text.join("\n").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
      } else if (value.startsWith('"') || field[1] === "reactionOnly") value = JSON.parse(value);
      fields[field[1]] = value;
    }
    return fields;
  } catch { return null; }
}

module.exports = { legacyDelivery };
