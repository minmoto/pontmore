/**
 * Node.js adapters for running Pontmore clients on a server, such as an
 * always-on agent. Import from `@minmoto/pontmore/node`; the main entry stays
 * free of Node built-ins so React Native and browsers can load it.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { schnorr } from "@noble/curves/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { commit } from "./commitments.js";
import { EventKind } from "./constants.js";
import { assertEvent, parseDescriptor, tagValue } from "./discovery.js";
import { signEvent, type Event, type EventTemplate } from "./nostr.js";
import { NostrRelayAdapter, giftWrapTransport } from "./nostr-adapter.js";
import type { WithSecret } from "./nostr-adapter.js";
import type { EscrowPort, RelayPort, RuntimePorts, StoragePort, WalletPort } from "./runtime.js";
import { NativeRequestMethod, httpAuthTemplate } from "./service.js";

/** A key that signs for one identity. The secret is copied per use and zeroed after. */
export interface SecretKeySigner {
  pubkey: string;
  sign(template: EventTemplate): Promise<Event>;
  withSecret: WithSecret;
}

/** Signs with a 32-byte secret key given as 64 hex characters. */
export function secretKeySigner(secretHex: string): SecretKeySigner {
  if (!/^[0-9a-f]{64}$/i.test(secretHex)) throw new Error("The secret key must be 64 hex characters");
  const secret = hexToBytes(secretHex.toLowerCase());
  const pubkey = bytesToHex(schnorr.getPublicKey(secret));
  const withSecret: WithSecret = async (work) => {
    const copy = secret.slice();
    try {
      return await work(copy);
    } finally {
      copy.fill(0);
    }
  };
  return {
    pubkey,
    withSecret,
    sign: (template) => withSecret(async (key) => signEvent(template, key)),
  };
}

/** A new random secret key, as hex. Store it like any other private key. */
export const generateSecretKey = (): string => bytesToHex(schnorr.utils.randomPrivateKey());

/**
 * Keeps each record as a JSON file under `directory/<pubkey>`, readable only
 * by this user. Swap records hold private payment details: put the directory
 * on encrypted storage and back it up. Writes are atomic.
 */
export function fileStorage(directory: string, pubkey: string): StoragePort {
  const folder = join(directory, pubkey);
  const path = (name: string) => join(folder, `${commit(name).digest.slice(7)}.json`);
  let ready: Promise<unknown> | undefined;
  return {
    async read<T>(name: string): Promise<T | null> {
      try {
        return JSON.parse(await readFile(path(name), "utf8")) as T;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async write<T>(name: string, value: T): Promise<void> {
      await (ready ??= mkdir(folder, { recursive: true, mode: 0o700 }));
      const target = path(name),
        temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
      await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
      await rename(temporary, target);
    },
  };
}

/**
 * The API base an escrow's endpoints live under, from its descriptor: the
 * service schema URL without `/pontmore/services/<key>/v1/openapi.json`.
 */
export function escrowBaseUrl(descriptor: Event, now = Math.floor(Date.now() / 1000)): string {
  const { schemaUrl } = parseDescriptor(descriptor, now);
  const match = /^(https:\/\/.+)\/pontmore\/services\/[0-9a-f]{64}\/v1\/openapi\.json$/.exec(schemaUrl);
  if (!match) throw new Error("This escrow's service schema isn't at a known path");
  return match[1];
}

/** An escrow service an agent can name in its offers. */
export interface EscrowService {
  /** The descriptor address offers carry, `30361:<escrow>:<id>`. */
  address: string;
  /** The key that settles disputes, which offers must name. */
  resolver: string;
  /** Where the escrow's endpoints live, for `httpEscrowPort`. */
  baseUrl: string;
  descriptor: Event;
}

/**
 * Lightning escrows announced on the relays whose service schema answers
 * and names the descriptor's key as the escrow. Pass `baseUrl` to keep only
 * one operator's: Minmo's apps list an agent only if its escrow is served by
 * the API they use, `https://api.minmo.to/api/v1` in production.
 */
export async function discoverEscrows(
  relays: RelayPort,
  options: { baseUrl?: string; fetch?: typeof fetch; now?: number } = {},
): Promise<EscrowService[]> {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const wanted = options.baseUrl?.replace(/\/+$/, "");
  const events = await relays.query({
    kinds: [EventKind.ESCROW_DESCRIPTOR],
    "#t": ["pontmore-network:lightning"],
    limit: 200,
  });
  const latest = new Map<string, Event>();
  for (const event of events) {
    try {
      assertEvent(event);
      const key = `${event.pubkey}:${tagValue(event, "d")}`,
        old = latest.get(key);
      if (!old || event.created_at > old.created_at || (event.created_at === old.created_at && event.id < old.id))
        latest.set(key, event);
    } catch {
      /* Untrusted relay events are independent. */
    }
  }
  const services: EscrowService[] = [];
  for (const descriptor of latest.values()) {
    try {
      const baseUrl = escrowBaseUrl(descriptor, now);
      if (wanted && baseUrl !== wanted) continue;
      const response = await (options.fetch ?? fetch)(parseDescriptor(descriptor, now).schemaUrl);
      if (!response.ok) continue;
      const schema = (await response.json()) as {
        "x-pontmore-authorities"?: { escrow?: string; resolver?: string };
      };
      const authorities = schema["x-pontmore-authorities"];
      if (authorities?.escrow !== descriptor.pubkey || !/^[0-9a-f]{64}$/.test(authorities.resolver ?? "")) continue;
      services.push({
        address: `30361:${descriptor.pubkey}:${tagValue(descriptor, "d")}`,
        resolver: authorities.resolver!,
        baseUrl,
        descriptor,
      });
    } catch {
      /* An escrow that doesn't answer can't take swaps. */
    }
  }
  return services;
}

/** Calls a Minmo-style escrow over HTTPS, signing every request with NIP-98. */
export function httpEscrowPort(options: {
  baseUrl: string;
  sign: (template: EventTemplate) => Promise<Event>;
  fetch?: typeof fetch;
}): EscrowPort {
  const base = options.baseUrl.replace(/\/+$/, "");
  const call = async <T>(path: string, input: unknown): Promise<T> => {
    const url = `${base}${path}`,
      body = JSON.stringify(input);
    const auth = await options.sign(
      httpAuthTemplate(url, NativeRequestMethod.POST, Math.floor(Date.now() / 1000), body),
    );
    const response = await (options.fetch ?? fetch)(url, {
      method: NativeRequestMethod.POST,
      body,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString("base64")}`,
      },
    });
    const data = (await response.json().catch(() => ({}))) as { message?: unknown };
    if (!response.ok)
      throw new Error(typeof data.message === "string" ? data.message : `Escrow request failed (${response.status})`);
    return data as T;
  };
  return {
    quote: (input) => call("/pontmore/execution/quote", input),
    execute: (input) => call("/pontmore/execution", input),
    closeUnfunded: (input) => call("/pontmore/execution/close-unfunded", input),
  };
}

export interface NodePortsOptions {
  /** The agent's or customer's secret key, as 64 hex characters. */
  secretKey: string;
  /** One to eight `wss://` relays. Include the escrow operator's relay. */
  relays: string[];
  /** Where swap records are kept. */
  dataDir: string;
  /** The escrow's API base, from `escrowBaseUrl`. */
  escrowUrl: string;
  wallet: WalletPort;
  clock?: () => number;
}

/** Every port a `RelaySwapEngine` or `PontmoreAgent` needs, for a Node.js process. */
export function nodePorts(options: NodePortsOptions): RuntimePorts {
  const signer = secretKeySigner(options.secretKey);
  const relays = new NostrRelayAdapter(options.relays);
  return {
    pubkey: signer.pubkey,
    sign: signer.sign,
    relays,
    privateTransport: giftWrapTransport(signer.pubkey, signer.withSecret, relays),
    storage: fileStorage(options.dataDir, signer.pubkey),
    escrow: httpEscrowPort({ baseUrl: options.escrowUrl, sign: signer.sign }),
    wallet: options.wallet,
    ...(options.clock ? { clock: options.clock } : {}),
  };
}
