// A stub of the Gemini API's generateContent for the runner tests (run as
// `node fake-gemini-api.mjs <recordFile> <mode>`). Listens on 127.0.0.1 on a free port, prints `PORT <n>`
// once ready, and records the last request (method, url, headers, body) to <recordFile>. Modes:
// ok (default: a JSON object with "gemini <key>" for each required key of the schema in the system
// instruction, or "red" for `colour`), tool (a functionCall part), limit (429), badkey (400
// API_KEY_INVALID), forbidden (403), missing (404), overloaded (503), blocked (promptFeedback.blockReason),
// big (a reply over the runner's 2 MB cap), slow (no answer for 60 s).
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";

const record = process.argv[2];
const mode = process.argv[3] ?? "ok";

const send = (res, code, obj) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(typeof obj === "string" ? obj : JSON.stringify(obj));
};
const error = (code, status, reason, message) => ({
  error: {
    code,
    status,
    message,
    details: reason ? [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason }] : [],
  },
});

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (record)
      writeFileSync(record, JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }));
    const m = /^\/v1beta\/models\/([a-z0-9._-]+):generateContent$/.exec(req.url ?? "");
    if (req.method !== "POST" || !m) return send(res, 404, error(404, "NOT_FOUND", "", "not found"));
    if (mode === "slow") return void setTimeout(() => send(res, 200, "{}"), 60_000);
    if (mode === "limit") return send(res, 429, error(429, "RESOURCE_EXHAUSTED", "", "quota"));
    if (mode === "badkey")
      return send(res, 400, error(400, "INVALID_ARGUMENT", "API_KEY_INVALID", "API key not valid."));
    if (mode === "forbidden") return send(res, 403, error(403, "PERMISSION_DENIED", "", "denied"));
    if (mode === "missing") return send(res, 404, error(404, "NOT_FOUND", "", "model not found"));
    if (mode === "overloaded") return send(res, 503, error(503, "UNAVAILABLE", "", "overloaded"));
    if (mode === "big") return send(res, 200, `{"pad":"${"x".repeat(3 * 1024 * 1024)}"}`);
    const j = JSON.parse(body);
    const usageMetadata = { promptTokenCount: 120, candidatesTokenCount: 20, thoughtsTokenCount: 5 };
    if (mode === "blocked")
      return send(res, 200, { promptFeedback: { blockReason: "SAFETY" }, usageMetadata, modelVersion: m[1] });
    if (mode === "tool")
      return send(res, 200, {
        candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "run", args: {} } }] } }],
        usageMetadata,
        modelVersion: m[1],
      });
    const system = j.systemInstruction?.parts?.[0]?.text ?? "";
    const req2 = /"required":\s*\[([^\]]*)\]/.exec(system);
    const keys = req2 ? JSON.parse(`[${req2[1]}]`) : [];
    const out = Object.fromEntries(keys.map((k) => [k, k === "colour" ? "red" : `gemini ${k}`]));
    return send(res, 200, {
      candidates: [
        {
          content: {
            role: "model",
            parts: [{ text: "thinking", thought: true }, { text: JSON.stringify(out) }],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata,
      modelVersion: `${m[1]}-001`,
    });
  });
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(`PORT ${server.address().port}\n`);
});
