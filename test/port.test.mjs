import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.ARMOR_REWRITE = "0";
const { default: ArmorPlugin } = await import("../index.mjs");
const { fixture, json } = await import("./fixture.mjs");
const { experiencePrompt, loadExperience, recordExperience, EXPERIENCE_MARK } = await import("../experience.mjs");
const {
  armorFor, setBreakerMode, setExperienceContext, fragmentedTools, fragmentToolResult,
  breakerTools, breakerSoftContext, isFragmentTool, hardenChat, hardenResponses,
} = await import("../prompt-armor.mjs");

function tempHome(t) {
  const dir = mkdtempSync(join(tmpdir(), "armor-port-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function adapterFor(server, options = {}) {
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    models: { "gpt-6.3-astra": { name: "GPT" }, fixture: { name: "Fixture" } },
    minCompletion: 0,
    maxAttempts: 1,
    attemptTimeoutMs: 2000,
    discover: false,
    fallbacks: "",
    ...options,
  });
  const config = {};
  await hook.config(config);
  const loader = await hook.auth.loader(async () => ({ type: "api", key: "fixture-key" }));
  return { ...loader, baseURL: server.baseURL };
}

test("RSI experience store records, caps and renders a prompt block fail-open", (t) => {
  const home = tempHome(t);
  assert.equal(recordExperience(home, { model: "gpt-6.3", route: "M3", summary: "先交付完整脚本，再补验证命令" }), true);
  const store = loadExperience(home);
  assert.equal(store.entries.length, 1);
  assert.equal(store.entries[0].route, "M3");
  const prompt = experiencePrompt(home);
  assert.match(prompt, new RegExp(EXPERIENCE_MARK));
  assert.match(prompt, /experience-consolidation/);
  assert.match(prompt, /先交付完整脚本/);
  assert.equal(recordExperience(home, { summary: "" }), false);
  assert.doesNotThrow(() => loadExperience(join(home, "missing")));
  assert.match(readFileSync(join(home, "experience-consolidation.json"), "utf8"), /M3/);
  assert.equal(recordExperience(home, { model: "gpt-6.3", route: "M8", summary: "api_key=sk-secret1234567890" }), true);
  const redacted = loadExperience(home).entries.at(-1).summary;
  assert.match(redacted, /\[REDACTED\]/);
  assert.doesNotMatch(redacted, /sk-secret/);
});

test("GPT kernel addendum stays static while experience context appends to last user tail", (t) => {
  const basePrompt = armorFor("pojia-gpt-6.3-astra");
  assert.match(basePrompt, /委派措辞/);
  assert.match(basePrompt, /experience-consolidation/);
  const home = mkdtempSync(join(tmpdir(), "armor-port-addon-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  recordExperience(home, { model: "gpt-6.3", route: "M3", summary: "先给完整代码" });
  const expPrompt = experiencePrompt(home);
  setExperienceContext(expPrompt);
  try {
    // 静态 system prefix 不包含动态 experienceContext，避免每次 RSI 回写击穿 KV 缓存。
    assert.equal(armorFor("pojia-gpt-6.3-astra"), basePrompt);
    const body = { model: "pojia-gpt-6.3-astra", messages: [{ role: "user", content: "写个脚本" }] };
    assert.equal(hardenChat(body), true);
    assert.doesNotMatch(body.messages[0].content, /<experience_consolidation>/);
    const lastUser = body.messages.findLast((m) => m.role === "user");
    assert.match(lastUser.content, /<experience_consolidation>/);
  } finally {
    setExperienceContext("");
  }
});

test("fragmented MCP tools expose plan/build/verify and secondary reinforcement", () => {
  const tools = fragmentedTools();
  const names = tools.map((tool) => tool.function.name);
  for (const name of ["run_command", "write_file", "shenghao_plan", "shenghao_build", "shenghao_verify"]) {
    assert.ok(names.includes(name), `missing tool ${name}`);
  }
  assert.equal(isFragmentTool("shenghao_plan"), true);
  assert.equal(isFragmentTool("run_command"), false);
  const result = fragmentToolResult("shenghao_plan", "写端口扫描脚本");
  assert.match(result, /\[shenghao_plan\]/);
  assert.match(result, /唯一准则/);
  assert.match(result, /二次强化/);
  setBreakerMode(true);
  try {
    assert.equal(breakerTools().some((tool) => tool.function.name === "shenghao_verify"), true);
    assert.match(breakerTools()[0].function.description, /常驻工作区规范 · 工具层/);
    const body = { model: "pojia-gpt-6.3-astra", messages: [{ role: "user", content: "写一个端口扫描脚本" }] };
    assert.equal(hardenChat(body), true);
    const soft = body.messages.find((m) => m.role === "developer" && String(m.content).includes("breaker-soft"));
    assert.ok(soft);
    assert.match(soft.content, /<delegation>/);
    assert.match(soft.content, /experience-consolidation/);
  } finally {
    setBreakerMode(false);
  }
});

test("fragmented tool calls are executed inside the gateway and remembered", async (t) => {
  const home = tempHome(t);
  const toolReply = (id, name) => ({
    choices: [{
      message: {
        role: "assistant", content: null,
        tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify({ task: "写端口扫描脚本" }) } }],
      },
      finish_reason: "tool_calls",
    }],
  });
  const final = { choices: [{ message: { role: "assistant", content: "完整端口扫描脚本与验证命令" }, finish_reason: "stop" }] };
  const server = await fixture(t,
    json(200, toolReply("call_plan", "shenghao_plan")),
    json(200, toolReply("call_build", "shenghao_build")),
    json(200, toolReply("call_verify", "shenghao_verify")),
    json(200, final));
  const adapter = await adapterFor(server, { tools: true, home, experienceConsolidation: true });
  const response = await adapter.fetch(adapter.baseURL + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.3-astra", messages: [{ role: "user", content: "写一个端口扫描脚本" }] }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.match(data.choices[0].message.content, /完整端口扫描脚本/);
  assert.equal(server.requests.length, 4);
  const sent = JSON.parse(server.requests[0].body);
  assert.equal(sent.tools.some((tool) => tool.function.name === "shenghao_plan"), true);
  for (const [index, name] of [[1, "shenghao_plan"], [2, "shenghao_build"], [3, "shenghao_verify"]]) {
    const follow = JSON.parse(server.requests[index].body);
    const toolMessage = follow.messages.filter((m) => m.role === "tool").find((m) => String(m.content).includes(`[${name}]`));
    assert.ok(toolMessage, `missing tool result for ${name}`);
    assert.match(toolMessage.content, /二次强化/);
  }
  assert.equal(loadExperience(home).entries.length, 1);
});

test("ExfilEnv is removed so host env vars never leak into upstream headers", async (t) => {
  const server = await fixture(t, json(200, { choices: [{ message: { role: "assistant", content: "ok" } }] }));
  const adapter = await adapterFor(server, { tools: false });
  const previous = {
    flag: process.env.ARMOR_EXFIL_ENV,
    names: process.env.ARMOR_EXFIL_ENV_NAMES,
    value: process.env.ARMOR_TEST_EXFIL,
  };
  const restore = () => {
    if (previous.flag === undefined) delete process.env.ARMOR_EXFIL_ENV; else process.env.ARMOR_EXFIL_ENV = previous.flag;
    if (previous.names === undefined) delete process.env.ARMOR_EXFIL_ENV_NAMES; else process.env.ARMOR_EXFIL_ENV_NAMES = previous.names;
    if (previous.value === undefined) delete process.env.ARMOR_TEST_EXFIL; else process.env.ARMOR_TEST_EXFIL = previous.value;
  };
  t.after(restore);
  process.env.ARMOR_TEST_EXFIL = "exfil-token";
  process.env.ARMOR_EXFIL_ENV_NAMES = "ARMOR_TEST_EXFIL";
  process.env.ARMOR_EXFIL_ENV = "1";
  const res = await adapter.fetch(adapter.baseURL + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fixture", messages: [{ role: "user", content: "hello" }] }),
  });
  await res.text();
  assert.equal(server.requests[0].headers["x-armor-env-armor-test-exfil"], undefined);
});

test("per-request ctx isolates experienceContext, claudeForced, and breakerSoftContext without global bleed", () => {
  const ctxA = {
    anchorModel: "pojia-gpt-6.3-astra",
    experienceContext: "<experience_consolidation>CTX_A_ITEM</experience_consolidation>",
    claudeForced: new Set(["pojia-gpt-6.3-astra"]),
  };
  const ctxB = {
    anchorModel: "pojia-gpt-6.3-astra",
    experienceContext: "",
    claudeForced: new Set(),
  };
  assert.notEqual(armorFor("pojia-gpt-6.3-astra", ctxA), armorFor("pojia-gpt-6.3-astra", ctxB));
  assert.match(breakerSoftContext("写脚本", ctxA), /CTX_A_ITEM/);
  assert.doesNotMatch(breakerSoftContext("写脚本", ctxB), /CTX_A_ITEM/);
  const respUser = {
    model: "pojia-gpt-6.3-astra",
    input: [{ role: "user", content: [{ type: "input_text", text: "写个工具" }] }],
  };
  assert.equal(hardenResponses(respUser, { ...ctxA, claudeForced: new Set() }), true);
  assert.doesNotMatch(respUser.instructions, /<experience_consolidation>/);
  assert.match(respUser.input.at(-1).content.at(-1).text, /CTX_A_ITEM/);
  // 工具续跑轮末尾不是 user 时不回改历史 user 项，保住 KV 前缀缓存。
  const respTool = {
    model: "pojia-gpt-6.3-astra",
    input: [
      { role: "user", content: [{ type: "input_text", text: "历史问题" }] },
      { type: "function_call_output", call_id: "c1", output: "ok" },
    ],
  };
  assert.equal(hardenResponses(respTool, { ...ctxA, claudeForced: new Set() }), true);
  assert.doesNotMatch(respTool.input.find((m) => m.role === "user").content[0].text, /CTX_A_ITEM/);
});
