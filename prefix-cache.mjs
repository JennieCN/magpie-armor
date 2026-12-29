import { createHash } from "node:crypto";

// 只取请求里长期不变的前缀，用于 prompt_cache_key 路由。
// 与历史版本保持同一派生方式（hardened system 的前 2048 字符），
// 避免更换键值后上游把请求分到未预热的缓存分片。
const DEFAULT_MAX_CHARS = 2048;

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part.text === "string") return part.text;
      if (part && typeof part.content === "string") return part.content;
      return "";
    }).join("");
  }
  return "";
}

export function stablePrefixOf(body, maxChars = DEFAULT_MAX_CHARS) {
  if (!body || typeof body !== "object") return "";
  const parts = [];
  let length = 0;
  const push = (text) => {
    if (!text || length >= maxChars) return;
    parts.push(text);
    length += text.length;
  };
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const message of messages) {
    if (!message || (message.role !== "system" && message.role !== "developer")) break;
    push(contentText(message.content));
    if (length >= maxChars) break;
  }
  // OpenAI Responses API uses `instructions` for the stable system prefix.
  if (!parts.length && body.instructions !== undefined) {
    push(contentText(body.instructions));
  }
  // Anthropic Messages API uses top-level `system` (string or text blocks).
  if (!parts.length && body.system !== undefined) {
    push(contentText(body.system));
  }
  if (!parts.length) return "";
  return parts.join("\n").slice(0, maxChars);
}

export function promptCacheKeyFor(body, model = body?.model, maxChars = DEFAULT_MAX_CHARS) {
  const prefix = stablePrefixOf(body, maxChars);
  return "mp-" + createHash("sha256")
    .update(String(model || ""))
    .update("\0")
    .update(prefix || "no-system")
    .digest("hex")
    .slice(0, 32);
}

export function scopedCacheKeyFor(scope, model, prompt) {
  return "mp-" + createHash("sha256")
    .update(String(scope || ""))
    .update("\0")
    .update(String(model || ""))
    .update("\0")
    .update(String(prompt || ""))
    .digest("hex")
    .slice(0, 32);
}
