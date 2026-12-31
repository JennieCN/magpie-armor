import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dayKey, timeMs } from "./privacy.mjs";

export function usageFileOf(home) {
  return join(home, "usage.json");
}

function nonnegative(value) {
  const n = typeof value === "string" ? Number(value) : value;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function tokenTotalOf(row) {
  return nonnegative(row.promptTokens ?? row.cachedTokens) + nonnegative(row.completionTokens);
}

export function usageFromRows(rows, day = dayKey()) {
  let tokens = 0;
  let requests = 0;
  for (const row of rows) {
    if (row?.event !== "stream_timing" || dayKey(timeMs(row.at ?? row.t ?? row.ts)) !== day) continue;
    tokens += tokenTotalOf(row);
    requests++;
  }
  return { day, tokens, requests, updatedAt: Date.now() };
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const ledgerCache = new Map();

function loadDays(file) {
  let st;
  try {
    st = statSync(file);
  } catch (error) {
    ledgerCache.delete(file);
    // 缺失时可以重建。其他读取错误返回 null，避免覆盖未能读取的账本。
    if (error.code === "ENOENT") return {};
    return null;
  }
  const cached = ledgerCache.get(file);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.ino === st.ino) {
    return cached.days;
  }
  try {
    const ledger = JSON.parse(readFileSync(file, "utf8"));
    const days = ledger?.version === 1 && isRecord(ledger.days) ? ledger.days : {};
    ledgerCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, days });
    return days;
  } catch (error) {
    ledgerCache.delete(file);
    // 损坏时可以重建。其他读取错误返回 null，避免覆盖未能读取的账本。
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) return null;
  }
  return {};
}

function entryOf(days, day) {
  const entry = days?.[day];
  if (!isRecord(entry)) return null;
  return {
    day,
    tokens: nonnegative(entry.tokens),
    requests: nonnegative(entry.requests),
    updatedAt: nonnegative(entry.updatedAt),
  };
}

export function readUsage(file, day = dayKey()) {
  return entryOf(loadDays(file), day);
}

function saveEntry(file, days, day, tokens, requests, updatedAt) {
  const nextDays = { ...days, [day]: { tokens, requests, updatedAt } };
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(temp, JSON.stringify({ version: 1, days: nextDays }), { mode: 0o600 });
    renameSync(temp, file);
    try {
      const st = statSync(file);
      ledgerCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, days: nextDays });
    } catch {
      ledgerCache.delete(file);
    }
    return { day, tokens, requests, updatedAt };
  } catch {
    ledgerCache.delete(file);
    // 记账失败不能中断请求，尽力清理临时文件后返回 null。
    try { unlinkSync(temp); } catch { /* 文件可能未创建 */ }
    return null;
  }
}

export function seedUsage(file, summary) {
  const days = loadDays(file);
  if (!days) return null;
  const { day, tokens, requests } = summary;
  return entryOf(days, day) ?? saveEntry(file, days, day, nonnegative(tokens), nonnegative(requests), Date.now());
}

export function recordUsage(file, row, now = Date.now()) {
  if (row?.event !== "stream_timing") return null;
  const days = loadDays(file);
  if (!days) return null;
  const day = dayKey(now);
  const previous = entryOf(days, day);
  return saveEntry(file, days, day, (previous?.tokens ?? 0) + tokenTotalOf(row), (previous?.requests ?? 0) + 1, now);
}
