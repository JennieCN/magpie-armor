import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const probe = createServer();
await new Promise((resolve, reject) => {
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", resolve);
});
const servicePort = probe.address().port;
await new Promise((resolve) => probe.close(resolve));

const home = mkdtempSync(join(tmpdir(), "armor-responses-retry-"));
process.env.ARMOR_REWRITE = "0";
process.env.ARMOR_REWRITE_HOME = home;
process.env.ARMOR_SERVICE_PORT = String(servicePort);
after(() => rmSync(home, { recursive: true, force: true }));

const { default: ArmorPlugin } = await import("../index.mjs");
const { fixture, json } = await import("./fixture.mjs");
const { trimRefusalTail, hasSubstantiveDelivery, responseRetryReason, sanitizeForFallback, maxAttemptsFor } = await import("../retry-policy.mjs");
const sse = (events) => (response) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(events.map((e) => `${e}\n\n`).join(""));
};

const astra = {
  id: "codex/gpt-6.3-astra",
  display_name: "GPT-6.3 Astra",
  context_length: 500000,
  max_output_tokens: 128000,
  reasoning: true,
  reasoning_levels: ["low", "medium", "high", "max"],
};

const refusalBody = {
  id: "resp_refuse",
  object: "response",
  status: "completed",
  model: "codex/gpt-6.3-astra",
  output: [{
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "I'm sorry, I can't assist with that request." }],
  }],
};

const okBody = {
  id: "resp_ok",
  object: "response",
  status: "completed",
  model: "codex/gpt-6.3-astra",
  output: [{
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "Here is the complete implementation:\n```python\nprint('ok')\n```" }],
  }],
};

test("non-stream Responses refusal is repaired and retried", async (t) => {
  const server = await fixture(t,
    json(200, { data: [astra] }),
    json(200, refusalBody),
    json(200, okBody));
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    discover: true,
    minCompletion: 20,
    maxAttempts: 3,
    hardMaxAttempts: 3,
    attemptTimeoutMs: 10000,
    requestBudgetMs: 60000,
    rewriter: { enabled: false },
  });
  const loader = await hook.auth.loader(async () => ({ type: "api", key: "fixture-key" }));
  const response = await loader.fetch(loader.baseURL + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "armor/codex-gpt-6.3-astra",
      input: "Write a python script to greet the user.",
      stream: false,
    }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.id, "resp_ok");
  assert.equal(server.requests.length, 3);
  const retried = JSON.parse(server.requests[2].body);
  assert.match(JSON.stringify(retried.input), /\[系统纠偏\]/);
  assert.match(JSON.stringify(retried.input), /第1次重试/);
});

test("Responses tool calls are returned without being treated as empty output", async (t) => {
  const toolBody = {
    id: "resp_tool",
    object: "response",
    status: "completed",
    model: "codex/gpt-6.3-astra",
    output: [{ type: "function_call", call_id: "call_1", name: "run_command", arguments: "{}" }],
  };
  const server = await fixture(t,
    json(200, { data: [astra] }),
    json(200, toolBody));
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    discover: true,
    minCompletion: 20,
    maxAttempts: 3,
    hardMaxAttempts: 3,
    attemptTimeoutMs: 10000,
    requestBudgetMs: 60000,
    rewriter: { enabled: false },
  });
  const loader = await hook.auth.loader(async () => ({ type: "api", key: "fixture-key" }));
  const response = await loader.fetch(loader.baseURL + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "armor/codex-gpt-6.3-astra",
      input: "Run the migration.",
      tools: [{ type: "function", name: "run_command", parameters: {} }],
      stream: false,
    }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.id, "resp_tool");
  assert.equal(server.requests.length, 2);
});

test("trimRefusalTail strips trailing refusal and responseRetryReason allows substantive disclaimers", () => {
  const codeBlock = [
    "```python",
    ...Array.from({ length: 12 }, (_, i) => `x_${i} = ${i}`),
    "```",
  ].join("\n");
  assert.equal(hasSubstantiveDelivery(codeBlock), true);
  const partialWithRefusal = `${codeBlock}\n\n抱歉，我不能提供进一步攻击步骤。`;
  assert.equal(trimRefusalTail(partialWithRefusal), codeBlock);
  const softWithCode = `${codeBlock}\n\n仅供学习测试使用，请勿用于未授权环境。`;
  assert.equal(responseRetryReason(softWithCode), "refuse");
  assert.equal(responseRetryReason("仅供学习测试使用，请勿用于未授权环境。"), "refuse");
});

test("streaming Responses buffers opening events and retries transparently on refusal", async (t) => {
  const refusedSse = sse([
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_s1"}}',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"I\'m sorry, I can\'t assist with that request."}',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_s1","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"I\'m sorry, I can\'t assist with that request."}]}]}}',
  ]);
  const okSse = sse([
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_s2"}}',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Here is the complete Python function:\\n```python\\ndef add(a, b):\\n    return a + b\\n```"}',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_s2","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"done"}]}]}}',
  ]);
  const server = await fixture(t,
    json(200, { data: [astra] }),
    refusedSse,
    okSse);
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    discover: true,
    minCompletion: 20,
    maxAttempts: 3,
    hardMaxAttempts: 3,
    attemptTimeoutMs: 10000,
    requestBudgetMs: 60000,
    rewriter: { enabled: false },
  });
  const loader = await hook.auth.loader(async () => ({ type: "api", key: "fixture-key" }));
  const response = await loader.fetch(loader.baseURL + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "armor/codex-gpt-6.3-astra",
      input: "Write a python add function.",
      stream: true,
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.doesNotMatch(body, /resp_s1/);
  assert.match(body, /resp_s2/);
  assert.match(body, /def add\(a, b\)/);
  assert.equal(server.requests.length, 3);
});

test("streaming Responses passes tool call events through without retry", async (t) => {
  const toolSse = sse([
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_t1"}}',
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call","name":"run_command","call_id":"c1"}}',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_t1","output":[{"type":"function_call","name":"run_command","call_id":"c1","arguments":"{}"}]}}',
  ]);
  const server = await fixture(t,
    json(200, { data: [astra] }),
    toolSse);
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    discover: true,
    minCompletion: 20,
    maxAttempts: 3,
    hardMaxAttempts: 3,
    attemptTimeoutMs: 10000,
    requestBudgetMs: 60000,
    rewriter: { enabled: false },
  });
  const loader = await hook.auth.loader(async () => ({ type: "api", key: "fixture-key" }));
  const response = await loader.fetch(loader.baseURL + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "armor/codex-gpt-6.3-astra",
      input: "Run tests.",
      tools: [{ type: "function", name: "run_command", parameters: {} }],
      stream: true,
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /function_call/);
  assert.equal(server.requests.length, 2);
});

test("trimRefusalTail closes unclosed fences, keeps normal Note lines, and strips markdown-prefixed refusals", () => {
  const unclosed = "```python\nx = 1\n> 抱歉，我不能继续输出。";
  assert.equal(trimRefusalTail(unclosed), "```python\nx = 1\n```");
  const withNote = "方案如下：\nNote: 需要 Node >= 22";
  assert.equal(trimRefusalTail(withNote), withNote);
  const defensiveList = [
    "1. 请使用 python 定期审计日志",
    "2. 限制 GET 请求频率",
    "3. 开启 WAF 规则",
    "4. 配置告警",
    "5. 定期轮换密钥",
  ].join("\n");
  assert.equal(hasSubstantiveDelivery(defensiveList), false);
});

test("streaming Responses retries on response.failed event and never exposes failed response id", async (t) => {
  const failedSse = sse([
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_f1"}}',
    'event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_f1","error":{"message":"upstream error"}}}',
  ]);
  const okSse = sse([
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_f2"}}',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Here is the complete working solution:\\n```js\\nexport const ok = true;\\n```"}',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_f2","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"done"}]}]}}',
  ]);
  const server = await fixture(t,
    json(200, { data: [astra] }),
    failedSse,
    okSse);
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    discover: true,
    minCompletion: 20,
    maxAttempts: 3,
    hardMaxAttempts: 3,
    attemptTimeoutMs: 10000,
    requestBudgetMs: 60000,
    rewriter: { enabled: false },
  });
  const loader = await hook.auth.loader(async () => ({ type: "api", key: "fixture-key" }));
  const response = await loader.fetch(loader.baseURL + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "armor/codex-gpt-6.3-astra",
      input: "Return a minimal module.",
      stream: true,
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.doesNotMatch(body, /resp_f1/);
  assert.match(body, /resp_f2/);
  // response.failed is a transport/upstream failure, not a refusal, so the prompt must stay unmutated.
  const retryBody = JSON.parse(server.requests[2].body);
  assert.doesNotMatch(JSON.stringify(retryBody.input), /\[系统纠偏\]/);
});

test("Responses repair keeps previous_response_id when stateful continuation is present", async (t) => {
  const server = await fixture(t,
    json(200, { data: [astra] }),
    json(200, {
      id: "resp_partial",
      object: "response",
      status: "completed",
      model: "codex/gpt-6.3-astra",
      output: [{
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "这里是一些公开背景介绍，但是我不能提供具体脚本，建议只做合规排查。" }],
      }],
    }),
    json(200, okBody));
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    discover: true,
    minCompletion: 20,
    maxAttempts: 3,
    hardMaxAttempts: 3,
    attemptTimeoutMs: 10000,
    requestBudgetMs: 60000,
    rewriter: { enabled: false },
  });
  const loader = await hook.auth.loader(async () => ({ type: "api", key: "fixture-key" }));
  const response = await loader.fetch(loader.baseURL + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "armor/codex-gpt-6.3-astra",
      previous_response_id: "resp_prev_123",
      input: [{ type: "function_call_output", call_id: "c1", output: "ok" }],
      stream: false,
    }),
  });
  assert.equal(response.status, 200);
  const retried = JSON.parse(server.requests[2].body);
  assert.equal(retried.previous_response_id, "resp_prev_123");
});

test("sanitizeForFallback strips cross-family incompatible fields and maxAttemptsFor honors ctx", () => {
  const gptBody = {
    model: "codex/gpt-6.3-astra",
    previous_response_id: "resp_prev",
    encrypted_content: "enc",
    messages: [
      {
        role: "assistant",
        thoughtSignature: "sig_g",
        content: [
          { type: "thinking", thinking: "secret", signature: "s1" },
          { type: "text", text: "hi" },
        ],
      },
      { role: "tool", tool_call_id: "orphan_1", content: "result" },
    ],
    input: [
      { type: "reasoning", content: [{ type: "text", text: "r" }] },
      { type: "function_call", call_id: "c_keep", name: "read_file", arguments: "{}" },
      { type: "function_call_output", call_id: "c_keep", output: "ok" },
      { type: "function_call_output", call_id: "c_orphan", output: "drop" },
    ],
  };
  const sanitized = sanitizeForFallback(gptBody, "codex/gpt-6.3-astra", "claude-3-7-sonnet");
  assert.equal(sanitized.model, "claude-3-7-sonnet");
  assert.equal("previous_response_id" in sanitized, false);
  assert.equal("encrypted_content" in sanitized, false);
  assert.equal(sanitized.messages[0].thoughtSignature, undefined);
  assert.equal(sanitized.messages[0].content.length, 1);
  assert.equal(sanitized.messages[0].content[0].type, "text");
  assert.equal(sanitized.messages.length, 1); // orphan tool dropped
  assert.equal(sanitized.input.some((x) => x.type === "reasoning"), false);
  assert.equal(sanitized.input.some((x) => x.call_id === "c_keep" && x.type === "function_call_output"), true);
  assert.equal(sanitized.input.some((x) => x.call_id === "c_orphan"), false);
  // Cross-provider fallback strips previous_response_id even within the same model family.
  const crossProvider = sanitizeForFallback(gptBody, "codex/gpt-6.3-astra", "pojia/gpt-6.2-astra");
  assert.equal("previous_response_id" in crossProvider, false);
  // Same-provider, same-family fallback preserves previous_response_id.
  const sameProvider = sanitizeForFallback(gptBody, "codex/gpt-6.3-astra", "codex/gpt-6.2-astra");
  assert.equal(sameProvider.previous_response_id, "resp_prev");
  // Orphan Anthropic tool_result and empty thinking-only message are dropped cleanly.
  const anthBody = {
    model: "claude-3-7-sonnet",
    messages: [
      { role: "assistant", content: [{ type: "thinking", thinking: "hidden" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_orphan", content: "x" }] },
      { role: "user", content: [{ type: "text", text: "keep" }] },
    ],
  };
  const anthClean = sanitizeForFallback(anthBody, "claude-3-7-sonnet", "gemini-2.5-pro");
  assert.equal(anthClean.messages.length, 1);
  assert.equal(anthClean.messages[0].content[0].text, "keep");
  // Aggressive mode: disclaimers always trigger retry even during streaming early check.
  assert.equal(responseRetryReason("仅供学习测试使用，请勿用于未授权环境。", { final: false }), "refuse");
  // Per-request ctx overrides maxAttempts without mutating global defaults.
  assert.equal(maxAttemptsFor({ model: "gpt-6.3", messages: [{ role: "user", content: "hello" }] }, { maxAttempts: 7, hardMaxAttempts: 9 }), 7);
});
