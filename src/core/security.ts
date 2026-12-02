/**
 * The security contract (docs/api-contract.md, "Security"), enforced by the shared owner middleware in
 * vendor/node-kit (owner.ts, from vekbui96/homelab). This file only adapts Commons' config to it.
 *
 * - Origins: a request whose Origin is present and not allowed is refused, on
 *   every /api path. Allowed cross-origin requests get CORS headers; a preflight
 *   from the Pages origin that asks for Private Network Access gets
 *   `Access-Control-Allow-Private-Network: true`.
 * - Identity: `tailscale serve` sets Tailscale-User-Login (and overwrites any
 *   copy the client sends). The API trusts it only because it listens on
 *   127.0.0.1, and in production only when the TCP peer is the Tailscale
 *   service (peer check, same as the hub's action server). /api/session and
 *   /api/apps/* need the owner's login; /api/health needs nothing.
 * - Not from server-pc itself: serve adds the owner's login to requests made
 *   from this box through the tailnet too, so a request whose X-Forwarded-For
 *   is one of this node's tailnet IPs (or missing) is refused, as the hub does.
 * - Writes (POST/PUT/PATCH/DELETE) need an allowed Origin and the per-boot CSRF
 *   token from GET /api/session in X-Commons-Token.
 */
import type { RequestHandler } from "express";
import {
  newCsrfToken,
  originAllowed,
  originGuard as kitOriginGuard,
  requireCsrf as kitRequireCsrf,
  requireOwner as kitRequireOwner,
  type OwnerConfig,
  type PeerCheck,
  type PeerVerdict,
} from "../../vendor/node-kit/index.ts";

export { newCsrfToken, originAllowed };
export type { PeerCheck, PeerVerdict };

export const TOKEN_HEADER = "X-Commons-Token";

/**
 * Mutable on purpose: production fills ownerLogin and selfIps in once
 * `tailscale status` answers (identity routes answer 503 until then).
 */
export interface SecurityConfig {
  /** Browser origins allowed at all (exact strings or patterns). */
  allowedOrigins: (string | RegExp)[];
  /** Cross-origin preflights from these get Access-Control-Allow-Private-Network. */
  privateNetworkOrigins: string[];
  /** The tailnet login of the owner; null until known. Compared case-insensitively. */
  ownerLogin: string | null;
  /** Required Host header on identity routes (the 8445 name); null = no check. */
  publicHost: string | null;
  /** This node's tailnet IPs: requests forwarded from them are refused. */
  selfIps: string[];
  /** In production: the TCP peer must be tailscaled. Omitted = no peer check (dev, tests). */
  peerCheck?: PeerCheck;
  /** Per-boot CSRF token handed out by GET /api/session. */
  csrfToken: string;
}

/** A live view of the Commons config in the kit's shape (read on every request). */
function ownerView(sec: SecurityConfig): OwnerConfig {
  return {
    get ownerLogin() {
      return sec.ownerLogin;
    },
    get hosts() {
      return sec.publicHost ? [sec.publicHost] : null;
    },
    get selfIps() {
      return sec.selfIps;
    },
    get peerCheck() {
      return sec.peerCheck;
    },
  };
}

/**
 * First on /api: refuses a disallowed Origin, sets CORS headers for an allowed
 * one and answers preflights (before any identity check: preflights carry none).
 */
export function originGuard(sec: SecurityConfig): RequestHandler {
  return kitOriginGuard(sec, { tokenHeader: TOKEN_HEADER });
}

/** The owner's identity, from tailscale serve, through the checks above. */
export function requireOwner(sec: SecurityConfig): RequestHandler {
  return kitRequireOwner(ownerView(sec));
}

/** On identity routes: writes need an allowed Origin and the CSRF token. */
export function requireCsrf(sec: SecurityConfig): RequestHandler {
  return kitRequireCsrf(sec, { tokenHeader: TOKEN_HEADER });
}
