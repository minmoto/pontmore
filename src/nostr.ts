import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils";

export interface EventTemplate {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}
export interface Event extends EventTemplate {
  id: string;
  pubkey: string;
  sig: string;
}
/** Exact service encoding, independent of relay JSON object key order. */
export function signedEventBytes(e: Event): string {
  return JSON.stringify({
    id: e.id,
    pubkey: e.pubkey,
    created_at: e.created_at,
    kind: e.kind,
    tags: e.tags,
    content: e.content,
    sig: e.sig,
  });
}
/** NIP-01 exact serialization. No cached verification on mutable event objects. */
export function eventHash(event: EventTemplate & { pubkey: string }): string {
  return bytesToHex(
    sha256(
      utf8ToBytes(
        JSON.stringify([
          0,
          event.pubkey,
          event.created_at,
          event.kind,
          event.tags,
          event.content,
        ]),
      ),
    ),
  );
}
export function verifyEvent(event: Event): boolean {
  try {
    if (
      !Number.isSafeInteger(event.kind) ||
      event.kind < 0 ||
      !Number.isSafeInteger(event.created_at) ||
      event.created_at < 1 ||
      typeof event.content !== "string" ||
      !Array.isArray(event.tags) ||
      event.tags.some(
        (t) => !Array.isArray(t) || t.some((v) => typeof v !== "string"),
      )
    )
      return false;
    return (
      event.id === eventHash(event) &&
      signatureValid(event.sig, event.id, event.pubkey)
    );
  } catch {
    return false;
  }
}

// Clients re-read the same records on every refresh. A Schnorr check is the
// same for the same signature, id and key, so a good one is remembered; the
// id is still hashed from the content above, so altered content never
// reuses it.
const VERIFIED_LIMIT = 4096;
const verified = new Set<string>();
function signatureValid(sig: string, id: string, pubkey: string): boolean {
  const key = `${pubkey}:${id}:${sig}`;
  if (verified.has(key)) return true;
  const valid = schnorr.verify(
    hexToBytes(sig),
    hexToBytes(id),
    hexToBytes(pubkey),
  );
  if (valid) {
    if (verified.size >= VERIFIED_LIMIT)
      verified.delete(verified.values().next().value as string);
    verified.add(key);
  }
  return valid;
}
export function signEvent(template: EventTemplate, secret: Uint8Array): Event {
  const event = {
    ...template,
    pubkey: bytesToHex(schnorr.getPublicKey(secret)),
  };
  const id = eventHash(event);
  return {
    ...event,
    id,
    sig: bytesToHex(schnorr.sign(hexToBytes(id), secret)),
  };
}
