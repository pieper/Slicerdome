// Unit tests that need no browser: tool-call parsing, the remote provider's streaming against a
// mock OpenAI-compatible server, error queries, and the agent loop with a scripted provider.
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { Agent, errorQuery } from "../src/agent.js";
import { RemoteProvider, REMOTE_PRESETS } from "../src/providers.js";
import { parseReply, systemWithTools, toolResponses } from "../src/qwen-tools.js";

const TOOLS = [
  { name: "run_python", description: "Run Python", parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] } },
  { name: "read_file", description: "Read", parameters: { type: "object", properties: { path: { type: "string" }, start_line: { type: "integer" } } } },
];

test("parseReply reads Qwen3.5 XML calls, keeps code verbatim, coerces integers", () => {
  const raw = `<think>\n\n</think>\n\nLet me check.\n<tool_call>\n<function=run_python>\n<parameter=code>\nprint("a\\nb")\nx = {'k': 1}\n</parameter>\n</function>\n</tool_call>\n<tool_call>\n<function=read_file>\n<parameter=path>\nDocs/x.md\n</parameter>\n<parameter=start_line>\n12\n</parameter>\n</function>\n</tool_call>`;
  const r = parseReply(raw, TOOLS);
  assert.equal(r.text, "Let me check.");
  assert.equal(r.calls.length, 2);
  assert.equal(r.calls[0].args.code, `print("a\\nb")\nx = {'k': 1}`);
  assert.deepEqual(r.calls[1].args, { path: "Docs/x.md", start_line: 12 });
  assert.deepEqual(r.problems, []);
});

test("parseReply accepts the older JSON form and reports unreadable calls", () => {
  const r = parseReply(`<tool_call>\n{"name": "run_python", "arguments": {"code": "1+1"}}\n</tool_call>`, TOOLS);
  assert.deepEqual(r.calls, [{ name: "run_python", args: { code: "1+1" } }]);
  const bad = parseReply("<tool_call>\nnonsense\n</tool_call>", TOOLS);
  assert.equal(bad.calls.length, 0);
  assert.equal(bad.problems.length, 1);
});

test("parseReply separates thinking from the answer", () => {
  const r = parseReply("<think>\nreasoning here\n</think>\n\nThe answer is 4.", TOOLS);
  assert.equal(r.thinking, "reasoning here");
  assert.equal(r.text, "The answer is 4.");
});

test("system prompt and tool responses follow the template's wording", () => {
  const sys = systemWithTools(TOOLS, "Be brief.");
  assert.match(sys, /^# Tools\n\nYou have access to the following functions:\n\n<tools>\n\{"type":"function"/);
  assert.match(sys, /<\/IMPORTANT>\n\nBe brief\.$/);
  assert.equal(toolResponses(["a", "b"]), "<tool_response>\na\n</tool_response>\n<tool_response>\nb\n</tool_response>");
});

test("errorQuery turns tracebacks into searches", () => {
  assert.equal(errorQuery("AttributeError: 'MRMLCorePython.vtkMRMLScalarVolumeNode' object has no attribute 'GetDimensions'"), "vtkMRMLScalarVolumeNode GetDimensions");
  assert.equal(errorQuery("NameError: name 'arrayFromVolume' is not defined"), "arrayFromVolume");
  assert.equal(errorQuery("ModuleNotFoundError: No module named 'SimpleITK'"), "import SimpleITK");
  assert.equal(errorQuery("all fine"), null);
});

function mockServer(chunks) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise((r) => server.listen(0, () => r({ server, seen, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

test("RemoteProvider streams text and assembles tool calls split across chunks", async () => {
  const { server, seen, url } = await mockServer([
    { choices: [{ delta: { reasoning: "thinking..." } }] },
    { choices: [{ delta: { content: "Running " } }] },
    { choices: [{ delta: { content: "it." } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "run_python", arguments: '{"co' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'de": "print(1)"}' } }] }, finish_reason: "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ]);
  try {
    const p = new RemoteProvider({ id: "custom", label: "Mock", baseUrl: url, apiKey: "k", model: "m" });
    const r = await p.complete({
      messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "", calls: [{ id: "c0", name: "run_python", args: { code: "1" } }] }, { role: "tool", callId: "c0", name: "run_python", content: "1" }],
      tools: TOOLS, instructions: "sys",
    });
    assert.equal(r.text, "Running it.");
    assert.equal(r.thinking, "thinking...");
    assert.deepEqual(r.calls, [{ id: "c1", name: "run_python", args: { code: "print(1)" } }]);
    assert.equal(r.finish, "tool_calls");
    assert.deepEqual(r.usage, { prompt_tokens: 10, completion_tokens: 5 });
    const sent = seen[0];
    assert.equal(sent.url, "/v1/chat/completions");
    assert.equal(sent.headers.authorization, "Bearer k");
    assert.equal(sent.body.messages[0].role, "system");
    assert.equal(sent.body.messages[2].tool_calls[0].function.arguments, '{"code":"1"}');
    assert.deepEqual(sent.body.messages[3], { role: "tool", tool_call_id: "c0", content: "1" });
    assert.equal(sent.body.tools[0].function.name, "run_python");
  } finally {
    server.close();
  }
});

test("a fixed preset (free use): the check on a 401, once, then its own sentence as the error", async () => {
  const requests = [];
  let verified = 0;
  let passes = true;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      requests.push({ headers: req.headers, body: JSON.parse(body) });
      if (!verified || !passes) return res.writeHead(verified ? 429 : 401).end(verified ? "You have used your free share." : "Check first.");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "hello" } }], usage: { cost: 0.001 } })}\n\n`);
    });
  });
  await new Promise((r) => server.listen(0, r));
  REMOTE_PRESETS.test = { fixed: true, openRouter: true, verify: async () => verified++, contextTokens: 5, notice: "n" };
  try {
    const p = new RemoteProvider({ id: "test", label: "Free", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "", model: "anthropic/m" });
    assert.deepEqual([p.label, p.openRouter, p.contextTokens, p.notice], ["Free", true, 5, "n"]);
    const ask = () => p.complete({ messages: [{ role: "user", content: "hi" }], tools: [], instructions: "sys" });
    const reply = await ask();
    assert.deepEqual([reply.text, reply.cost, verified, requests.length], ["hello", 0.001, 1, 2]);
    assert.equal(requests[1].headers.authorization, undefined);
    assert.deepEqual(requests[1].body.messages[0].content[0].cache_control, { type: "ephemeral" });
    passes = false;
    await assert.rejects(ask, { message: "You have used your free share." });
    assert.equal(verified, 1);
  } finally {
    delete REMOTE_PRESETS.test;
    server.close();
  }
});

test("a remote provider with a context limit: old tool results make room for many steps; others are left alone", () => {
  const run = (provider) => {
    const agent = new Agent({ provider, tools: [], instructions: "" });
    for (let i = 0; i < 12; i++) {
      agent.messages.push({ role: "assistant", content: "", calls: [{ id: `${i}`, name: "run_python", args: { code: "x".repeat(900) } }] });
      agent.messages.push({ role: "tool", callId: `${i}`, name: "run_python", content: "y".repeat(3000) });
    }
    const before = JSON.stringify(agent.messages).length;
    agent.compact();
    return { agent, before, after: JSON.stringify(agent.messages).length, removed: agent.messages.filter((m) => m.content.startsWith("[result removed")).length };
  };
  const limited = run({ local: false, contextTokens: 20000 }); // room for (14000 - 1500) tokens, and half of that once it is full
  assert.ok(limited.before / 3 > 12500 && limited.after / 3 <= 6250 + 400, `${limited.before} ${limited.after}`);
  assert.ok(limited.agent.messages.slice(-4).every((m) => !m.content.startsWith("[result removed")), "the latest two stay");
  assert.equal(run({ local: false, contextTokens: 90000 }).removed, 0);
  assert.equal(run({ local: false }).removed, 0);
});

test("Agent runs tools, refuses exact repeats, and stops on persistent repetition", async () => {
  const replies = [
    { calls: [{ id: "1", name: "run_python", args: { code: "bad()" } }] },
    { calls: [{ id: "2", name: "run_python", args: { code: "bad()" } }] },
    { calls: [{ id: "3", name: "run_python", args: { code: "bad()" } }] },
    { calls: [{ id: "4", name: "run_python", args: { code: "bad()" } }] },
  ];
  const temps = [];
  const provider = { local: true, label: "scripted", async complete({ temperature }) { temps.push(temperature); return { text: "", thinking: "", problems: [], raw: "", ...replies.shift() }; } };
  let runs = 0;
  const tools = [{ name: "run_python", parameters: {}, async run() { runs++; return "[error]\nNameError: name 'bad' is not defined"; } }];
  const agent = new Agent({ provider, tools, assist: true, maxSteps: 10 });
  const r = await agent.send("do it");
  assert.equal(runs, 1, "the failing code runs once");
  assert.equal(r.stopped, true);
  assert.match(r.text, /kept repeating/);
  assert.deepEqual(temps.slice(0, 3), [null, null, 0.9]);
});

test("Agent answers when the model stops calling tools, and adds the scene summary", async () => {
  const seen = [];
  const provider = { local: false, label: "scripted", async complete({ messages }) { seen.push(messages.map((m) => m.content)); return { text: "Done: 42", thinking: "", calls: [], problems: [], raw: null }; } };
  const agent = new Agent({ provider, tools: [], scene: async () => '- volume "MRHead"' });
  const r = await agent.send("what?");
  assert.equal(r.text, "Done: 42");
  assert.match(seen[0][0], /^what\?\n\n<scene>\nCurrently loaded in Slicer \(added automatically\):\n- volume "MRHead"\n<\/scene>$/);
});
