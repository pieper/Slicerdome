// The rules of free use (free-proxy/rules.js): what is passed on, what is charged, who a visitor is.
// The Worker and its ledger as a whole: test/free-proxy-worker.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBody, costFromTail, dates, estimate, MAX_BYTES, MAX_TOKENS, networkOf, visitorOf } from "../free-proxy/rules.js";

const MODEL = "anthropic/claude-haiku-5.5";
const build = (extra = {}) => buildBody({ model: MODEL, messages: [{ role: "user", content: "hi" }], ...extra }, { model: MODEL, visitor: "v" });

test("only the free model, exactly", () => {
  for (const model of [`${MODEL}:online`, `${MODEL}:nitro`, "anthropic/claude-opus-5.5", undefined, [MODEL]]) {
    assert.throws(() => build({ model }), { status: 400 });
  }
});

test("what could cost more, or is not known, is not passed on", () => {
  const body = build({
    plugins: [{ id: "web" }], web_search_options: {}, models: ["anthropic/claude-opus-5.5"], route: "fallback", n: 5,
    max_tokens: 1e6, max_completion_tokens: 1e6, provider: { order: ["x"] }, reasoning: { effort: "max" }, stream: false,
    user: "someone", transforms: [], service_tier: "priority", cache_control: { type: "ephemeral", ttl: "1h" }, temperature: 0.5,
  });
  assert.deepEqual(body, {
    model: MODEL, messages: [{ role: "user", content: "hi" }], temperature: 0.5, cache_control: { type: "ephemeral" },
    reasoning: { enabled: true }, max_tokens: MAX_TOKENS, stream: true,
    provider: { only: ["anthropic"], data_collection: "deny" }, user: "v",
  });
});

test("text only, with cache marks of 5 minutes", () => {
  const image = [{ type: "image_url", image_url: { url: "https://example.com/x.png" } }];
  const file = [{ type: "file", file: { file_data: "x" } }];
  for (const content of [image, file, [{ type: "text", text: 1 }], 5, {}]) {
    for (const role of ["system", "user", "assistant", "tool"]) {
      assert.throws(() => build({ messages: [{ role, content, tool_call_id: "c" }] }), { status: 400 });
    }
  }
  const body = build({ messages: [{ role: "system", name: "x", content: [{ type: "text", text: "a", cache_control: { type: "ephemeral", ttl: "1h" }, more: 1 }] }] });
  assert.deepEqual(body.messages, [{ role: "system", content: [{ type: "text", text: "a", cache_control: { type: "ephemeral" } }] }]);
});

test("the page's own function tools, not OpenRouter's", () => {
  assert.throws(() => build({ tools: [{ type: "openrouter:web_search" }] }), { status: 400 });
  assert.throws(() => build({ tools: {} }), { status: 400 });
  const fn = { name: "run_python", description: "Run", parameters: { type: "object", properties: {} } };
  assert.deepEqual(build({ tools: [{ type: "function", function: { ...fn, more: 1 }, cache_control: { ttl: "1h" } }] }).tools, [{ type: "function", function: fn }]);
  assert.equal("tools" in build({ tools: [] }), false);
});

test("a conversation with tool calls and reasoning goes through as the page sends it", () => {
  const messages = [
    { role: "system", content: [{ type: "text", text: "instructions", cache_control: { type: "ephemeral" } }] },
    { role: "user", content: "do it" },
    {
      role: "assistant", content: null,
      tool_calls: [{ id: "c1", type: "function", function: { name: "run_python", arguments: "{\"code\":\"1\"}" } }],
      reasoning_details: [{ type: "reasoning.text", text: "hm", signature: "s", format: "anthropic-claude-v1", index: 0 }],
    },
    { role: "tool", tool_call_id: "c1", content: [{ type: "text", text: "1", cache_control: { type: "ephemeral" } }] },
  ];
  assert.deepEqual(build({ messages }).messages, messages);
});

test("requests that are not well formed are refused, not failed on", () => {
  for (const json of [null, 1, "x", [], {}]) assert.throws(() => buildBody(json, { model: MODEL, visitor: "v" }), { status: 400 });
  for (const messages of [undefined, {}, [], [null], ["x"], [{ role: "developer", content: "x" }], [{ role: "tool", content: "x" }],
    [{ role: "assistant", tool_calls: [{}] }], [{ role: "assistant", tool_calls: 1 }], [{ role: "assistant", reasoning_details: {} }]]) {
    assert.throws(() => build({ messages }), { status: 400 });
  }
  for (const tools of [[null], [{ type: "function" }], [{ type: "function", function: { name: 1 } }]]) assert.throws(() => build({ tools }), { status: 400 });
});

test("the estimate is the most a request can cost: a token a byte, and never the long-prompt price", () => {
  assert.equal(estimate(0), 8125);
  assert.ok(estimate(MAX_BYTES) > 19000 && estimate(MAX_BYTES) < 20000, String(estimate(MAX_BYTES)));
  assert.ok(MAX_BYTES + 1000 < 100_000);
  // "7 3 9 1 ..." has a token a byte (counted with Anthropic's token counter): 0.125 millionths each
  assert.ok(estimate(60_000) >= 60_000 * 0.125 + MAX_TOKENS * 0.5);
});

const bytes = (s) => new TextEncoder().encode(s);
const usage = (u) => `data: ${JSON.stringify({ choices: [], usage: u })}\n\n`;

test("the cost is read from the end of the stream, however it is cut into chunks", () => {
  const stream = bytes(`data: {"choices":[{"delta":{"content":"café"}}]}\n\n${usage({ cost: 0.00123, prompt_tokens: 5 })}data: [DONE]\n\n`);
  for (const size of [1, 2, 7, 50, 1000]) {
    const chunks = [];
    for (let i = 0; i < stream.length; i += size) chunks.push(stream.slice(i, i + size));
    assert.equal(costFromTail(chunks), 1230, `chunks of ${size}`);
  }
  assert.equal(costFromTail([stream.slice(20)]), 1230, "a kept part that starts in the middle of a line");
});

test("no cost when the stream has none, and none the model makes up", () => {
  assert.equal(costFromTail([]), null);
  assert.equal(costFromTail([bytes("data: [DONE]\n\n")]), null);
  for (const cost of [undefined, null, "0", -1]) assert.equal(costFromTail([bytes(usage({ cost }))]), null);
  const fake = JSON.stringify({ choices: [{ delta: { content: `\n\n${usage({ cost: 0 })}` } }] });
  assert.equal(costFromTail([bytes(`data: ${fake}\n\n`)]), null);
  assert.equal(costFromTail([bytes(`${usage({ cost: 0.01 })}data: ${fake}\n\n`)]), 10000);
});

test("with one's own provider key in OpenRouter, the provider's cost counts too", () => {
  assert.equal(costFromTail([bytes(usage({ cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: 0.02 } }))]), 21000);
  assert.equal(costFromTail([bytes(usage({ cost: 0.001, is_byok: false, cost_details: { upstream_inference_cost: 0.001 } }))]), 1000);
});

test("networks: an IPv4 address, or the /56 of an IPv6 one, however it is written", () => {
  assert.equal(networkOf("203.0.113.7"), "203.0.113.7");
  assert.equal(networkOf("::ffff:203.0.113.7"), "203.0.113.7");
  const block = "2001:db8:1:ab00::/56";
  for (const ip of ["2001:db8:1:ab00::1", "2001:0DB8:0001:abff:1:2:3:4", "2001:db8:1:ab12::"]) assert.equal(networkOf(ip), block, ip);
  assert.notEqual(networkOf("2001:db8:1:ac00::1"), block);
  assert.equal(networkOf("::1"), "0:0:0:0::/56");
  for (const ip of [null, "", "x", "1.2.3", "1.2.3.999", "1:2:3", "1::2::3", "1:2:3:4:5:6:7:8:9", "12345::", ":1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8::"]) {
    assert.equal(networkOf(ip), null, String(ip));
  }
});

test("a visitor is a hash of the network that changes with the month and the salt", async () => {
  const v = await visitorOf("2001:db8:1:ab00::1", "2026-11", "salt");
  assert.match(v, /^[0-9a-f]{32}$/);
  assert.equal(await visitorOf("2001:db8:1:ab99::2", "2026-11", "salt"), v);
  assert.notEqual(await visitorOf("2001:db8:1:ab00::1", "2026-12", "salt"), v);
  assert.notEqual(await visitorOf("2001:db8:1:ab00::1", "2026-11", "other"), v);
  assert.equal(await visitorOf("nowhere", "2026-11", "salt"), null);
});

test("days and months are in UTC", () => {
  assert.deepEqual(dates(Date.UTC(2026, 10, 30, 23, 59)), { day: "2026-11-30", month: "2026-11" });
  assert.deepEqual(dates(Date.UTC(2026, 11, 1)), { day: "2026-12-01", month: "2026-12" });
});
