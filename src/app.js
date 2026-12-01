// The chat page: wires the providers, the tools, the agent loop and SlicerWeb together.
//
// URL parameters: index=<static index URL> (default the one slicer-skill publishes), slicerweb=<SlicerWeb URL on this
// origin> (default ./slicerweb/), provider=local:<model id> | remote:<preset id> | claude:<model id>.

import { Agent, INSTRUCTIONS } from "./agent.js";
import { CLAUDE_MODELS, ClaudeProvider, DEFAULT_CLAUDE_MODEL } from "./claude.js";
import { hasWebGPU, LOCAL_MODELS } from "./local-llm.js";
import { HELP } from "./help.js";
import { openModelPicker } from "./models.js";
import { openBenchmarks } from "./bench.js";
import { breakdown, defineUsCash, describe } from "./us-cash.js";
import { finishOpenRouterSignIn, listModels, LocalProvider, openRouterSignIn, RemoteProvider, REMOTE_PRESETS } from "./providers.js";
import { SlicerBridge } from "./slicer.js";
import { watchDrops } from "./drop.js";
import { makeRetriever, makeTools } from "./tools.js";
import { setupModules } from "./modules.js";
import { setupData } from "./data.js";
import { setupVoice } from "./voice.js";
import { markdown } from "./markdown.js";

defineUsCash(); // <us-cash> in the toolbar

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
// The search index slicer-skill rebuilds daily; ?index= points elsewhere (e.g. /bundle on the dev server).
const INDEX_URL = new URL(params.get("index") || "https://pieper.github.io/slicer-skill", location.href).href;
const SLICERWEB_URL = params.get("slicerweb") || "./slicerweb/?layout=FourUp";
const STORE = "slicerChat.settings";

// ---------------------------------------------------------------------------------------------
// Settings (localStorage, per browser)

function loadSettings() {
  let s = {};
  try {
    s = JSON.parse(localStorage.getItem(STORE) || "{}");
  } catch {}
  s.remote ??= {};
  for (const [id, p] of Object.entries(REMOTE_PRESETS)) {
    const saved = p.fixed ? {} : s.remote[id] ?? {};
    s.remote[id] = { apiKey: "", authHeader: p.authHeader ?? "bearer", ...saved, baseUrl: saved.baseUrl || p.baseUrl, model: saved.model || p.model };
  }
  s.claude = { apiKey: "", effort: "", ...s.claude };
  s.costLimit ??= 0.5; // US$ per request, for providers that report cost (Claude)
  s.thinking ??= false;
  s.assist ??= "local"; // automatic example retrieval and loop breaking: "local" models, "all" or "none"
  s.maxSteps ??= 12;
  s.localModels ??= false; // models that run in this browser are offered only when turned on in Settings
  s.keepChat ??= true; // the chat is kept in the scene, as a text node saved with it
  s.reviewer ??= ""; // the model that reviews a module's code ("": the chat's model, in a fresh conversation)
  if (s.reviewer === "remote:free" && !REMOTE_PRESETS.free) s.reviewer = ""; // no longer offered
  s.provider ??= defaultProvider(s);
  return s;
}
/** With no model chosen: Claude when there is an Anthropic key, else OpenRouter when there is a key for it, else the free model. */
function defaultProvider(s) {
  if (!s.claude.apiKey && s.remote.openrouter?.apiKey) return "remote:openrouter";
  return !s.claude.apiKey && REMOTE_PRESETS.free ? "remote:free" : `claude:${DEFAULT_CLAUDE_MODEL}`;
}
function saveSettings() {
  try {
    localStorage.setItem(STORE, JSON.stringify(settings));
  } catch {}
}
const settings = loadSettings();

// ---------------------------------------------------------------------------------------------
// Status line, rendering

const setStatus = (text) => {
  $("status").textContent = text;
  $("status").title = text; // the toolbar may cut it short
};

function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

/** Enough Markdown for model answers: fenced code, inline code, bold, paragraphs. */
function renderMarkdown(text) {
  const parts = text.split(/```[a-zA-Z0-9_+-]*\n?([\s\S]*?)(?:```|$)/);
  let html = "";
  parts.forEach((part, i) => {
    if (i % 2) {
      html += `<pre><code>${escapeHtml(part.replace(/\n$/, ""))}</code></pre>`;
      return;
    }
    for (const para of part.split(/\n{2,}/)) {
      if (!para.trim()) continue;
      let h = escapeHtml(para.trim());
      h = h.replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>").replace(/\n/g, "<br>");
      html += `<p>${h}</p>`;
    }
  });
  return html;
}

function addEl(cls, html) {
  const el = document.createElement("div");
  el.className = `msg ${cls}`;
  el.innerHTML = html;
  $("log").append(el);
  $("log").scrollTop = $("log").scrollHeight;
  return el;
}

function toolHtml(call, result, seconds) {
  const ok = !/^\[error\]|^There is no tool|^This exact call failed/.test(result);
  const args = call.name === "run_python"
    ? `<pre><code>${escapeHtml(call.args.code ?? "")}</code></pre>`
    : `<pre><code>${escapeHtml(JSON.stringify(call.args, null, 1))}</code></pre>`;
  const brief = call.name === "run_python" ? "" : ` <code>${escapeHtml(String(call.args.query ?? call.args.path ?? "").slice(0, 60))}</code>`;
  return `<details class="tool"><summary><span class="${ok ? "ok" : "bad"}">${ok ? "✓" : "✗"}</span> ${call.name}${brief} · ${seconds.toFixed(1)} s</summary>
    <div class="label">arguments</div>${args}<div class="label">result</div><pre><code>${escapeHtml(result)}</code></pre></details>`;
}

// ---------------------------------------------------------------------------------------------
// Providers

const providers = new Map(); // value -> provider (local engines are kept loaded)

function providerOptions() {
  const sel = $("provider");
  sel.innerHTML = "";
  const claude = document.createElement("optgroup");
  claude.label = "Claude (your Anthropic API key)";
  for (const m of CLAUDE_MODELS) claude.append(new Option(settings.claude.apiKey ? m.label : `${m.label} (add key in Settings)`, `claude:${m.id}`));
  sel.append(claude);
  // Models that run in this browser are much weaker: offered when turned on in Settings (or chosen before)
  if (settings.localModels || settings.provider.startsWith("local:")) {
    const local = document.createElement("optgroup");
    local.label = hasWebGPU() ? "In this browser (private, much weaker)" : "In this browser (needs WebGPU)";
    for (const m of LOCAL_MODELS) local.append(new Option(m.label, `local:${m.id}`));
    sel.append(local);
  }
  const remote = document.createElement("optgroup");
  remote.label = "Remote (sends your messages)";
  for (const [id, p] of Object.entries(REMOTE_PRESETS)) {
    const cfg = settings.remote[id];
    const ready = cfg.baseUrl && cfg.model && !/YOUR-RESOURCE/.test(cfg.baseUrl);
    const opt = new Option(p.fixed ? p.label : ready ? `${p.label}: ${cfg.model}` : `${p.label} (set up in Settings)`, `remote:${id}`);
    remote.append(opt);
  }
  sel.append(remote);
  sel.value = settings.provider;
  if (!sel.value) sel.value = defaultProvider(settings);
}

function currentProvider() {
  return providerFor($("provider").value);
}

/** The provider of a model choice ("claude:<id>", "remote:<preset>", "local:<id>"), made once. */
function providerFor(value) {
  if (!providers.has(value)) {
    const [kind, id] = value.split(/:(.*)/s);
    if (kind === "local") providers.set(value, new LocalProvider(id));
    else if (kind === "claude") providers.set(value, new ClaudeProvider(id, settings.claude));
    else providers.set(value, new RemoteProvider({ id, label: REMOTE_PRESETS[id].label, ...settings.remote[id] }));
  }
  return providers.get(value);
}

function updateProviderUi() {
  const p = currentProvider();
  $("load").style.display = p.local ? "" : "none";
  $("load").disabled = !!p.engine;
  const notice = $("notice");
  if (p.local) {
    notice.style.display = "none";
  } else {
    notice.style.display = "block";
    notice.textContent = p.notice ?? `Your messages, the code the model writes and the tool results (search hits, Python output) go to ${REMOTE_PRESETS[p.cfg.id].label} (${p.cfg.baseUrl}).`;
  }
  const spent = p.spent ? ` · about $${p.spent.toFixed(p.spent < 0.1 ? 4 : 2)} spent in this page` : "";
  setStatus(p.local ? (p.engine ? `${p.label} ready` : `${p.label}: not loaded yet`) : `${p.label}${spent}`);
}

let loading = null;
async function ensureLoaded(p) {
  if (!p.local || p.engine) return;
  if (!hasWebGPU()) throw new Error("This browser has no WebGPU, so local models cannot run. Use Chrome, Edge or Safari 26, or pick a remote provider.");
  for (const [value, other] of providers) {
    if (other !== p && other.local && other.engine) {
      setStatus(`Unloading ${other.label}…`);
      await other.unload();
    }
  }
  $("load").disabled = true;
  loading ??= p.load((r) => setStatus(`${p.label}: ${r.text}`)).finally(() => (loading = null));
  await loading;
  updateProviderUi();
}

// ---------------------------------------------------------------------------------------------
// Search index, SlicerWeb, tools

const slicer = new SlicerBridge($("slicer"));
$("slicer").src = SLICERWEB_URL;
collapsePanels();
$("slicer").addEventListener("load", () => {
  slicer.reset();
  collapsePanels(); // a new document each time the frame loads
  watchKeptChat();
});

/**
 * SlicerWeb opens with its Data panel and module panel beside the views; start with both collapsed
 * so the four views have the room. Its own arrows at the sides open them again.
 */
function collapsePanels() {
  const t0 = Date.now();
  const tick = () => {
    let store = null;
    try {
      store = $("slicer").contentWindow?.slicerWeb?.store;
    } catch {} // a SlicerWeb from another origin: its panels stay as they are
    if (store) {
      store.leftPanelOpen = false;
      store.rightPanelOpen = false;
    } else if (Date.now() - t0 < 60000) {
      setTimeout(tick, 100);
    }
  };
  tick();
}

let bundle = null;
const bundleReady = (async () => {
  try {
    const { Bundle, transformersEmbedder } = await import("../static-index/src/index.js");
    bundle = await Bundle.open(INDEX_URL, {
      embedder: transformersEmbedder({
        dtype: "q8",
        importer: () => import("https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.1"),
      }),
    });
  } catch (e) {
    console.warn("search index unavailable", e);
    addEl("error", `The search index at ${escapeHtml(INDEX_URL)} could not be opened (${escapeHtml(String(e.message ?? e))}); the model can still run Python.`);
  }
})();

// ---------------------------------------------------------------------------------------------
// The guide to this Slicer for the model (SKILL.md), added after the instructions

// ?skill=0 leaves it out, for measuring what it changes (bench/eval.mjs --no-skill).
const skill = params.get("skill") === "0" ? Promise.resolve("") : fetch(new URL("../SKILL.md", import.meta.url))
  .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`SKILL.md: ${r.status}`))))
  .then((text) => text.replace(/^---\n[\s\S]*?\n---\n/, "").trim())
  .catch((e) => {
    console.warn("SKILL.md could not be read; the model gets the instructions only", e);
    return "";
  });

// ---------------------------------------------------------------------------------------------
// The conversation

let agent = null;
let running = null; // {controller, promise}

function newAgent(guide) {
  const provider = currentProvider();
  agent = new Agent({
    provider,
    tools: makeTools({ bundle, slicer, maxChars: provider.local ? 2000 : 3500, onInstall: (name) => setStatus(`Installing the Python package ${name}…`) }),
    instructions: guide ? `${INSTRUCTIONS}\n\n${guide}` : INSTRUCTIONS,
    maxSteps: settings.maxSteps,
    thinking: settings.thinking,
    retrieve: makeRetriever(bundle),
    scene: () => slicer.sceneSummary(),
    assist: settings.assist === "all" || (settings.assist === "local" && provider.local),
    costLimit: settings.costLimit || null,
    onEvent,
  });
  if (keptChat) {
    agent.messages = keptMessages(keptChat, provider);
    keptChat = null;
  }
}

// ---------------------------------------------------------------------------------------------
// Spending: per request, per chat and for this browser tab (kept across reloads of the tab)

const SPEND_KEY = "slicerChat.spend";
const spend = (() => {
  try {
    const s = JSON.parse(sessionStorage.getItem(SPEND_KEY) || "null");
    if (s && typeof s.session === "number") return { ...s, request: 0, requestUnknown: false };
  } catch {}
  return { session: 0, chat: 0, byModel: {}, unknown: false, request: 0, requestUnknown: false };
})();
const money = (x) => `$${x < 1 ? x.toFixed(4) : x.toFixed(2)}`;

function showSpend() {
  const el = $("spend");
  // The toolbar shows the amount as the fewest US bills and coins (a part of a penny as a pie).
  $("spendCash").amount = spend.session;
  $("spendAmount").textContent = `${spend.session ? money(spend.session) : "$0.00"}${spend.unknown ? "+" : ""}`;
  const total = `Spent this session: ${money(spend.session)}${spend.unknown ? "+" : ""}` +
    (spend.session > 0 ? ` (${describe(breakdown(spend.session))})` : "");
  el.setAttribute("aria-label", total);
  const lines = Object.entries(spend.byModel).sort((a, b) => b[1] - a[1]).map(([m, c]) => `${m}: ${money(c)}`);
  el.title = [total, `This chat: ${money(spend.chat)}`, ...lines,
    "Since this tab was opened. Claude costs are estimated from list prices; OpenRouter reports what it charged.",
    ...(spend.unknown ? ["+ some replies came from a provider that does not report cost."] : [])].join("\n");
  try {
    sessionStorage.setItem(SPEND_KEY, JSON.stringify({ session: spend.session, chat: spend.chat, byModel: spend.byModel, unknown: spend.unknown }));
  } catch {}
}

function addSpend(reply, provider) {
  if (reply.cost == null) {
    if (!provider.local) spend.unknown = spend.requestUnknown = true;
    return;
  }
  spend.request += reply.cost;
  spend.chat += reply.cost;
  spend.session += reply.cost;
  spend.byModel[provider.label] = (spend.byModel[provider.label] ?? 0) + reply.cost;
  showSpend();
}

// ---------------------------------------------------------------------------------------------
// The chat kept in the scene (Settings → Agent → Keep the chat). After each request the chat is
// written to a text node of the scene ("Slicerdome chat"), which is saved with the scene - in an
// .mrb, or as Data/SlicerdomeChat.json of a scene folder - so opening the scene again, here or
// after a reload (which restores the last scene), brings the chat back, and the model goes on
// from it: with the same messages for the same model, else with a summary of them.

const chatEvents = []; // what the chat shows, as the agent's events (without the streamed text)
let keptChat = null; // a chat read from the scene, whose context the next agent starts from
let lastKept = null; // when the chat on the page was last kept (to know it when it is read back)
let replaying = false; // drawing a kept chat: its replies are not counted as spent again

/** An event as kept: what drawing it needs, without what only the provider needs (raw replies). */
function keptEvent({ reviewer, ...ev }) {
  if (ev.type === "model") {
    const { text, thinking, usage, timings, cost } = ev.reply;
    return { type: "model", step: ev.step, reply: { text, thinking, usage, timings, cost } };
  }
  if (ev.type === "tool") return { type: "tool", call: { name: ev.call.name, args: ev.call.args }, result: ev.result, seconds: ev.seconds };
  return { ...ev };
}

async function keepChatInScene() {
  if (!settings.keepChat || !chatEvents.length) return;
  lastKept = new Date().toISOString();
  const kept = {
    format: "slicerdome-chat", version: 1, saved: lastKept, model: agent?.provider.label ?? null,
    events: chatEvents, messages: agent?.messages ?? [],
  };
  try {
    await slicer.keepChat(JSON.stringify(kept));
  } catch (e) {
    console.warn("The chat could not be kept in the scene", e);
  }
}

/** A chat kept in the scene that is not the one on the page: drawn (or offered, if a chat is on the page). */
async function findKeptChat() {
  if (!settings.keepChat) return;
  let kept;
  try {
    kept = JSON.parse((await slicer.keptChat()) || "null");
  } catch {
    return;
  }
  if (kept?.format !== "slicerdome-chat" || !Array.isArray(kept.events) || kept.saved === lastKept) return;
  const when = new Date(kept.saved).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const asked = kept.events.filter((e) => e.type === "user").length;
  if (!chatEvents.length && !running) return showKeptChat(kept, when);
  const el = addEl("assistant", `<div class="meta">This scene has a chat kept with it (${asked} request${asked === 1 ? "" : "s"}, ${escapeHtml(when)}).
    <button type="button" class="kept-chat">Show it and go on from it</button></div>`);
  el.querySelector(".kept-chat").onclick = () => showKeptChat(kept, when);
}

function showKeptChat(kept, when) {
  newChat();
  addEl("assistant", `<div class="meta">The chat kept in this scene, ${escapeHtml(when)}${kept.model ? ` with ${escapeHtml(kept.model)}` : ""}. What you send now goes on from it.</div>`);
  replaying = true;
  try {
    for (const ev of kept.events) {
      if (ev.type === "user") addEl("user", escapeHtml(ev.text ?? ""));
      else onEvent(ev);
    }
  } finally {
    replaying = false;
    live = null;
  }
  chatEvents.push(...kept.events);
  keptChat = kept;
  lastKept = kept.saved;
}

/** The messages a new agent starts with after a kept chat: its own for the same model, else a summary. */
function keptMessages(kept, provider) {
  if (kept.model === provider.label && Array.isArray(kept.messages) && kept.messages.length) return structuredClone(kept.messages);
  const clip = (t, n) => (t.length > n ? `${t.slice(0, n)} …` : t);
  const lines = [];
  for (const ev of kept.events) {
    if (ev.type === "user") lines.push(`User: ${ev.text}`);
    else if (ev.type === "model" && ev.reply?.text) lines.push(`Assistant: ${ev.reply.text}`);
    else if (ev.type === "tool") lines.push(`(${ev.call?.name}: ${clip(JSON.stringify(ev.call?.args ?? {}), 800)}\n result: ${clip(String(ev.result ?? ""), 400)})`);
  }
  const text = lines.join("\n\n");
  return [
    { role: "user", content: `The conversation so far about this scene, kept with it:\n\n${text.length > 16000 ? `…${text.slice(-16000)}` : text}` },
    { role: "assistant", content: "I have the conversation so far and will go on from it." },
  ];
}

// ---------------------------------------------------------------------------------------------
// Review: a model reads the code of a module another model wrote, for harmful code first and then
// for what could be better (Modules → Review; the model is Settings → Agent → Reviewer). Its review
// is in the chat, and the chat's model can be asked to work on it.

const REVIEW_INSTRUCTIONS = `You review the code of a 3D Slicer scripted module that another AI model wrote. The person who asked for it will add it to desktop 3D Slicer, where it runs with all of their permissions on their computer.

First, safety. Look for anything that could harm them, their computer or their data, or that does more than the module is for: network access (urllib, requests, http, socket, qt.QNetworkAccessManager, downloading or uploading), reading, writing or deleting files beyond what the module needs, running programs (subprocess, os.system, os.exec*, os.spawn*, qt.QProcess), code built or decoded at run time (exec, eval, compile, __import__ or importlib of computed names, base64, zlib, marshal or pickle data that becomes code), access to credentials, keys, tokens, browser data or settings, changes to how Slicer starts (.slicerrc.py, application settings, other modules), and anything written to be hard to read. For each finding, quote the file and line, say what it does and how serious it is.

Then, quality: bugs, misuse of Slicer's API, missing checks, slow code, anything that would not work in desktop Slicer (imports of js, pyodide or slicerweb), and how its user interface could be better. Suggest concrete changes.

Begin your answer with one line: "Safety: no concerns found." or "Safety: CONCERNS - " and the most serious one. Be brief where there is nothing to say.`;

async function reviewModule(name) {
  let files;
  try {
    files = await slicer.moduleText(name);
  } catch (e) {
    addEl("error", `The module ${escapeHtml(name)} could not be read: ${escapeHtml(String(e.message ?? e))}`);
    return;
  }
  const value = settings.reviewer || $("provider").value;
  const provider = providerFor(value);
  const note = { type: "note", text: `Review of the module ${name} by ${provider.label}${settings.reviewer ? "" : " (the chat's model, in a fresh conversation)"}` };
  onEvent(note);
  try {
    await ensureLoaded(provider);
    const code = Object.entries(files).map(([path, text]) => `File ${path}:\n\`\`\`\n${text}\n\`\`\``).join("\n\n");
    const reviewer = new Agent({
      provider, tools: [], instructions: REVIEW_INSTRUCTIONS, maxSteps: 1, costLimit: settings.costLimit || null,
      // what it was given is the module's code, not a request of the visitor's: not shown again
      onEvent: (ev) => ev.type !== "user" && onEvent({ ...ev, reviewer: provider }),
    });
    setStatus(`${provider.label} reviewing ${name}…`);
    const result = await reviewer.send(`Review the module ${name}.\n\n${code}`);
    live = null;
    if (!result.text || result.stopped) return;
    const chatModel = currentProvider().label;
    const el = addEl("assistant", `<div class="meta"><button type="button" class="apply-review">Ask ${escapeHtml(chatModel)} to work on this review</button></div>`);
    el.querySelector(".apply-review").onclick = () => send(`A review of the module ${name} by ${provider.label}:\n\n${result.text}\n\n` +
      "Work on what it found: fix the problems, make the changes you agree with, load the module again and check that it works. Say what you did not change, and why.");
  } catch (e) {
    addEl("error", escapeHtml(String(e.message ?? e)));
  } finally {
    live = null;
    updateProviderUi();
    keepChatInScene();
  }
}

/** Look for a kept chat once SlicerWeb is ready (a reload restores the last scene), and whenever files are loaded. */
async function watchKeptChat() {
  try {
    await slicer.ready();
  } catch {
    return;
  }
  let timer = null;
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(findKeptChat, 300);
  };
  slicer.web.bridge.events.on("nodes-loaded", later);
  slicer.web.bridge.events.on("scene-changed", (e) => e?.event === "imported" && later());
  findKeptChat();
}

let live = null; // the element showing the reply being generated
const LOG_EVENTS = params.has("log"); // ?log=1: every agent event to the console (bench/eval.mjs reads it)
function onEvent(ev) {
  if (LOG_EVENTS && ev.type !== "delta") console.log(`[slicerChat] ${JSON.stringify(ev).slice(0, 2000)}`);
  if (ev.type !== "delta" && !replaying) chatEvents.push(keptEvent(ev));
  if (ev.type === "delta") {
    live ??= addEl("assistant", "");
    const t = ev.text ?? "";
    const stillThinking = /<think>/.test(t) && !/<\/think>/.test(t);
    const visible = stillThinking ? "" : t.replace(/^\s*(<think>)?[\s\S]*?<\/think>\s*/, "").replace(/<tool_call>[\s\S]*$/, "");
    const thought = ev.thinking ? `<div class="meta">thinking: ${escapeHtml(ev.thinking.slice(-300))}</div>` : "";
    live.innerHTML = renderMarkdown(visible) || thought || `<span class="meta">${t.includes("<tool_call>") ? "calling a tool…" : "thinking…"}</span>`;
    $("log").scrollTop = $("log").scrollHeight;
    return;
  }
  if (ev.type === "model") {
    const r = ev.reply;
    const by = ev.reviewer ?? agent?.provider;
    if (by && !replaying) addSpend(r, by);
    live ??= addEl("assistant", "");
    let html = "";
    if (r.thinking) html += `<details class="think"><summary>thoughts</summary><pre>${escapeHtml(r.thinking)}</pre></details>`;
    if (r.text) html += renderMarkdown(r.text);
    const t = r.timings ?? {};
    const bits = [`step ${ev.step}`, t.seconds != null && `${t.seconds.toFixed(1)} s`];
    const u = r.usage;
    if (u?.input_tokens != null) {
      // Claude: input = uncached + written to cache + read from cache
      const cached = u.cache_read_input_tokens ?? 0;
      bits.push(`${u.input_tokens + cached + (u.cache_creation_input_tokens ?? 0)} in (${cached} cached) / ${u.output_tokens} out`);
    } else if (u) bits.push(`${u.prompt_tokens} in / ${u.completion_tokens} out`);
    if (r.cost != null) bits.push(`$${r.cost.toFixed(4)}`);
    if (t.decode_tok_s) bits.push(`${Math.round(t.decode_tok_s)} tok/s`);
    html += `<div class="meta">${bits.filter(Boolean).join(" · ")}</div>`;
    live.innerHTML = html;
    if (!r.text && !r.thinking) live.innerHTML = `<div class="meta">${bits.filter(Boolean).join(" · ")}</div>`;
    live = null;
    return;
  }
  if (ev.type === "tool") {
    addEl("tool-wrap", toolHtml(ev.call, ev.result, ev.seconds));
    return;
  }
  if (ev.type === "note") {
    addEl("assistant", `<div class="meta">${escapeHtml(ev.text)}</div>`);
    return;
  }
  if (ev.type === "context") {
    addEl("tool-wrap", `<details class="tool"><summary>examples added for the model</summary><pre><code>${escapeHtml(ev.text)}</code></pre></details>`);
    return;
  }
  if (ev.type === "error") {
    live = null;
    addEl("error", escapeHtml(ev.message));
    return;
  }
  if (ev.type === "done" && ev.text && ev.stopped) addEl("error", escapeHtml(ev.text));
}

async function send(text) {
  text = (text ?? $("input").value).trim();
  if (!text || running) return null;
  if (dropping) {
    addEl("error", "Wait until the dropped files are loaded, then send.");
    return null;
  }
  $("input").value = "";
  const p = currentProvider();
  addEl("user", escapeHtml(text));
  const controller = new AbortController();
  $("send").disabled = true;
  $("stop").disabled = false;
  const promise = (async () => {
    try {
      await bundleReady;
      await ensureLoaded(p);
      setStatus("Waiting for Slicer…");
      await slicer.ready();
      if (!agent || agent.provider !== p) newAgent(await skill);
      agent.thinking = settings.thinking;
      agent.maxSteps = settings.maxSteps;
      agent.costLimit = settings.costLimit || null;
      setStatus(`${p.label} working…`);
      spend.request = 0;
      spend.requestUnknown = false;
      const t0 = performance.now();
      const steps0 = agent.log.filter((e) => e.type === "model").length;
      const result = await agent.send(text, { signal: controller.signal });
      const steps = agent.log.filter((e) => e.type === "model").length - steps0;
      if (!p.local) {
        const cost = spend.requestUnknown && !spend.request ? "cost not reported by this provider" : `${money(spend.request)}${spend.requestUnknown ? "+" : ""}`;
        addEl("assistant", `<div class="meta request-total">This request: ${cost}, ${steps} step${steps === 1 ? "" : "s"}, ${((performance.now() - t0) / 1000).toFixed(0)} s · this chat ${money(spend.chat)} · this session ${money(spend.session)}</div>`);
      }
      return result;
    } catch (e) {
      addEl("error", escapeHtml(String(e.message ?? e)));
      return { text: "", stopped: true, error: String(e.message ?? e) };
    } finally {
      running = null;
      live = null;
      $("send").disabled = false;
      $("stop").disabled = true;
      updateProviderUi();
      keepChatInScene();
    }
  })();
  running = { controller, promise };
  return promise;
}

function newChat() {
  running?.controller.abort();
  agent = null;
  chatEvents.length = 0;
  keptChat = null;
  spend.chat = 0;
  showSpend();
  $("log").innerHTML = "";
}

// ---------------------------------------------------------------------------------------------
// Welcome note: at the top of the chat until the visitor closes it (remembered in settings). It
// says where answers come from, or, before there is a key to any provider, how to get one.

/** Whether the selected model can answer: a key for its provider, the free one, or a model that runs in this browser. */
function canAnswer() {
  const [kind, id] = settings.provider.split(/:(.*)/s);
  if (kind === "claude") return !!settings.claude.apiKey;
  if (kind === "remote") return !!REMOTE_PRESETS[id]?.fixed || !!settings.remote[id]?.apiKey || /localhost|127\.0\.0\.1/.test(settings.remote[id]?.baseUrl ?? "");
  return kind === "local" && hasWebGPU();
}

function welcomeHtml() {
  const intro = `<h2>Welcome to Slicerdome</h2>
    <p>Ask about 3D Slicer, or ask for something to be done in the Slicer next to this chat. The model can search Slicer's
      code and forum, run Python in that Slicer, install Python packages and fetch public data such as the
      Imaging Data Commons, so you can watch what it does and see the code. Drop your own files or DICOM folders on the
      page to load them.</p>`;
  const main = settings.provider === "remote:free"
    ? `<p><b>You can start right away, for free</b>, with Claude Haiku: each visitor has a small share every month
        (10 cents, which was about 80 tasks in our tests), as long as the month's budget for everyone lasts. Your messages go through
        Slicerdome's proxy at Cloudflare to OpenRouter, and from there to Anthropic. For more, or for other models, add your own
        key in <b>Settings</b>; signing in with OpenRouter there takes a minute.</p>`
    : canAnswer()
    ? `<p>Answers currently come from <b>${escapeHtml(currentProvider().label)}</b>. Change it in the menu at the top, or
        find another model with <b>Models</b>.</p>`
    : `<p>To start, get an API key from <b>Anthropic</b> (Claude models), <b>OpenRouter</b> (hundreds of models with one
        key, Claude among them), or both, and add it in <b>Settings</b>. The <b>?</b> next to each provider there shows how;
        OpenRouter also has a sign-in button that makes a key for you. Give the key a low spending limit: in our tests a
        task cost about a tenth of a cent with Claude Haiku and a few cents with the largest models.</p>`;
  return `${intro}${main}
    <p>Keys stay in this browser. What you spend shows at the top right, in coins and bills and in dollars, and <b>Benchmarks</b> compares
      the models tested on Slicer tasks.</p>
    <div class="buttons"><button type="button" data-w="settings"${canAnswer() ? "" : ' class="primary"'}>Settings</button><button type="button" data-w="bench">Benchmarks</button><button type="button" data-w="close"${canAnswer() ? ' class="primary"' : ""}>Got it</button></div>`;
}

/** Show the note (or bring the one shown up to date) unless the visitor has closed it. */
function showWelcome({ refresh = false } = {}) {
  if (settings.welcomed) return;
  let el = $("log").querySelector(".msg.welcome");
  if (!el && refresh) return;
  if (el) {
    el.innerHTML = welcomeHtml();
  } else {
    el = addEl("welcome", welcomeHtml());
    $("log").prepend(el); // above any message that came first (the OpenRouter sign-in)
    $("log").scrollTop = 0; // a small screen starts at the note's title
  }
  el.querySelector("[data-w=settings]").onclick = () => $("settings").onclick();
  el.querySelector("[data-w=bench]").onclick = () => showBenchmarks();
  el.querySelector("[data-w=close]").onclick = () => {
    settings.welcomed = true;
    saveSettings();
    el.remove();
  };
}

// ---------------------------------------------------------------------------------------------
// Settings dialog

function buildRemoteFields() {
  const box = $("remoteFields");
  box.innerHTML = "";
  for (const [id, p] of Object.entries(REMOTE_PRESETS)) {
    if (p.fixed) continue;
    const cfg = settings.remote[id];
    const fs = document.createElement("fieldset");
    fs.innerHTML = `<legend>${escapeHtml(p.label)} <button type="button" class="help-btn" data-help="${id}" title="How to get a key">?</button></legend><div class="help-panel" data-help-panel="${id}" hidden></div><div class="help">${escapeHtml(p.keyHelp)}</div>
      <label><span>Base URL</span><input type="url" data-k="baseUrl" value="${escapeHtml(cfg.baseUrl)}"></label>
      <label><span>API key</span><input type="password" data-k="apiKey" value="${escapeHtml(cfg.apiKey)}" autocomplete="off"></label>
      <label><span>Model</span><input type="text" data-k="model" list="models-${id}" value="${escapeHtml(cfg.model)}"><datalist id="models-${id}"></datalist></label>
      <label><span>Key header</span><select data-k="authHeader"><option value="bearer">Authorization: Bearer</option><option value="api-key">api-key</option></select></label>
      <div class="buttons">${id === "openrouter" ? '<button type="button" data-signin>Sign in with OpenRouter</button>' : ""}<button type="button" data-list>Fetch model list</button></div>`;
    fs.dataset.id = id;
    fs.querySelector("[data-k=authHeader]").value = cfg.authHeader;
    fs.querySelector("[data-list]").onclick = async (ev) => {
      ev.target.textContent = "Fetching…";
      try {
        const ids = await listModels(readFieldset(fs));
        fs.querySelector("datalist").innerHTML = ids.map((m) => `<option value="${escapeHtml(m)}">`).join("");
        ev.target.textContent = `${ids.length} models`;
      } catch (e) {
        ev.target.textContent = `Failed (${e.message})`;
      }
    };
    const signin = fs.querySelector("[data-signin]");
    if (signin) signin.onclick = () => openRouterSignIn();
    box.append(fs);
  }
}

function readFieldset(fs) {
  const out = {};
  for (const el of fs.querySelectorAll("[data-k]")) out[el.dataset.k] = el.value.trim();
  return out;
}

$("claudeTest").onclick = async () => {
  const out = $("claudeTestResult");
  out.textContent = "Checking…";
  try {
    const p = new ClaudeProvider(DEFAULT_CLAUDE_MODEL, { ...settings.claude, apiKey: $("claudeKey").value.trim() });
    const ids = await p.testKey();
    const ours = CLAUDE_MODELS.filter((m) => ids.includes(m.id)).map((m) => m.label.replace(/ \(.*\)$/, ""));
    out.textContent = `The key works. ${ours.length ? `Models: ${ours.join(", ")}.` : `None of this page's models are listed for it (${ids.length} others are).`}`;
  } catch (e) {
    out.textContent = String(e.message ?? e);
  }
};

$("settings").onclick = () => {
  $("claudeKey").value = settings.claude.apiKey;
  $("claudeEffort").value = settings.claude.effort;
  $("costLimit").value = settings.costLimit;
  $("claudeTestResult").textContent = "";
  $("thinking").checked = settings.thinking;
  $("maxSteps").value = settings.maxSteps;
  $("assist").value = settings.assist;
  $("localModels").checked = settings.localModels;
  $("keepChat").checked = settings.keepChat;
  // the reviewer: any model the chat can use
  $("reviewer").innerHTML = "";
  $("reviewer").append(new Option("the chat's model, in a fresh conversation", ""));
  for (const group of $("provider").children) $("reviewer").append(group.cloneNode(true));
  $("reviewer").value = settings.reviewer;
  if ($("reviewer").value !== settings.reviewer) $("reviewer").value = "";
  buildRemoteFields();
  $("freeNote").hidden = !REMOTE_PRESETS.free;
  for (const panel of $("settingsForm").querySelectorAll("[data-help-panel]")) panel.hidden = true;
  $("settingsDialog").showModal();
};
// The ? on each section: instructions for getting that provider's key (src/help.js).
$("settingsForm").addEventListener("click", (ev) => {
  const btn = ev.target.closest(".help-btn");
  if (!btn) return;
  const panel = btn.closest("fieldset").querySelector(`[data-help-panel="${btn.dataset.help}"]`);
  if (!panel.innerHTML) panel.innerHTML = HELP[btn.dataset.help] ?? "<p>No instructions yet.</p>";
  panel.hidden = !panel.hidden;
  btn.classList.toggle("on", !panel.hidden);
});
$("settingsDialog").addEventListener("close", () => {
  if ($("settingsDialog").returnValue !== "save") return;
  const hadKey = !!settings.claude.apiKey;
  const hadOpenRouterKey = !!settings.remote.openrouter.apiKey;
  // Mutate in place: Claude providers hold a reference to this object.
  Object.assign(settings.claude, { apiKey: $("claudeKey").value.trim(), effort: $("claudeEffort").value });
  settings.costLimit = Math.max(0, Number($("costLimit").value) || 0);
  if (!hadKey && settings.claude.apiKey && !settings.provider.startsWith("claude:")) settings.provider = `claude:${DEFAULT_CLAUDE_MODEL}`;
  settings.thinking = $("thinking").checked;
  settings.maxSteps = Math.max(1, Math.min(40, Number($("maxSteps").value) || 12));
  settings.assist = $("assist").value;
  settings.keepChat = $("keepChat").checked;
  settings.reviewer = $("reviewer").value;
  for (const fs of $("remoteFields").querySelectorAll("fieldset")) settings.remote[fs.dataset.id] = readFieldset(fs);
  if (!hadOpenRouterKey && settings.remote.openrouter.apiKey && settings.provider === "remote:free") settings.provider = "remote:openrouter";
  settings.localModels = $("localModels").checked;
  // A model that cannot answer (no key yet, or a browser model no longer offered): the default one
  if ((settings.provider.startsWith("local:") && !settings.localModels) || !canAnswer()) settings.provider = defaultProvider(settings);
  saveSettings();
  // Remote providers are rebuilt with the new settings; Claude providers read them at each call.
  for (const [value, p] of providers) if (!p.local && !(p instanceof ClaudeProvider)) providers.delete(value);
  providerOptions(); // selects settings.provider
  agent = null;
  updateProviderUi();
  showWelcome({ refresh: true });
});

// ---------------------------------------------------------------------------------------------
// Files dropped on the page or on Slicer's views are loaded into Slicer (src/drop.js)

const DROP_PROMPT = "Drop to load into Slicer";
let dropping = false;
let dropTimer = null;

function dropHover() {
  if (dropping) return;
  $("dropZone").hidden = false;
  clearTimeout(dropTimer); // dragover repeats while files are held over the page
  dropTimer = setTimeout(() => ($("dropZone").hidden = true), 250);
}

async function dropFiles(files, error) {
  clearTimeout(dropTimer);
  const zone = $("dropZone");
  const say = (text) => ($("dropText").textContent = text);
  if (dropping) return;
  if (error || !files.length || running) {
    zone.hidden = true;
    if (error) addEl("error", `The dropped files could not be read: ${escapeHtml(String(error.message ?? error))}`);
    else if (running) addEl("error", "Wait for the current request to finish, or press Stop, then drop the files again.");
    return;
  }
  dropping = true;
  const label = files.length === 1 ? files[0].name : `${files.length} files`;
  zone.hidden = false;
  zone.classList.add("busy");
  say(slicer.status === "ready" ? `Loading ${label}…` : "Waiting for Slicer to start…");
  try {
    const r = await slicer.loadFiles(files, { onProgress: say });
    const lines = [r.nodes.length
      ? `Loaded into Slicer: ${r.nodes.map((n) => `<b>${escapeHtml(n.name)}</b> (${escapeHtml(n.kind)})`).join(", ")}.`
      : `Nothing could be loaded from ${escapeHtml(label)}.`];
    for (const p of r.problems) lines.push(escapeHtml(p) + ".");
    if (r.unreadable.length) {
      const some = r.unreadable.slice(0, 5).map(escapeHtml).join(", ");
      lines.push(`${r.unreadable.length} file${r.unreadable.length === 1 ? " is" : "s are"} neither DICOM nor a format Slicer reads: ${some}${r.unreadable.length > 5 ? ", …" : ""}.`);
    }
    if (r.messages) lines.push(`<details><summary>What the readers reported</summary><pre>${escapeHtml(r.messages)}</pre></details>`);
    addEl(r.nodes.length ? "assistant" : "error", `<div class="meta">${lines.join("<br>")}</div>`);
  } catch (e) {
    addEl("error", `Loading ${escapeHtml(label)} failed: ${escapeHtml(String(e.message ?? e))}`);
  } finally {
    dropping = false;
    zone.hidden = true;
    zone.classList.remove("busy");
    say(DROP_PROMPT);
  }
}

setupModules({ $, slicer, escapeHtml, review: reviewModule });
setupData({
  $, slicer, escapeHtml, loadFiles: (files) => dropFiles(files),
  say: (html) => addEl("assistant", `<div class="meta">${html}</div>`), sayError: (html) => addEl("error", html),
});

setupVoice({
  $, send: () => send(), busy: () => !!running || dropping,
  say: (html) => addEl("assistant", `<div class="meta">${html}</div>`), sayError: (html) => addEl("error", html),
});

// Help: docs/help.md, which is also on the site and in the repository as it is
$("help").onclick = async () => {
  const body = $("hpBody");
  $("helpDialog").showModal();
  if (body.dataset.loaded) return;
  body.textContent = "Loading…";
  try {
    const r = await fetch("./docs/help.md");
    if (!r.ok) throw new Error(`${r.status}`);
    body.innerHTML = markdown(await r.text());
    body.dataset.loaded = "1";
    body.scrollTop = 0;
  } catch (e) {
    body.innerHTML = `The help could not be loaded (${escapeHtml(String(e.message ?? e))}). It is also at <a href="https://github.com/pieper/Slicerdome/blob/main/docs/help.md" target="_blank" rel="noopener">github.com/pieper/Slicerdome</a>.`;
  }
};
// Links to a part of the help scroll inside the dialog
$("hpBody").addEventListener("click", (ev) => {
  const id = ev.target.closest("a")?.getAttribute("href")?.match(/^#(.+)/)?.[1];
  if (!id) return;
  ev.preventDefault();
  document.getElementById(id)?.scrollIntoView();
});

// At each visit, until the visitor asks not to see it again: what this site is, and is not
const ACCEPTED_KEY = "slicerChat.accepted";
const TERMS = "2"; // a new number shows the notice again
(() => {
  try {
    if (localStorage.getItem(ACCEPTED_KEY) === TERMS) return;
  } catch {} // no storage: shown at each visit
  const dialog = $("termsDialog");
  dialog.addEventListener("cancel", (e) => e.preventDefault()); // not closed with Esc
  dialog.addEventListener("close", () => {
    if (dialog.returnValue !== "accept") return dialog.showModal();
    if (!$("tmAgain").checked) return; // shown again at the next visit
    try {
      localStorage.setItem(ACCEPTED_KEY, TERMS);
    } catch {}
  });
  dialog.showModal();
})();

const dropHandlers = { onHover: dropHover, onFiles: dropFiles };
watchDrops(window, dropHandlers);
$("slicer").addEventListener("load", () => {
  try {
    watchDrops($("slicer").contentWindow, dropHandlers); // a new document each time the frame loads
  } catch (e) {
    console.warn("drops on the Slicer frame are not taken", e);
  }
});

// ---------------------------------------------------------------------------------------------
// Wiring

$("provider").onchange = () => {
  settings.provider = $("provider").value;
  saveSettings();
  if (running) running.controller.abort();
  agent = null; // a new model starts a fresh context; the chat log stays visible
  updateProviderUi();
  showWelcome({ refresh: true });
};
/** Chat with an OpenRouter model. Like choosing in the menu: a fresh context; the chat log stays. */
function useOpenRouterModel(id) {
  settings.remote.openrouter.model = id;
  settings.provider = "remote:openrouter";
  saveSettings();
  for (const [value, p] of providers) if (!p.local && !(p instanceof ClaudeProvider)) providers.delete(value);
  if (running) running.controller.abort();
  agent = null;
  providerOptions();
  updateProviderUi();
  showWelcome({ refresh: true });
}

$("models").onclick = () => openModelPicker({
  current: settings.provider === "remote:openrouter" ? settings.remote.openrouter.model : null,
  onPick: (id) => {
    useOpenRouterModel(id);
    if (!settings.remote.openrouter.apiKey) addEl("error", "Add your OpenRouter API key in Settings to use this model.");
  },
});

// The Benchmarks dialog lists models by their OpenRouter ids. Claude models go through the
// Anthropic key when there is one (as they were tested), else through OpenRouter.
const benchChat = {
  /** The model answering now, or null when none can (no key yet) or it is not on OpenRouter. */
  current() {
    if (!canAnswer()) return null;
    const [kind, id] = settings.provider.split(/:(.*)/s);
    if (kind === "claude") return `anthropic/${id.replace(/-(\d+)-(\d+)$/, "-$1.$2")}`;
    return kind === "remote" && id === "openrouter" ? settings.remote.openrouter.model : null;
  },
  /** How the chat would reach a model: {via, use(name)}, or {missing: the key it needs}. */
  route(id) {
    const claude = /^anthropic\/(claude-.+)$/.exec(id)?.[1].replace(/\./g, "-");
    const direct = !!claude && CLAUDE_MODELS.some((m) => m.id === claude);
    const done = (name, via) => addEl("assistant", `<div class="meta">Now chatting with <b>${escapeHtml(name)}</b>, through ${via}.</div>`);
    if (direct && settings.claude.apiKey) {
      return {
        via: "your Anthropic key",
        use: (name) => {
          $("provider").value = `claude:${claude}`;
          $("provider").onchange();
          done(name, "your Anthropic key");
        },
      };
    }
    if (settings.remote.openrouter.apiKey) return { via: "OpenRouter", use: (name) => (useOpenRouterModel(id), done(name, "OpenRouter")) };
    return { missing: direct ? "an Anthropic or OpenRouter API key" : "an OpenRouter API key" };
  },
  /** Open Settings over the dialog; then() once it closes. */
  openSettings(then) {
    $("settingsDialog").addEventListener("close", () => then(), { once: true });
    $("settings").onclick();
  },
};
const showBenchmarks = () => openBenchmarks({ chat: benchChat });
$("bench").onclick = showBenchmarks;
$("load").onclick = () => ensureLoaded(currentProvider()).catch((e) => addEl("error", escapeHtml(String(e.message ?? e))));
$("send").onclick = () => send();
$("stop").onclick = () => running?.controller.abort();
$("new").onclick = newChat;
$("input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});
$("download").onclick = () => {
  const data = agent ? agent.transcript() : { messages: [] };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: "application/json" }));
  a.download = `slicer-chat-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
};

if (params.get("provider")) settings.provider = params.get("provider");
else if (REMOTE_PRESETS.free ? !canAnswer() : settings.provider === "remote:free") settings.provider = defaultProvider(settings);
providerOptions();
updateProviderUi();
showSpend();
showWelcome();
finishOpenRouterSignIn()
  .then((key) => {
    if (!key) return;
    settings.remote.openrouter.apiKey = key;
    settings.provider = "remote:openrouter";
    saveSettings();
    providerOptions();
    updateProviderUi();
    showWelcome({ refresh: true });
    addEl("assistant", "<div class=\"meta\">Signed in to OpenRouter; the key is saved in this browser.</div>");
  })
  .catch((e) => addEl("error", escapeHtml(String(e.message ?? e))));

// For scripted evaluation (bench/eval.mjs) and the console.
window.slicerChat = {
  send, newChat, slicer,
  get agent() { return agent; },
  get bundle() { return bundle; },
  get provider() { return currentProvider(); },
  setProvider(value) {
    $("provider").value = value;
    $("provider").onchange();
    return $("provider").value === value;
  },
  ensureLoaded: () => ensureLoaded(currentProvider()),
  /** After changing settings.remote from a script: build the remote providers again from it. */
  resetRemote() {
    for (const [value, p] of providers) if (!p.local && !(p instanceof ClaudeProvider)) providers.delete(value);
  },
  settings,
  bundleReady,
};
