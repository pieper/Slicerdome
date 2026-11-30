// The rules of free use, as plain functions (test/free-proxy.test.mjs): what is passed on to
// OpenRouter, the most a request is expected to cost, what it did cost, and who a visitor is.

/**
 * Largest request, in bytes. A token is at least a byte ("7 3 9 1" is one a byte), so a request has
 * under 100,000 tokens whatever is in it: from there Haiku costs five times as much.
 */
export const MAX_BYTES = 90 * 1024;
/** Tokens a request can have beyond its bytes: what the provider adds for tools (measured: 324). */
const EXTRA_TOKENS = 1000;
/** Longest reply, in tokens, its reasoning included. */
export const MAX_TOKENS = 16000;
/** US$ per million tokens (so millionths of a dollar per token) of Claude Haiku 5.5: input at its dearest, when it is written to the cache. */
const PRICE = { input: 0.125, output: 0.5 };

/** A request that is not passed on: the HTTP status, and a sentence for the visitor. */
export class Refused extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const refuse = (message) => {
  throw new Refused(400, message);
};

const isObject = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const string = (x, what) => (typeof x === "string" ? x : refuse(`Free use: ${what} must be text.`));
const list = (x, what) => (Array.isArray(x) ? x : refuse(`Free use: ${what} must be a list.`));
// Only the 5-minute cache: writing to the 1-hour one costs more
const cacheMark = (x) => (x?.cache_control ? { cache_control: { type: "ephemeral" } } : {});

function content(x) {
  if (x == null || typeof x === "string") return x ?? null;
  return list(x, "a message").map((part) => {
    if (part?.type !== "text") refuse("Free use is for text only, not images or files.");
    return { type: "text", text: string(part.text, "a message"), ...cacheMark(part) };
  });
}

/** The model's reasoning, sent back to it after a tool's result: these fields, where they are plain values. */
function reasoningDetail(x) {
  const out = {};
  for (const k of ["type", "text", "summary", "data", "signature", "format", "id", "index"]) {
    if (["string", "number"].includes(typeof x?.[k])) out[k] = x[k];
  }
  return out;
}

function message(m) {
  switch (m?.role) {
    case "system":
    case "user":
      return { role: m.role, content: content(m.content) };
    case "assistant": {
      const out = { role: m.role, content: content(m.content) };
      if (m.tool_calls) {
        out.tool_calls = list(m.tool_calls, "tool_calls").map((c) => ({
          id: string(c?.id, "a tool call's id"), type: "function",
          function: { name: string(c.function?.name, "a tool's name"), arguments: string(c.function.arguments, "a tool's arguments") },
        }));
      }
      if (m.reasoning_details) out.reasoning_details = list(m.reasoning_details, "reasoning_details").map(reasoningDetail);
      else if (m.reasoning) out.reasoning = string(m.reasoning, "reasoning");
      return out;
    }
    case "tool":
      return { role: m.role, tool_call_id: string(m.tool_call_id, "a tool call's id"), content: content(m.content) };
    default:
      return refuse("Free use: a message has an unknown role.");
  }
}

function tool(t) {
  // OpenRouter has tools of its own (web search, ...) that cost extra: only the page's functions
  if (t?.type !== "function") refuse("Free use: only the page's own tools can be used.");
  const { name, description, parameters } = t.function ?? {};
  return {
    type: "function",
    function: {
      name: string(name, "a tool's name"),
      ...(description == null ? {} : { description: string(description, "a tool's description") }),
      ...(isObject(parameters) ? { parameters } : {}),
    },
  };
}

/**
 * The request for OpenRouter, made anew from the page's: only what is named here is passed on, so
 * nothing else the page (or anyone else) asks for - plugins, other models to fall back to,
 * providers, longer replies - gets there.
 */
export function buildBody(json, { model, visitor }) {
  if (!isObject(json)) refuse("Free use: the request is not a JSON object.");
  if (json.model !== model) refuse(`Free use is for ${model} only.`);
  const messages = list(json.messages, "messages").map(message);
  if (!messages.length) refuse("Free use: there are no messages.");
  const tools = list(json.tools ?? [], "tools").map(tool);
  return {
    model,
    messages,
    ...(tools.length ? { tools } : {}),
    ...(typeof json.temperature === "number" ? { temperature: json.temperature } : {}),
    ...cacheMark(json),
    reasoning: { enabled: true },
    max_tokens: MAX_TOKENS,
    stream: true,
    // Anthropic itself, as the page's notice says, and so always at its price
    provider: { only: ["anthropic"], data_collection: "deny" },
    user: visitor,
  };
}

/**
 * What to charge a request of so many bytes before it is sent, in millionths of a dollar. It is the
 * most the request can cost: a token for every byte, all of them new to the cache, and the longest
 * reply. So what the ledger has charged is never less than what was spent, also for replies that
 * are stopped. Ordinary text has about three bytes a token; what it did cost is charged when the
 * reply ends.
 */
export function estimate(bytes) {
  return Math.ceil((bytes + EXTRA_TOKENS) * PRICE.input + MAX_TOKENS * PRICE.output);
}

/**
 * What a reply cost, in millionths of a dollar, from the end of its stream (a list of Uint8Array):
 * the usage in its last data line that has one, or null. What the model writes cannot pass for
 * it: that is inside a JSON string, where line breaks and quotes are escaped.
 */
export function costFromTail(chunks) {
  const decoder = new TextDecoder();
  const text = chunks.map((c) => decoder.decode(c, { stream: true })).join("") + decoder.decode();
  for (const line of text.split("\n").reverse()) {
    if (!line.startsWith("data:") || !line.includes('"usage"')) continue;
    let usage;
    try {
      usage = JSON.parse(line.slice(5)).usage;
    } catch {
      continue; // the line the kept part starts in the middle of
    }
    if (!(typeof usage?.cost === "number" && usage.cost >= 0)) continue;
    // With a provider key of one's own in OpenRouter, cost is only OpenRouter's fee
    const own = usage.is_byok ? Number(usage.cost_details?.upstream_inference_cost) || 0 : 0;
    return Math.ceil((usage.cost + own) * 1e6);
  }
  return null;
}

/** The network an address counts as: an IPv4 address itself, the /56 block of an IPv6 one (a home or office gets a block), or null. */
export function networkOf(ip) {
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip ?? "")?.[1];
  if (v4) return v4.split(".").every((n) => Number(n) <= 255) ? v4 : null;
  if (!/^[0-9a-f:]+$/i.test(ip ?? "") || !ip.includes(":")) return null;
  const [head, tail, more] = ip.split("::");
  if (more !== undefined) return null;
  const groups = (s) => (s ? s.split(":") : []);
  const start = groups(head);
  const end = groups(tail);
  const missing = 8 - start.length - end.length;
  if (tail === undefined ? missing !== 0 : missing < 1) return null;
  const all = [...start, ...Array(missing).fill("0"), ...end];
  if (!all.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  const n = all.slice(0, 4).map((g) => parseInt(g, 16));
  n[3] &= 0xff00;
  return `${n.map((g) => g.toString(16)).join(":")}::/56`;
}

/** Who a visitor is, for a month (as "2026-11"): a keyed hash of their network, so that the address itself is never stored; or null. */
export async function visitorOf(ip, month, salt) {
  const network = networkOf(ip);
  if (!network) return null;
  const bytes = (s) => new TextEncoder().encode(s);
  const key = await crypto.subtle.importKey("raw", bytes(salt), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const hash = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes(`${month} ${network}`)));
  return Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The day and the month (UTC) of a time in ms: "2026-11-30" and "2026-11". */
export function dates(time) {
  const day = new Date(time).toISOString().slice(0, 10);
  return { day, month: day.slice(0, 7) };
}
