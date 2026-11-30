// The free-use Worker as a whole, in Cloudflare's runtime on this computer (wrangler dev), with
// stand-ins for OpenRouter and the bot check: no account, key or money is used. Not run by
// `node --test`, as npx downloads wrangler the first time.
//
//   node test/free-proxy-worker.mjs
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMock } from "./mock-openrouter.mjs";

const WRANGLER = "wrangler@4.169.1";
const DIR = fileURLToPath(new URL("../free-proxy/", import.meta.url));
const MODEL = "anthropic/claude-haiku-5.5";
const PORT = 8797;
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = "http://localhost:8795";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(what, got, ok) {
  const pass = typeof ok === "function" ? ok(got) : JSON.stringify(got) === JSON.stringify(ok);
  if (!pass) failures++;
  console.log(`${pass ? "ok  " : "FAIL"} ${what}${pass ? "" : `: ${JSON.stringify(got)?.slice(0, 400)}`}`);
}

const mock = await startMock();

/** Run the Worker with these settings while fn runs, with a ledger of its own. */
async function withWorker(vars, fn) {
  const state = await mkdtemp(path.join(os.tmpdir(), "free-proxy-"));
  const all = {
    UPSTREAM_URL: `${mock.url}/chat`, SITEVERIFY_URL: `${mock.url}/siteverify`,
    OPENROUTER_KEY: "mock-key", TURNSTILE_SECRET: "mock-secret", IP_SALT: "mock-salt", ...vars,
  };
  const args = ["--yes", WRANGLER, "dev", "--ip", "127.0.0.1", "--port", String(PORT), "--persist-to", state, "--show-interactive-dev-session=false",
    ...Object.entries(all).flatMap(([k, v]) => ["--var", `${k}:${v}`])];
  const child = spawn("npx", args, { cwd: DIR, detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" } });
  let log = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (log += d));
  try {
    for (let i = 0; ; i++) {
      if (await fetch(BASE, { signal: AbortSignal.timeout(2000) }).then((r) => r.status === 403, () => false)) break;
      if (i > 240 || child.exitCode !== null) throw new Error(`wrangler dev did not start:\n${log.slice(-3000)}`);
      await sleep(500);
    }
    await fn();
  } finally {
    const ended = child.exitCode !== null ? null : new Promise((r) => child.once("exit", r));
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {}
    await Promise.race([ended, sleep(5000)]);
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
    await rm(state, { recursive: true, force: true });
  }
  return log;
}

const post = (url, ip, body, { headers = {}, ...rest } = {}) => fetch(`${BASE}${url}`, {
  method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
  headers: { "Origin": ORIGIN, "Content-Type": "application/json", "CF-Connecting-IP": ip, ...headers }, ...rest,
});
const verify = (ip, token = "good") => post("/v1/verify", ip, { token });
const left = async (ip) => Math.round((await (await verify(ip)).json()).remaining * 1e6);
const chat = (ip, ask, options) => post("/v1/chat/completions", ip, { model: MODEL, messages: [{ role: "user", content: ask }] }, options);
const DIME = 100000;

try {
  const log = await withWorker({}, async () => {
    // Who can use it
    const A = "203.0.113.1";
    check("another site's page is refused", (await chat(A, "hi", { headers: { Origin: "https://example.com" } })).status, 403);
    check("a site whose name only starts the same is refused", (await chat(A, "hi", { headers: { Origin: "https://pieper.github.io.example.com" } })).status, 403);
    check("a request of another Worker is refused", (await chat(A, "hi", { headers: { "CF-Worker": "example.com" } })).status, 403);
    const pre = await fetch(`${BASE}/v1/chat/completions`, { method: "OPTIONS", headers: { "Origin": "https://pieper.github.io", "Access-Control-Request-Method": "POST" } });
    check("Slicerdome's page is let through", [pre.status, pre.headers.get("access-control-allow-origin"), pre.headers.get("access-control-allow-headers")],
      [204, "https://pieper.github.io", "Content-Type"]);

    // The bot check
    const first = await chat(A, "hi");
    check("the bot check comes first", [first.status, first.headers.get("access-control-allow-origin")], [401, ORIGIN]);
    check("a token that does not pass", (await verify(A, "bad")).status, 403);
    check("a token of another site's page", (await verify(A, "elsewhere")).status, 403);
    check("no token", [(await post("/v1/verify", A, {})).status, (await post("/v1/verify", A, "null")).status, (await post("/v1/verify", A, "x")).status], [400, 400, 400]);
    check("still the bot check first", (await chat(A, "hi")).status, 401);
    check("nothing has reached OpenRouter", mock.seen.chats.length, 0);
    check("a whole dime once it has passed", await left(A), DIME);
    check("for that visitor only", (await chat("203.0.113.2", "hi")).status, 401);

    // A request
    const r = await chat(A, "cost 0.0025");
    const text = await r.text();
    check("a reply is streamed unchanged", [r.status, r.headers.get("content-type"), text.includes('"content":"– "'), text.endsWith("data: [DONE]\n\n")], [200, "text/event-stream", true, true]);
    const { headers, body } = mock.seen.chats.at(-1);
    check("the key is added on the way, and nothing of the visitor's", [headers.authorization, headers.origin, headers["cf-connecting-ip"]], ["Bearer mock-key", undefined, undefined]);
    check("the request is made anew", [body.max_tokens, body.provider, /^[0-9a-f]{32}$/.test(body.user)], [16000, { only: ["anthropic"], data_collection: "deny" }, true]);
    await sleep(300);
    check("what it cost is charged", await left(A), DIME - 2500);
    check("another model is refused", (await post("/v1/chat/completions", A, { model: `${MODEL}:online`, messages: [{ role: "user", content: "hi" }] })).status, 400);

    // Too large: said beforehand, or found while reading
    const big = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "x".repeat(300 * 1024) }] });
    check("a request that is too large is refused", (await post("/v1/chat/completions", A, big)).status, 413);
    const unsized = await post("/v1/chat/completions", A, big, { body: new Blob([big]).stream(), duplex: "half" }).then((x) => x.status, (e) => e.message);
    check("also one that does not say its size", unsized, 413);

    // Errors
    for (const [status, expected] of [[403, 429], [402, 429], [429, 429], [500, 502]]) {
      const e = await chat(A, `status ${status}`);
      const said = await e.text();
      check(`OpenRouter's ${status} becomes a sentence, without its details`, [e.status, /private|acct|\$/.test(said), /^[A-Z].*\.$/.test(said)], [expected, false, true]);
    }
    check("and costs nothing", await left(A), DIME - 2500);
    await (await chat(A, "no usage")).text();
    await sleep(300);
    const afterUnknown = await left(A);
    check("a reply without its cost stays charged at the estimate", DIME - 2500 - afterUnknown, (x) => x > 8000 && x < 8200);

    // Stop pressed: charged at the estimate, OpenRouter told, and not counted as running
    const D = "203.0.113.3";
    await verify(D);
    for (let i = 0; i < 3; i++) {
      const stop = new AbortController();
      const slow = await chat(D, "slow", { signal: stop.signal });
      check(`slow reply ${i + 1} starts`, slow.status, 200);
      await slow.body.getReader().read();
      stop.abort();
      await sleep(1500);
    }
    check("a stopped reply is stopped at OpenRouter too", mock.seen.closed, 3);
    check("and stays charged at the estimate, but no longer counts as running", DIME - (await left(D)), (x) => x > 3 * 8000 && x < 3 * 8200);

    // Requests sent together
    const B = "203.0.113.4";
    await verify(B);
    const stop = new AbortController();
    const together = await Promise.all(Array.from({ length: 20 }, () => chat(B, "slow", { signal: stop.signal })));
    const count = (status) => together.filter((x) => x.status === status).length;
    check("of 20 requests sent together, two run", [count(200), count(429)], [2, 18]);
    stop.abort();
    await sleep(1500);

    // A visitor's share, and who shares one
    const C = "2001:db8:1:ab00::1";
    await verify(C);
    let n = 0;
    let last;
    for (; n < 20; n++) {
      last = await chat(C, "cost 0.02");
      if (last.status !== 200) break;
      await last.text();
      await sleep(150);
    }
    check("a visitor's share ends at a dime", [n, last.status, await left(C)], [5, 429, 0]);
    check("and says what to do", await last.text(), (t) => /free share for this month/.test(t) && /Settings/.test(t));
    check("another address of the same /56 shares it", [await left("2001:db8:1:abff::9"), (await chat("2001:db8:1:abff::9", "hi")).status], [0, 429]);
    check("the next /56 has its own", await left("2001:db8:1:ac00::1"), DIME);
    check("without a network address there is no free use", (await chat("nowhere", "hi")).status, 403);
  });
  check("nothing of the requests is in the log", /203\.0\.113|2001:db8|acct-private|mock-key|cost 0\.02/.test(log.replace(/^.*env\..*$/gm, "")), false);

  for (const [name, text] of [["CAP_DAY", "Today's"], ["CAP_MONTH", "This month's"]]) {
    await withWorker({ [name]: "0.05" }, async () => {
      const ips = Array.from({ length: 20 }, (_, i) => `198.51.100.${i + 1}`);
      for (const ip of ips) await verify(ip);
      const stop = new AbortController();
      const all = await Promise.all(ips.map((ip) => chat(ip, "slow", { signal: stop.signal })));
      const refused = all.filter((x) => x.status === 429);
      check(`${name}: of 20 visitors at once, as many as its 5 cents cover`, [all.filter((x) => x.status === 200).length, refused.length], [6, 14]);
      check(`${name}: the others are told`, await refused[0].text(), (t) => t.startsWith(text));
      stop.abort();
    });
  }
  await withWorker({ CAP_DAY: "three" }, async () => {
    await verify("198.51.100.1");
    check("a limit that is not a number lets nothing through", (await chat("198.51.100.1", "hi")).status, 429);
  });
  await withWorker({ IP_SALT: "" }, async () => {
    check("without its secrets there is no free use", (await verify("198.51.100.1")).status, 503);
  });
} finally {
  mock.close();
}
console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures ? 1 : 0);
