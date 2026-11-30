/**
 * Free use of one cheap model for Slicerdome's visitors. This Cloudflare Worker holds an OpenRouter
 * key and passes the page's chat requests on with it, within limits for each visitor, for a day and
 * for a month (ledger.js). See README.md for the limits and how to set it up.
 *
 *   POST /v1/verify            {token}: the page's bot check (Turnstile) -> {remaining: US$}
 *   POST /v1/chat/completions  as OpenRouter's, streamed -> 401 when the bot check must come first
 *
 * What holds the spending, whatever happens here, is the limit on the OpenRouter key itself. The
 * limits here share the free use out, and end it with a sentence the visitor can act on: errors are
 * plain text, which the page shows as it is. What OpenRouter says of its own errors is not passed
 * on (it can name the account and its limits). Nothing of a request is kept or logged.
 *
 * Only pages of ALLOWED_ORIGINS, and of localhost, can use it. That stops other sites' pages, not
 * scripts, which can send any Origin: those meet the bot check and the limits.
 */

import { buildBody, costFromTail, dates, estimate, MAX_BYTES, Refused, visitorOf } from "./rules.js";

export { Ledger } from "./ledger.js";

const TAIL_BYTES = 16 * 1024; // how much of a reply's end is kept, to find what it cost
const OWN_KEY = "To go on, add your own key in Settings: with OpenRouter's sign-in button there it takes a minute.";
const REFUSED = {
  verify: [401, "Free use starts with a check that you are not a bot."],
  running: [429, "Two of your free requests are still running. Wait for one to finish, then send this again. (One that was cut off can count for up to five minutes.)"],
  visitor: [429, `You have used your free share for this month. ${OWN_KEY}`],
  day: [429, `Today's free use is all used up, for everyone. There is more after midnight UTC. ${OWN_KEY}`],
  month: [429, `This month's free use is all used up, for everyone. ${OWN_KEY}`],
};

const isLocal = (hostname) => hostname === "localhost" || hostname === "127.0.0.1";

/** The hostname of the page a request is from, or null when it may not use this. */
function pageHost(origin, env) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
  return isLocal(url.hostname) || allowed.includes(url.origin) ? url.hostname : null;
}

/** The body of a request, as JSON, and its size: refused when it is larger than max bytes, without reading the rest. */
async function readJson(request, max) {
  const tooLong = () => new Refused(413, "This chat has become too long for free use. Start a new one, or add your own key in Settings.");
  if (Number(request.headers.get("content-length")) > max) throw tooLong();
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > max) throw tooLong();
    chunks.push(chunk);
  }
  try {
    return JSON.parse(await new Blob(chunks).text());
  } catch {
    throw new Refused(400, "Free use: the request is not JSON.");
  }
}

async function verify(request, env, host, ip, visitor, ledger) {
  const { token } = (await readJson(request, 4096)) ?? {};
  if (typeof token !== "string" || !token) throw new Refused(400, "Free use: the bot check's token is missing.");
  const answer = await fetch(env.SITEVERIFY_URL, {
    method: "POST",
    body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token, remoteip: ip }),
  }).then((r) => r.json()).catch(() => null);
  if (!answer) throw new Refused(502, "The bot check could not be reached. Try again in a minute.");
  if (answer.success !== true || answer.hostname !== host) throw new Refused(403, "The bot check did not pass. Reload the page and try again.");
  return Response.json({ remaining: await ledger.verify(visitor) });
}

/** Pass a reply on as it arrives, then charge what it cost. When the visitor leaves, OpenRouter is told to stop, and the estimate stays charged. */
async function passOn(from, to, settle) {
  const reader = from.getReader();
  const writer = to.getWriter();
  const tail = [];
  let kept = 0;
  let cost = null;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      tail.push(value);
      kept += value.byteLength;
      while (kept - tail[0].byteLength >= TAIL_BYTES) kept -= tail.shift().byteLength;
      await writer.write(value);
    }
    await writer.close();
  } catch (e) {
    await Promise.allSettled([reader.cancel(e), writer.abort(e)]);
  } finally {
    cost = costFromTail(tail);
    await settle(cost);
  }
}

async function chat(request, env, ctx, visitor, ledger) {
  const json = await readJson(request, MAX_BYTES);
  const body = new TextEncoder().encode(JSON.stringify(buildBody(json, { model: env.MODEL, visitor })));
  const { id, refused } = await ledger.admit(visitor, estimate(body.byteLength));
  if (refused) throw new Refused(...REFUSED[refused]);

  let upstream = null;
  try {
    upstream = await fetch(env.UPSTREAM_URL, {
      method: "POST",
      headers: { "Authorization": `Bearer ${env.OPENROUTER_KEY}`, "Content-Type": "application/json", "X-Title": "Slicerdome" },
      body,
    });
  } catch {} // not reached
  if (!upstream?.ok || !upstream.body) {
    await ledger.settle(id, 0); // nothing was run
    const error = await upstream?.json().then((j) => j?.error, () => null);
    console.warn("OpenRouter answered", upstream?.status ?? "nothing");
    // The key's limit, or no credit left
    if (error?.metadata?.limit_source === "openrouter_key_limit" || upstream?.status === 402) throw new Refused(...REFUSED.month);
    if (upstream?.status === 429) throw new Refused(429, "The free model is busy. Try again in a minute.");
    throw new Refused(502, `The free model could not answer (${upstream?.status ?? "OpenRouter was not reached"}). Try again in a minute.`);
  }
  const { readable, writable } = new TransformStream();
  ctx.waitUntil(passOn(upstream.body, writable, (cost) => ledger.settle(id, cost)));
  return new Response(readable, { headers: { "Content-Type": "text/event-stream" } });
}

async function answer(request, env, ctx, host) {
  const path = new URL(request.url).pathname;
  if (request.method !== "POST" || !["/v1/verify", "/v1/chat/completions"].includes(path)) throw new Refused(404, "Not found.");
  // Without all of these there is no free use (an empty salt would let the hashes be undone)
  if (!env.OPENROUTER_KEY || !env.TURNSTILE_SECRET || !env.IP_SALT || !env.MODEL) throw new Refused(503, "Free use is not set up.");
  const ip = request.headers.get("CF-Connecting-IP"); // set by Cloudflare
  const visitor = await visitorOf(ip, dates(Date.now()).month, env.IP_SALT);
  if (!visitor) throw new Refused(403, "Free use: your network address is not known.");
  const ledger = env.LEDGER.get(env.LEDGER.idFromName("ledger"));
  return path === "/v1/verify" ? verify(request, env, host, ip, visitor, ledger) : chat(request, env, ctx, visitor, ledger);
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin");
    const host = pageHost(origin, env);
    // Requests of other Workers (which say so) all come from one address
    if (!host || request.headers.has("CF-Worker")) return new Response("Free use is for Slicerdome's page only.", { status: 403 });
    const headers = { "Access-Control-Allow-Origin": origin, "Vary": "Origin", "Cache-Control": "no-store" };
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { ...headers, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "7200" },
      });
    }
    const work = answer(request, env, ctx, host).catch((e) => {
      if (e instanceof Refused) return new Response(e.message, { status: e.status });
      console.error("failed:", e?.name); // not its message, which can quote the request
      return new Response("Free use has a problem. Try again later.", { status: 500 });
    });
    ctx.waitUntil(work); // what was charged is settled even if the visitor leaves before the reply starts
    const response = await work;
    const out = new Response(response.body, response);
    for (const [name, value] of Object.entries(headers)) out.headers.set(name, value);
    return out;
  },
};
