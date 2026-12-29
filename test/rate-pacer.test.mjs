import assert from "node:assert/strict";
import { test } from "node:test";
import { createRatePacer, isPacedModel, parseResetDelayMs } from "../rate-pacer.mjs";

test("isPacedModel matches free SWE-2/2.1 models and excludes paid tiers", () => {
  assert.equal(isPacedModel("devin/swe-2-1"), true);
  assert.equal(isPacedModel("armor/devin-swe-2-1"), true);
  assert.equal(isPacedModel("devin/swe-2-high"), true);
  assert.equal(isPacedModel("devin/swe-2-1-lightning"), false);
  assert.equal(isPacedModel("devin/swe-2-1-priority"), false);
  assert.equal(isPacedModel("codex/gpt-6.3-astra"), false);
  assert.equal(isPacedModel("routerplus/deepseek/deepseek-v4.1-flash-1214"), false);
});

test("parseResetDelayMs extracts Devin reset seconds and Retry-After header", () => {
  assert.equal(parseResetDelayMs("Your limit will reset in 46 seconds (at 17:10 UTC)."), 47000);
  assert.equal(parseResetDelayMs("reset in 2 minutes"), 121000);
  assert.equal(parseResetDelayMs("", "12"), 12000);
  assert.equal(parseResetDelayMs("generic 429", "", 30000), 30000);
});

test("createRatePacer serializes free model calls and respects cooldown without blocking paid models", async () => {
  let clock = 1000;
  const waited = [];
  const pacer = createRatePacer({
    minIntervalMs: 3000,
    defaultCooldownMs: 50000,
    now: () => clock,
    sleep: async (ms) => {
      waited.push(ms);
      clock += ms;
    },
  });

  // Paid model bypasses immediately.
  const relPaid = await pacer.acquire("codex/gpt-6.3-astra");
  relPaid();
  assert.equal(waited.length, 0);

  // Two concurrent free calls serialize with minIntervalMs.
  const order = [];
  const p1 = (async () => {
    const rel = await pacer.acquire("devin/swe-2-1");
    order.push("start-1");
    clock += 100;
    order.push("end-1");
    rel();
  })();
  const p2 = (async () => {
    const rel = await pacer.acquire("devin/swe-2-1");
    order.push("start-2");
    rel();
  })();
  await Promise.all([p1, p2]);
  assert.deepEqual(order, ["start-1", "end-1", "start-2"]);
  assert.deepEqual(waited, [3000]);

  // Cooldown from 429 pauses subsequent call for the reset window.
  pacer.noteRateLimit("devin/swe-2-1", "Your limit will reset in 46 seconds");
  const rel3 = await pacer.acquire("devin/swe-2-1");
  rel3();
  assert.equal(waited.at(-1), 47000);
});

test("aborted waiter releases the queue without deadlock", async () => {
  const pacer = createRatePacer({
    minIntervalMs: 5000,
    sleep: async () => new Promise(() => {}),
  });
  const rel1 = await pacer.acquire("devin/swe-2-1");
  rel1();
  const ac = new AbortController();
  const p2 = pacer.acquire("devin/swe-2-1", ac.signal);
  ac.abort();
  await assert.rejects(p2, /Abort/);
});
