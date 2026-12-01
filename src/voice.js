// Talking to the model: the microphone button beside Send. While it is on, what the visitor says is
// written in the message box by the browser's own speech recognition (the Web Speech API) and sent
// when they pause. Where the browser can recognize speech on the computer itself (Chrome and Edge,
// once they have the language) that is used; otherwise the browser sends the sound to its speech
// service. Browsers without speech recognition (Firefox) get no button.

const PAUSE = 1500; // ms without a word, after which what was said is sent
const WHY = {
  "not-allowed": "The browser did not let this page use the microphone.",
  "service-not-allowed": "The browser does not allow speech recognition here.",
  "audio-capture": "No microphone was found.",
  network: "The browser's speech service could not be reached.",
  "language-not-supported": "The browser cannot recognize speech in this language.",
};

/**
 * $: getElementById; send(): send what is in the message box; busy(): whether a request is running
 * (what is said meanwhile waits in the box); say(html), sayError(html): a line in the chat.
 */
export function setupVoice({ $, send, busy, say, sayError }) {
  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
  const button = $("mic");
  if (!Recognition) return;
  button.hidden = false;
  const input = $("input");
  const lang = navigator.language || "en-US";

  let rec = null; // the recognition while the microphone is on
  let interim = ""; // the words at the end of the box that may still change
  let timer = 0;
  let started = 0;
  let quick = 0; // times in a row that listening ended right after it started
  let told = false;

  /** Whether speech in this language is recognized on this computer; if it could be, the browser fetches what it needs. */
  async function onDevice() {
    if (typeof Recognition.available !== "function") return false;
    try {
      const options = { langs: [lang], processLocally: true };
      const state = await Recognition.available(options);
      if (state === "downloadable") Promise.resolve(Recognition.install?.(options)).catch(() => {}); // for the next time
      return state === "available";
    } catch {
      return false;
    }
  }

  function off(why) {
    const r = rec;
    rec = null;
    clearTimeout(timer);
    interim = "";
    button.setAttribute("aria-pressed", "false");
    try {
      r?.stop();
    } catch {}
    if (why) sayError(why);
  }

  /** Send what is in the box once no request is running; what is said meanwhile is added to it. */
  function sendWhenFree() {
    clearTimeout(timer);
    if (!rec || interim || !input.value.trim()) return;
    if (busy()) timer = setTimeout(sendWhenFree, 500);
    else send();
  }

  function heard(ev) {
    let text = input.value;
    if (interim && text.endsWith(interim)) text = text.slice(0, -interim.length);
    const add = (words) => (words = words.trim()) && (text += (text && !/\s$/.test(text) ? " " : "") + words);
    let unsure = "";
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const words = ev.results[i][0].transcript;
      if (ev.results[i].isFinal) add(words);
      else unsure += words;
    }
    const before = text;
    add(unsure);
    interim = text.slice(before.length);
    input.value = text;
    clearTimeout(timer);
    timer = setTimeout(sendWhenFree, PAUSE);
  }

  function listen(local) {
    const r = new Recognition();
    r.lang = lang;
    r.continuous = true;
    r.interimResults = true;
    if (local) r.processLocally = true;
    r.onresult = (ev) => rec === r && heard(ev);
    r.onerror = (ev) => {
      if (rec !== r || ev.error === "no-speech" || ev.error === "aborted") return;
      off(WHY[ev.error] ?? `Listening stopped: ${ev.error}.`);
    };
    r.onend = () => {
      if (rec !== r) return;
      // The browser stops listening after a silence, or after a while: go on, unless it will not start
      quick = Date.now() - started < 1000 ? quick + 1 : 0;
      if (quick >= 3) return off("The browser keeps ending speech recognition. The microphone is off.");
      interim = "";
      listen(local);
    };
    rec = r;
    started = Date.now();
    try {
      r.start();
    } catch (e) {
      off(`Listening could not start: ${e.message ?? e}`);
    }
  }

  button.onclick = async () => {
    if (rec) return off();
    button.setAttribute("aria-pressed", "true");
    quick = 0;
    const local = await onDevice();
    if (button.getAttribute("aria-pressed") !== "true") return; // turned off meanwhile
    listen(local);
    if (rec && !told) {
      told = true;
      say(local
        ? "Listening. What you say is turned into text on this computer, and sent to the model when you pause. Press the microphone again to stop."
        : "Listening. What you say is turned into text by your browser's speech service (Google's in Chrome, Apple's in Safari), which is sent the sound; the text is sent to the model when you pause. Press the microphone again to stop.");
    }
  };
}
