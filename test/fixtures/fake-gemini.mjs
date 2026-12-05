// A stand-in for the Gemini CLI's gemini.js in the runner tests (run as `node fake-gemini.mjs <gemini args>`).
// Checks the arguments and environment the runner passes (headless -p, JSON output, trusted empty working
// dir, approval mode default, no extensions, an MCP allowlist naming no server, the deny-all admin policy,
// a per-run GEMINI_CLI_HOME with the runner's settings and a sign-in, the system prompt file), records them
// to FAKE_GEMINI_RECORD, and answers like `gemini -o json` (Gemini CLI 0.70.0 shapes). FAKE_GEMINI_MODE
// picks the behaviour.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const mode = process.env.FAKE_GEMINI_MODE ?? "ok";
const value = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const fail = (msg) => {
  process.stderr.write(msg + "\n");
  process.exit(2);
};

if (args.includes("--yolo") || args.includes("-y") || args.includes("--sandbox") || args.includes("-s"))
  fail("yolo or sandbox flag");
if (!value("-p")) fail("missing -p");
if (value("--output-format") !== "json") fail("output must be json");
if (value("--approval-mode") !== "default") fail("approval mode must be default");
if (value("--extensions") !== "none") fail("extensions must be none");
if (value("--allowed-mcp-server-names") !== "__none__") fail("mcp allowlist must name no server");
if (!args.includes("--skip-trust")) fail("missing --skip-trust");
const policy = value("--admin-policy");
if (!policy || !existsSync(policy)) fail("no --admin-policy file");
const policyText = readFileSync(policy, "utf8");
if (!/toolName = "\*"/.test(policyText) || !/decision = "deny"/.test(policyText))
  fail("policy does not deny every tool");
const home = process.env.GEMINI_CLI_HOME;
if (!home || !existsSync(path.join(home, ".gemini", "settings.json")))
  fail("no runner settings in GEMINI_CLI_HOME");
const settings = JSON.parse(readFileSync(path.join(home, ".gemini", "settings.json"), "utf8"));
if (settings.security?.auth?.selectedType !== "oauth-personal") fail("auth must be oauth-personal");
if (settings.telemetry?.enabled !== false || settings.privacy?.usageStatisticsEnabled !== false)
  fail("telemetry on");
const systemMd = process.env.GEMINI_SYSTEM_MD;
if (!systemMd || !existsSync(systemMd)) fail("no GEMINI_SYSTEM_MD file");
const stdin = readFileSync(0, "utf8");
if (process.env.FAKE_GEMINI_RECORD) {
  writeFileSync(
    process.env.FAKE_GEMINI_RECORD,
    JSON.stringify({
      args,
      stdin,
      system: readFileSync(systemMd, "utf8"),
      cwd: process.cwd(),
      cwdEntries: readdirSync(process.cwd()),
      home,
      homeEntries: readdirSync(path.join(home, ".gemini")).sort(),
      settings,
      env: Object.keys(process.env).filter((k) =>
        /^(GEMINI_API_KEY|GOOGLE_|GEMINI_SANDBOX|NODE_OPTIONS|ANTHROPIC_|OPENAI_)/.test(k),
      ),
      telemetry: process.env.GEMINI_TELEMETRY_ENABLED ?? null,
    }),
  );
}

const out = (o) => process.stdout.write(JSON.stringify(o, null, 2) + "\n");
const stats = (calls = 0) => ({
  models: {
    "gemini-2.5-flash": {
      api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 900 },
      tokens: { input: 150, prompt: 150, candidates: 25, total: 190, cached: 10, thoughts: 15, tool: 0 },
    },
  },
  tools: {
    totalCalls: calls,
    totalSuccess: 0,
    totalFail: calls,
    byName: calls ? { run_shell_command: {} } : {},
  },
  files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
});
const schemaKeys = () => {
  const m = /\{[\s\S]*\}\s*$/.exec(readFileSync(systemMd, "utf8"));
  try {
    return JSON.parse(m?.[0] ?? "{}").required ?? [];
  } catch {
    return [];
  }
};
const answer = JSON.stringify(Object.fromEntries(schemaKeys().map((k) => [k, `gemini ${k}`])));

if (mode === "policyerr")
  process.stderr.write("[ADMIN] Policy file error in gemini-policy.toml:\n  Failed to read policy path\n");
if (mode === "nologin") {
  out({
    session_id: "s",
    error: { type: "Error", message: "Please set an Auth method in your settings.json", code: 41 },
  });
  process.exit(41);
}
if (mode === "limit") {
  out({
    session_id: "s",
    error: { type: "Error", message: "Quota exceeded: RESOURCE_EXHAUSTED (429)", code: 1 },
  });
  process.exit(1);
}
const response = mode === "fence" ? "```json\n" + answer + "\n```" : mode === "badjson" ? "sorry" : answer;
out({ session_id: "s", response, stats: stats(mode === "tool" ? 1 : 0) });
