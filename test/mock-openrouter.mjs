// A stand-in for OpenRouter and for Turnstile's siteverify, for trying free-proxy/ without keys.
//
//   node test/mock-openrouter.mjs [port]     (default 8798; free-proxy/README.md says how to use it)
//
// POST /siteverify   the token "good" passes, as does the one of Turnstile's test widgets (for a
//                    page of localhost); "elsewhere" passes for another site's page
// POST /chat         streams a reply that cost $0.001, unless the last message has "cost <US$>",
//                    "status <n>", "slow" (streams until stopped), "no usage", or "use python"
//                    (calls run_python; the reply to its result says what the result was)
import http from "node:http";
import { pathToFileURL } from "node:url";

export async function startMock(port = 0) {
  const seen = { chats: [], closed: 0 }; // the requests, and how many replies were stopped early
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    if (req.url === "/siteverify") {
      const token = new URLSearchParams(text).get("response");
      const success = ["good", "elsewhere", "XXXX.DUMMY.TOKEN.XXXX"].includes(token);
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ success, hostname: token === "elsewhere" ? "example.com" : "localhost" }));
    }
    const body = JSON.parse(text);
    seen.chats.push({ headers: req.headers, body });
    const last = body.messages.at(-1).content;
    const ask = typeof last === "string" ? last : last.map((p) => p.text).join("");
    const status = Number(/status (\d+)/.exec(ask)?.[1] ?? 200);
    if (status !== 200) {
      res.writeHead(status, { "Content-Type": "application/json" });
      const metadata = status === 403 ? { limit_source: "openrouter_key_limit", limit_usd: 50 } : {};
      return res.end(JSON.stringify({ error: { code: status, message: "account acct-private", metadata }, user_id: "user-private" }));
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (x) => res.write(`data: ${JSON.stringify(x)}\n\n`);
    let open = true;
    res.on("close", () => {
      if (open) seen.closed++;
      open = false;
    });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const result = body.messages.at(-1).role === "tool";
    if (/use python/.test(ask) && !result) {
      send({ choices: [{ delta: { reasoning_details: [{ type: "reasoning.text", text: "I will run it.", signature: "sig", format: "anthropic-claude-v1", index: 0 }] } }] });
      send({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "run_python", arguments: '{"code":"print(6*7)"}' } }] } }] });
      send({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { cost: 0.001 } });
      open = false;
      return res.end("data: [DONE]\n\n");
    }
    for (const word of result ? ["The result was ", ask.trim(), "."] : ["This ", "is ", "the ", "mock ", "– ", "bye."]) {
      send({ provider: "Mock", choices: [{ delta: { content: word } }] });
      await wait(5);
    }
    for (let i = 0; /slow/.test(ask) && open && i < 200; i++) {
      send({ choices: [{ delta: { content: "." } }] });
      await wait(50);
    }
    if (!open) return;
    send({ choices: [{ delta: {}, finish_reason: "stop" }] });
    const cost = Number(/cost ([\d.]+)/.exec(ask)?.[1] ?? 0.001);
    if (!/no usage/.test(ask)) send({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 6, cost } });
    open = false;
    res.end("data: [DONE]\n\n");
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return { seen, url: `http://127.0.0.1:${server.address().port}`, close: () => (server.closeAllConnections(), server.close()) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  console.log(`Mock OpenRouter and siteverify: ${(await startMock(Number(process.argv[2] ?? 8798))).url}`);
}
