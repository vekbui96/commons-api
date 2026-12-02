/**
 * Windows runtime pieces for the identity checks (who owns this node, its tailnet IPs, whether a TCP peer
 * is the Tailscale service). They live in the shared kit, vendor/node-kit/tailscale.ts; this file keeps
 * Commons' import path and names the identity cache's writer.
 */
import {
  writeIdentityCache as kitWriteIdentityCache,
  type TailscaleIdentity,
} from "../../vendor/node-kit/index.ts";

export {
  makePeerCheck,
  parseStatus,
  readIdentityCache,
  readTailscaleIdentity,
} from "../../vendor/node-kit/index.ts";
export type { TailscaleIdentity };

export function writeIdentityCache(file: string, id: TailscaleIdentity): void {
  kitWriteIdentityCache(file, id, "commons-api");
}
