/**
 * JSON logs (homelab docs/standards.md): one object per line on stdout,
 * `{ ts, level, app: "commons-api", msg, requestId?, ... }`, never personal data or request text.
 */
import { createLogger, type Logger } from "../../vendor/node-kit/index.ts";

export type { Logger };

export const APP_NAME = "commons-api";

/** The build's version: `<package version>+<commit>` from scripts/build.mjs, "dev" under tsx. */
declare const __COMMONS_VERSION__: string | undefined;
export const VERSION: string = typeof __COMMONS_VERSION__ === "string" ? __COMMONS_VERSION__ : "dev";

export function createAppLogger(): Logger {
  return createLogger({ app: APP_NAME });
}

/** A logger that writes nothing (tests, and the default when the caller passes none). */
export const silentLogger: Logger = createLogger({ app: APP_NAME, write: () => {} });
