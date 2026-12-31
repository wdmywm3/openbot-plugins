"use strict";
const crypto = require("node:crypto");

function seal(value, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}
function open(data, key) {
  try {
    const buf = Buffer.from(data, "base64");
    const cipher = crypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
    cipher.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(buf.subarray(28)), cipher.final()]).toString("utf8"));
  } catch { return null; }
}
module.exports = { seal, open };
