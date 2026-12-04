// A stand-in for codex.exe in the runner tests (run as `node fake-codex.mjs <codex args>`).
// Checks the arguments the runner passes (exec, --json, --ephemeral, --ignore-user-config, read-only
// sandbox, approvals never, the --output-schema file parses, prompt on stdin via '-'), records them to
// FAKE_CODEX_RECORD, and answers in `codex exec --json` event lines (the shapes of Codex CLI 0.174.0). FAKE_CODEX_MODE picks the behaviour.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const mode = process.env.FAKE_CODEX_MODE ?? "ok";
const value = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const fail = (msg) => {
  process.stderr.write(msg + "\n");
  process.exit(2);
};

if (args[0] !== "exec" || args.at(-1) !== "-") fail("expected: exec ... -");
for (const flag of ["--json", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check"])
  if (!args.includes(flag)) fail(`missing ${flag}`);
if (value("--sandbox") !== "read-only") fail("sandbox must be read-only");
const disabled = args.flatMap((a, i) => (a === "--disable" ? [args[i + 1]] : []));
for (const f of [
  "apps",
  "plugins",
  "remote_plugin",
  "plugin_sharing",
  "skill_mcp_dependency_install",
  "memories",
  "browser_use",
  "computer_use",
  "image_generation",
  "multi_agent",
  "hooks",
])
  if (!disabled.includes(f)) fail(`missing --disable ${f}`);
const schemaPath = value("--output-schema");
if (!schemaPath || !existsSync(schemaPath)) fail("no --output-schema file");
const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
const cwd = value("--cd");
if (!cwd || !existsSync(cwd)) fail("no --cd dir");
const stdin = readFileSync(0, "utf8");
if (process.env.FAKE_CODEX_RECORD) {
  writeFileSync(
    process.env.FAKE_CODEX_RECORD,
    JSON.stringify({
      args,
      stdin,
      cwd: process.cwd(),
      cwdEntries: readdirSync(cwd),
      codexHome: process.env.CODEX_HOME ?? null,
      env: Object.keys(process.env).filter((k) => /^(OPENAI_|CODEX_API_KEY|ANTHROPIC_)/.test(k)),
    }),
  );
}

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
if (mode === "nologin") {
  process.stderr.write("Error: Not logged in. Run `codex login`.\n");
  process.exit(1);
}
out({ type: "thread.started", thread_id: "th_fake" });
out({ type: "turn.started" });
if (mode === "limit") {
  out({ type: "turn.failed", error: { message: "You've hit your usage limit." } });
  process.exit(1);
}
out({ type: "item.completed", item: { id: "item_0", type: "reasoning", text: "thinking" } });
if (mode === "tool") {
  out({
    type: "item.started",
    item: { id: "item_1", type: "command_execution", command: "dir", status: "in_progress" },
  });
}
const answer =
  mode === "badjson"
    ? "not json"
    : JSON.stringify(Object.fromEntries((schema.required ?? []).map((k) => [k, `codex ${k}`])));
out({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: answer } });
// The exact turn.completed shape Codex CLI 0.174.0 printed in a real run (2026-12-04).
out({
  type: "turn.completed",
  usage: {
    input_tokens: 120,
    cached_input_tokens: 20,
    cache_write_input_tokens: 0,
    output_tokens: 30,
    reasoning_output_tokens: 0,
  },
});
