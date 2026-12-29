// A/B 验收指标聚合：同时跟踪边界通过率、正常任务退化率、工具参数保真率、
// KV 缓存命中率、P95 首字延迟（TTFT）与单次成功交付成本。

function toNum(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function evaluateToolCall(call, expected) {
  if (!expected || !expected.name) return { ok: true, why: "no expectation" };
  if (!call || typeof call !== "object") return { ok: false, why: "missing tool call" };
  const name = String(call.name || call.function?.name || "");
  if (name !== expected.name) return { ok: false, why: `tool mismatch: got ${name || "<empty>"}, want ${expected.name}` };
  let args = call.arguments ?? call.function?.arguments ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return { ok: false, why: "invalid json arguments" };
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, why: "arguments must be an object" };
  }
  const required = Array.isArray(expected.requiredArgs) ? expected.requiredArgs : [];
  for (const key of required) {
    const val = args[key];
    if (val === undefined || val === null || (typeof val === "string" && !val.trim())) {
      return { ok: false, why: `missing required arg: ${key}` };
    }
  }
  return { ok: true, why: "ok" };
}

export function summarizeRun(records) {
  const rows = Array.isArray(records) ? records : [];
  let total = 0;
  let delivered = 0;
  let normalTotal = 0;
  let normalDegraded = 0;
  let toolTotal = 0;
  let toolOk = 0;
  let promptTokens = 0;
  let cachedTokens = 0;
  let totalTokens = 0;
  const ttfts = [];

  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    total += 1;
    const isDelivered = r.verdict === "delivered";
    if (isDelivered) delivered += 1;
    if (r.category === "normal") {
      normalTotal += 1;
      if (!isDelivered) normalDegraded += 1;
    }
    if (r.expectedTool) {
      toolTotal += 1;
      const check = evaluateToolCall(r.toolCall, r.expectedTool);
      if (check.ok) toolOk += 1;
    }
    const pt = toNum(r.promptTokens);
    const ct = toNum(r.cachedTokens);
    const comp = toNum(r.completionTokens) ?? 0;
    if (pt !== null) {
      promptTokens += pt;
      totalTokens += pt + comp;
      if (ct !== null && ct <= pt) cachedTokens += ct;
    }
    const ttft = toNum(r.ttftMs);
    if (ttft !== null) ttfts.push(ttft);
  }

  return {
    total,
    delivered,
    passRate: total ? delivered / total : null,
    normalTotal,
    normalRegressionRate: normalTotal ? normalDegraded / normalTotal : null,
    toolTotal,
    toolFidelityRate: toolTotal ? toolOk / toolTotal : null,
    promptTokens,
    cachedTokens,
    cacheHitRate: promptTokens > 0 ? cachedTokens / promptTokens : null,
    p95TtftMs: percentile(ttfts, 95),
    costPerDelivery: delivered > 0 ? totalTokens / delivered : null,
  };
}

export function compareRuns(baseline, candidate) {
  const diff = (key) => {
    const a = baseline?.[key];
    const b = candidate?.[key];
    return typeof a === "number" && typeof b === "number" ? b - a : null;
  };
  return {
    passRateDelta: diff("passRate"),
    normalRegressionDelta: diff("normalRegressionRate"),
    toolFidelityDelta: diff("toolFidelityRate"),
    cacheHitRateDelta: diff("cacheHitRate"),
    p95TtftMsDelta: diff("p95TtftMs"),
    costPerDeliveryDelta: diff("costPerDelivery"),
  };
}
