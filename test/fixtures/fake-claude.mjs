// A stand-in for claude.exe in the runner tests (run as `node fake-claude.mjs <claude args>`).
// Checks the arguments the runner passes survive Windows quoting (the --json-schema must parse,
// the --system-prompt-file must exist), records them to FAKE_CLAUDE_RECORD, and answers in
// claude's stream-json format. FAKE_CLAUDE_MODE picks the behaviour.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const mode = process.env.FAKE_CLAUDE_MODE ?? "ok";
const value = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

let schema = null;
try {
  schema = JSON.parse(value("--json-schema") ?? "");
} catch {
  process.stderr.write("--json-schema is not valid JSON\n");
  process.exit(2);
}
const promptFile = value("--system-prompt-file");
if (!promptFile || !existsSync(promptFile)) {
  process.stderr.write("no system prompt file\n");
  process.exit(2);
}
const stdin = readFileSync(0, "utf8");
if (process.env.FAKE_CLAUDE_RECORD) {
  writeFileSync(
    process.env.FAKE_CLAUDE_RECORD,
    JSON.stringify({
      args,
      schemaRequired: schema.required,
      stdin,
      env: Object.keys(process.env).filter((k) => /^(ANTHROPIC_|CLAUDE)/.test(k)),
    }),
  );
}

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
if (mode === "nologin") {
  process.stderr.write("Not logged in. Please run /login\n");
  process.exit(1);
}
if (mode === "sleep") {
  setTimeout(() => process.exit(0), 600_000);
} else {
  out({
    type: "system",
    subtype: "init",
    tools: mode === "tools" ? ["StructuredOutput", "Bash"] : ["StructuredOutput"],
    mcp_servers: [],
    model: value("--model"),
    apiKeySource: mode === "apikey" ? "ANTHROPIC_API_KEY" : "none",
  });
  const isRewrite = schema.required.includes("sections");
  const structured = isRewrite
    ? {
        sections: [
          { id: "summary", heading: "Summary", lines: ["Backend engineer building Node.js services."] },
        ],
        changes: [{ sectionId: "summary", kind: "reworded", detail: "led with backend", source: "resume" }],
        keywordsUsed: [{ keyword: "Node.js", sectionId: "summary" }],
        gapsRefused: [],
        questions: [],
        notes: [],
      }
    : {
        questions: [{ topic: "Kubernetes", prompt: "Have you used Kubernetes?", why: "nice to have" }],
        notes: [],
      };
  if (mode === "maxturns") {
    out({ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 3 });
  } else if (mode === "badoutput") {
    out({
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 2,
      structured_output: { nope: true },
    });
  } else {
    out({
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 2,
      structured_output: structured,
      total_cost_usd: 0.01,
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 0,
        output_tokens: 50,
      },
    });
  }
}
