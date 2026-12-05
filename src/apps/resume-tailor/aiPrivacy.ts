/**
 * Ve's private-data switch for the AI runner: which non-claude providers may receive the
 * input of a `private` job type (resume.analyse, resume.rewrite). Claude is the baseline and
 * always may. The switch lives in the runner's folder, `<root>\policy\private-data.json`,
 * which install-runner.ps1 creates with a protected ACL (SYSTEM and Administrators write, Ve
 * read only), so commons-api (LocalSystem) is the only writer and nothing running as Ve, the
 * runner's job sessions included, can switch a provider on. The runner reads it on every
 * run and fails closed (missing, invalid or untrusted = off): `runner/providers.ps1`,
 * `Read-PrivateDataPolicy`. Every change is appended to `<root>\policy\changes.jsonl`.
 * The shapes here and in providers.ps1 move together.
 */
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Providers the switch covers (claude is always allowed; gemini never gets private data, see runner/providers.ps1). */
export const PRIVATE_DATA_PROVIDERS = ["codex", "ollama"] as const;
export type PrivateDataProvider = (typeof PRIVATE_DATA_PROVIDERS)[number];
export const isPrivateDataProvider = (p: string): p is PrivateDataProvider =>
  (PRIVATE_DATA_PROVIDERS as readonly string[]).includes(p);

const PROVIDER_LABELS: Record<"claude" | PrivateDataProvider, string> = {
  claude: "Claude (Anthropic)",
  codex: "Codex (OpenAI)",
  ollama: "Ollama (local model)",
};
/** The runner's defaults for a provider config.json leaves out (providers.ps1, ProviderDefaults). */
const ENABLED_DEFAULTS: Record<"claude" | PrivateDataProvider, boolean> = {
  claude: true,
  codex: false,
  ollama: false,
};
const HISTORY_LIMIT = 20;

export interface ProviderPrivacy {
  id: "claude" | PrivateDataProvider;
  label: string;
  /** May this provider receive private data (resume text, answers, facts)? */
  privateData: boolean;
  /** True for claude: always allowed, no switch. */
  fixed: boolean;
  /** Whether the provider is on in the installed runner config (bin\config.json). */
  enabled: boolean;
}
export interface PrivacyChange {
  at: string;
  provider: PrivateDataProvider;
  allowed: boolean;
  requestId: string | null;
}
export interface PrivacyState {
  /** False until install-runner.ps1 has created the policy folder; switching is refused then. */
  installed: boolean;
  providers: ProviderPrivacy[];
  updatedAt: string | null;
  /** Newest first, at most 20. */
  history: PrivacyChange[];
}

export class PrivacyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

type Allowed = Record<PrivateDataProvider, boolean>;
const allOff = (): Allowed => ({ codex: false, ollama: false });

/** The policy file as the runner reads it: version 1, `providers.<p> === true`, anything else off. */
export function parsePolicy(text: string | null): { allowed: Allowed; updatedAt: string | null } {
  const allowed = allOff();
  if (text === null) return { allowed, updatedAt: null };
  try {
    const j = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
    if (typeof j !== "object" || j === null || Array.isArray(j)) return { allowed, updatedAt: null };
    const o = j as Record<string, unknown>;
    if (o.version !== 1) return { allowed, updatedAt: null };
    const p = o.providers;
    if (typeof p !== "object" || p === null || Array.isArray(p)) return { allowed, updatedAt: null };
    for (const id of PRIVATE_DATA_PROVIDERS) allowed[id] = (p as Record<string, unknown>)[id] === true;
    return { allowed, updatedAt: typeof o.updatedAt === "string" ? o.updatedAt : null };
  } catch {
    return { allowed: allOff(), updatedAt: null };
  }
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function enabledProviders(root: string): Record<"claude" | PrivateDataProvider, boolean> {
  const out = { ...ENABLED_DEFAULTS };
  try {
    const cfg = JSON.parse(
      readFileSync(path.join(root, "bin", "config.json"), "utf8").replace(/^\uFEFF/, ""),
    ) as {
      providers?: Record<string, { enabled?: unknown } | undefined>;
    };
    for (const id of Object.keys(out) as (keyof typeof out)[]) {
      const e = cfg.providers?.[id]?.enabled;
      if (typeof e === "boolean") out[id] = e;
    }
  } catch {
    /* not installed or unreadable: the runner's defaults */
  }
  return out;
}

function readHistory(file: string): PrivacyChange[] {
  const text = readText(file);
  if (!text) return [];
  const out: PrivacyChange[] = [];
  for (const line of text.split(/\r?\n/).reverse()) {
    if (out.length >= HISTORY_LIMIT) break;
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      const provider = String(o.provider);
      if (typeof o.at !== "string" || !isPrivateDataProvider(provider) || typeof o.allowed !== "boolean")
        continue;
      out.push({
        at: o.at,
        provider,
        allowed: o.allowed,
        requestId: typeof o.requestId === "string" ? o.requestId : null,
      });
    } catch {
      /* a torn line: skip */
    }
  }
  return out;
}

export function createPrivacyFiles(root: string) {
  const dir = path.join(root, "policy");
  const file = path.join(dir, "private-data.json");
  const changes = path.join(dir, "changes.jsonl");

  function state(): PrivacyState {
    const policy = parsePolicy(readText(file));
    const enabled = enabledProviders(root);
    return {
      installed: existsSync(dir),
      providers: [
        {
          id: "claude",
          label: PROVIDER_LABELS.claude,
          privateData: true,
          fixed: true,
          enabled: enabled.claude,
        },
        ...PRIVATE_DATA_PROVIDERS.map((id) => ({
          id,
          label: PROVIDER_LABELS[id],
          privateData: policy.allowed[id],
          fixed: false,
          enabled: enabled[id],
        })),
      ],
      updatedAt: policy.updatedAt,
      history: readHistory(changes),
    };
  }

  /**
   * Switches one provider. Writes the whole file (temp + rename, so the runner never reads half
   * of it) and appends one line to changes.jsonl when the value changes. Never creates the
   * policy folder: a folder made here would inherit the runner root's ACL (Ve may write) and
   * the runner would rightly not trust it.
   */
  function set(
    provider: PrivateDataProvider,
    allowed: boolean,
    at: string,
    requestId: string | null,
  ): { changed: boolean; from: boolean; state: PrivacyState } {
    if (!existsSync(dir)) throw new PrivacyError(503, "policy_not_installed");
    const current = parsePolicy(readText(file)).allowed;
    const from = current[provider];
    if (from === allowed && existsSync(file)) return { changed: false, from, state: state() };
    const next = { ...current, [provider]: allowed };
    const body = { version: 1, providers: next, updatedAt: at, updatedBy: "commons-api" };
    try {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(body, null, 2) + "\n", "utf8");
      renameSync(tmp, file);
    } catch {
      throw new PrivacyError(500, "policy_write_failed");
    }
    try {
      appendFileSync(changes, JSON.stringify({ at, provider, allowed, from, requestId }) + "\n", "utf8");
    } catch {
      /* the switch itself is written; the caller's log line still records the change */
    }
    return { changed: true, from, state: state() };
  }

  return { dir, file, state, set };
}

export type PrivacyFiles = ReturnType<typeof createPrivacyFiles>;
