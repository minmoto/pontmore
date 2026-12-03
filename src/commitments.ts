import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import type { CommitmentObject } from "./swap.js";

/** Hash exact UTF-8 bytes. Never parse and reserialize committed JSON. */
export function commit(bytes: string): CommitmentObject {
  return {
    algorithm: "sha256-bytes@1",
    digest: `sha256:${bytesToHex(sha256(utf8ToBytes(bytes)))}`,
  };
}
export function sameCommitment(a: unknown, b: unknown): boolean {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const x = a as CommitmentObject,
    y = b as CommitmentObject;
  return (
    x.algorithm === "sha256-bytes@1" &&
    y.algorithm === x.algorithm &&
    /^sha256:[0-9a-f]{64}$/.test(x.digest) &&
    x.digest === y.digest
  );
}
export const verifyCommitment = (bytes: string, expected: unknown) => sameCommitment(commit(bytes), expected);
