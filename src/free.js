// Free use of one cheap model, through Slicerdome's proxy (free-proxy/): where the proxy is, and
// the bot check (Cloudflare Turnstile) it wants before a visitor's first request of a day.

// Both are public. Free use is offered once they are filled in (free-proxy/README.md).
const PROXY = { url: "https://slicerdome-free.pieper-389.workers.dev", siteKey: "0x4AAAAAAGaKvKZoM84la1uT" };

// On localhost, ?free=<URL> tries a proxy running there, with Turnstile's always-passing test key.
// Nowhere else, or a link to the page could send a visitor's messages to anyone's server.
const isLocal = (url) => /^(localhost|127\.0\.0\.1)$/.test(url?.hostname ?? "");
function localProxy() {
  const page = globalThis.location;
  const param = isLocal(page) && new URLSearchParams(page.search).get("free");
  return param && isLocal(new URL(param)) ? { url: param, siteKey: "1x00000000000000000000AA" } : null;
}
const proxy = localProxy() ?? PROXY;

/** The proxy's address, up to /v1; empty when there is no free use. */
export const FREE_URL = proxy.url && `${proxy.url.replace(/\/+$/, "")}/v1`;

const SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const NOT_DONE = "The check that you are not a bot did not finish. Send your message again to retry, or add your own key in Settings.";
let script = null;

/** Turnstile's script, loaded only when it is first needed. */
function loadTurnstile() {
  script ??= new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = SCRIPT;
    el.onload = () => resolve(window.turnstile);
    el.onerror = () => {
      script = null; // try again next time
      el.remove();
      reject(new Error("The check that you are not a bot could not be loaded (a content blocker may stop it). Allow challenges.cloudflare.com, or add your own key in Settings."));
    };
    document.head.append(el);
  });
  return script;
}

/** Run the bot check, which shows only when it needs a click, and give its token. */
async function botCheck(signal) {
  const turnstile = await loadTurnstile();
  signal?.throwIfAborted();
  const box = document.createElement("div");
  box.className = "bot-check";
  document.body.append(box);
  let widget;
  let stop;
  try {
    return await new Promise((resolve, reject) => {
      const fail = () => reject(new Error(NOT_DONE));
      stop = () => reject(signal.reason);
      signal?.addEventListener("abort", stop);
      widget = turnstile.render(box, {
        sitekey: proxy.siteKey, appearance: "interaction-only", retry: "never",
        callback: resolve, "error-callback": () => (fail(), true), "timeout-callback": fail, "unsupported-callback": fail,
      });
    });
  } finally {
    signal?.removeEventListener("abort", stop);
    if (widget) turnstile.remove(widget);
    box.remove();
  }
}

/** Pass the bot check with the proxy, which then takes this visitor's requests for a day. */
export async function verifyVisitor(signal) {
  const token = await botCheck(signal);
  const r = await fetch(`${FREE_URL}/verify`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }), signal,
  });
  if (!r.ok) throw new Error((await r.text().catch(() => "")) || NOT_DONE);
}
