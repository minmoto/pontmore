import { sha256 } from "@noble/hashes/sha256";
import { utf8ToBytes, bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { schnorr } from "@noble/curves/secp256k1";
export interface IdentityRotationProof {
  oldPubkey: string;
  newPubkey: string;
  timestamp: number;
  newSignature: string;
  oldSignature?: string;
}
export function identityRotationStatement(
  oldPubkey: string,
  newPubkey: string,
  timestamp: number,
): string {
  if (
    !/^[0-9a-f]{64}$/.test(oldPubkey) ||
    !/^[0-9a-f]{64}$/.test(newPubkey) ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0
  )
    throw new Error("Invalid identity rotation");
  return `minmo-identity-rotation:v1\n${oldPubkey}\n${newPubkey}\n${timestamp}`;
}
export function identityRotationHash(
  proof: Pick<IdentityRotationProof, "oldPubkey" | "newPubkey" | "timestamp">,
): string {
  return bytesToHex(
    sha256(
      utf8ToBytes(
        identityRotationStatement(
          proof.oldPubkey,
          proof.newPubkey,
          proof.timestamp,
        ),
      ),
    ),
  );
}
export function signIdentityRotation(
  proof: Pick<IdentityRotationProof, "oldPubkey" | "newPubkey" | "timestamp">,
  secret: Uint8Array,
): string {
  return bytesToHex(
    schnorr.sign(hexToBytes(identityRotationHash(proof)), secret),
  );
}
export function verifyIdentityRotationSignature(
  proof: IdentityRotationProof,
  signature: string | undefined,
  pubkey: string,
): boolean {
  try {
    return (
      typeof signature === "string" &&
      /^[0-9a-f]{128}$/.test(signature) &&
      schnorr.verify(signature, identityRotationHash(proof), pubkey)
    );
  } catch {
    return false;
  }
}
