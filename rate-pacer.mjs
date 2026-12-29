// 免费档模型主动限速与排队器（零副作用：仅命中指定免费模型时生效）。
// 默认覆盖 Devin 免费档 swe-2 / swe-2-1（排除收费的 -priority / -lightning 变体）。
const DEFAULT_FREE_RX = /(?:^|\/|-)swe-2(?:[.-]1)?(?:-(?:low|medium|high|xhigh|max))?$/i;

function normalizeModelId(model) {
  return String(model || "").trim().toLowerCase().replace(/^armor\//, "");
}

export function isPacedModel(model, pattern = DEFAULT_FREE_RX) {
  const id = normalizeModelId(model);
  if (!id) return false;
  if (/(?:priority|lightning|ultrafast)/i.test(id)) return false;
  if (pattern instanceof RegExp) return pattern.test(id);
  const parts = String(pattern || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) return false;
  return parts.some((p) => id === p || id.endsWith(`/${p}`));
}

export function parseResetDelayMs(text = "", retryAfterHeader = "", fallbackMs = 50000) {
  const ra = Number(String(retryAfterHeader || "").trim());
  if (Number.isFinite(ra) && ra > 0) return Math.min(180000, Math.ceil(ra * 1000));
  const raw = String(text || "");
  const secMatch = raw.match(/reset\s+in\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b/i);
  if (secMatch) return Math.min(180000, Math.ceil(Number(secMatch[1]) * 1000) + 1000);
  const minMatch = raw.match(/reset\s+in\s+(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)\b/i);
  if (minMatch) return Math.min(180000, Math.ceil(Number(minMatch[1]) * 60000) + 1000);
  return fallbackMs;
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

export function createRatePacer({
  pattern = DEFAULT_FREE_RX,
  minIntervalMs = 3000,
  defaultCooldownMs = 50000,
  now = () => Date.now(),
  sleep = sleepAbortable,
} = {}) {
  const states = new Map(); // modelKey -> { chain: Promise, lastEnd: number, cooldownUntil: number }

  const getState = (key) => {
    let s = states.get(key);
    if (!s) {
      s = { chain: Promise.resolve(), lastEnd: 0, cooldownUntil: 0 };
      states.set(key, s);
    }
    return s;
  };

  function matches(model) {
    return isPacedModel(model, pattern);
  }

  function noteRateLimit(model, bodyText = "", retryAfterHeader = "") {
    if (!matches(model)) return 0;
    const key = normalizeModelId(model);
    const state = getState(key);
    const delay = parseResetDelayMs(bodyText, retryAfterHeader, defaultCooldownMs);
    const until = now() + delay;
    if (until > state.cooldownUntil) state.cooldownUntil = until;
    return delay;
  }

  async function acquire(model, signal) {
    if (!matches(model)) return () => {};
    const key = normalizeModelId(model);
    const state = getState(key);

    let releaseLock;
    const gate = new Promise((resolve) => { releaseLock = resolve; });
    const prev = state.chain;
    state.chain = prev.then(() => gate, () => gate);

    try {
      await prev;
      if (signal?.aborted) throw signal.reason || new DOMException("Aborted", "AbortError");
      const current = now();
      const waitInterval = state.lastEnd > 0 ? Math.max(0, state.lastEnd + minIntervalMs - current) : 0;
      const waitCooldown = Math.max(0, state.cooldownUntil - current);
      const waitMs = Math.max(waitInterval, waitCooldown);
      if (waitMs > 0) await sleep(waitMs, signal);
    } catch (err) {
      releaseLock();
      throw err;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.lastEnd = now();
      releaseLock();
    };
  }

  return { matches, acquire, noteRateLimit };
}
