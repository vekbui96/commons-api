// A stub Ollama server for the runner tests (run as `node fake-ollama.mjs <recordFile>`).
// Listens on 127.0.0.1 on a free port, prints `PORT <n>` once ready, records each /api/chat body to
// <recordFile> (the last one), and answers like Ollama's non-streaming /api/chat. The model name
// picks the behaviour: "missing" -> 404, "slow" -> no answer for 60 s, "bad" -> non-JSON content.
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";

const record = process.argv[2];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.method !== "POST" || req.url !== "/api/chat") {
      res.writeHead(404).end();
      return;
    }
    if (record) writeFileSync(record, body);
    const j = JSON.parse(body);
    if (j.model === "missing") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `model '${j.model}' not found` }));
      return;
    }
    if (j.model === "slow") {
      setTimeout(() => res.writeHead(200).end("{}"), 60_000);
      return;
    }
    const required = j.format?.required ?? [];
    const content =
      j.model === "bad"
        ? "sorry"
        : JSON.stringify(Object.fromEntries(required.map((k) => [k, `ollama ${k}`])));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        model: j.model,
        message: { role: "assistant", content },
        done: true,
        done_reason: "stop",
        prompt_eval_count: 200,
        eval_count: 40,
      }),
    );
  });
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(`PORT ${server.address().port}\n`);
});
