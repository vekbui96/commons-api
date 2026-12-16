/**
 * Device secrets and the device MAC check (protocol 1.1 / 4: HMAC-SHA256(secret, nonce + "." + ts)).
 *
 * The MAC can only be checked with the secret itself, so a hash will not do. Secrets are stored
 * encrypted with AES-256-GCM under COMMONS_NEXUS_DEVICE_KEY (32 bytes, base64, kept only in the
 * service's private NSSM environment), with the device id as associated data, so a copy of nexus.db
 * alone (a backup, a stray file) reveals no secret and a row cannot be moved to another device.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SECRET_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The wrapping key from its base64 form, or null when unset or not 32 bytes. */
export function parseDeviceKey(raw: string | undefined): Buffer | null {
  if (!raw) return null;
  let key: Buffer;
  try {
    key = Buffer.from(raw.trim(), "base64");
  } catch {
    return null;
  }
  return key.length === 32 ? key : null;
}

export function newSecret(): Buffer {
  return randomBytes(SECRET_BYTES);
}

export const b64url = (b: Buffer) => b.toString("base64url");

/** iv (12) + tag (16) + ciphertext. */
export function sealSecret(key: Buffer, deviceId: string, secret: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(deviceId, "utf8"));
  const body = Buffer.concat([c.update(secret), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

/** The secret, or null when the blob does not open with this key and device id. */
export function openSecret(key: Buffer, deviceId: string, sealed: Buffer): Buffer | null {
  if (sealed.length < IV_BYTES + TAG_BYTES + 1) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, IV_BYTES));
    d.setAAD(Buffer.from(deviceId, "utf8"));
    d.setAuthTag(sealed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([d.update(sealed.subarray(IV_BYTES + TAG_BYTES)), d.final()]);
  } catch {
    return null;
  }
}

export function deviceMac(secret: Buffer, nonce: string, ts: number): Buffer {
  return createHmac("sha256", secret).update(`${nonce}.${ts}`, "utf8").digest();
}

/** Constant-time check of a base64url MAC against the expected one. */
export function macMatches(secret: Buffer, nonce: string, ts: number, mac: string): boolean {
  const want = deviceMac(secret, nonce, ts);
  let got: Buffer;
  try {
    got = Buffer.from(mac.replace(/=+$/, ""), "base64url");
  } catch {
    return false;
  }
  if (got.length !== want.length) {
    timingSafeEqual(want, want); // same work either way
    return false;
  }
  return timingSafeEqual(got, want);
}
