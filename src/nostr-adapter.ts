import { assertEvent } from "./discovery";
import { signEvent } from "./nostr";
import { SWAP_PROFILE } from "./constants";
import type { Event } from "./nostr";
import type {
  OpenedPeerMessage,
  PeerMessage,
  PrivateTransportPort,
  RelayPort,
  RelayFilter,
} from "./runtime";

export type WithSecret = <T>(
  work: (secret: Uint8Array) => Promise<T>,
) => Promise<T>;
async function makePool() {
  const { SimplePool } = await import("nostr-tools/pool");
  return new SimplePool({ enableReconnect: true });
}

/** Optional Nostr transport adapter. Pools are loaded lazily; importing the engine opens no sockets. */
export class NostrRelayAdapter implements RelayPort {
  private pool?: ReturnType<typeof makePool>;
  constructor(private readonly urls: string[]) {
    if (
      !urls.length ||
      urls.length > 8 ||
      urls.some((url) => !/^wss?:\/\//.test(url))
    )
      throw new Error("Configure one to eight Nostr relays");
  }
  private async connection() {
    return (this.pool ??= makePool());
  }
  async query(filter: RelayFilter): Promise<Event[]> {
    return (await this.connection()).querySync(this.urls, filter, {
      maxWait: 5000,
    });
  }
  async publish(event: Event): Promise<void> {
    assertEvent(event);
    try {
      await Promise.any(
        (await this.connection()).publish(this.urls, event, { maxWait: 5000 }),
      );
    } catch (error) {
      // Say why each relay refused rather than "All promises were rejected".
      const reasons =
        error instanceof AggregateError
          ? error.errors.map((e) =>
              e instanceof Error ? e.message : String(e),
            )
          : [error instanceof Error ? error.message : String(error)];
      throw new Error(
        `No relay accepted the event (${[...new Set(reasons)].join("; ")})`,
      );
    }
  }
  async close(): Promise<void> {
    const pool = this.pool ? await this.pool : undefined;
    pool?.close(this.urls);
    pool?.destroy();
    this.pool = undefined;
  }
}

/** NIP-59 unsigned rumor containing an author-signed application envelope. */
export function giftWrapTransport(
  pubkey: string,
  withSecret: WithSecret,
  relays: RelayPort,
): PrivateTransportPort {
  return {
    async send(message: PeerMessage): Promise<void> {
      const { wrapEvent } = await import("nostr-tools/nip59");
      await withSecret(async (secret) => {
        const signed = signEvent(
          {
            kind: 7310,
            created_at: Math.floor(Date.now() / 1000),
            tags: [],
            content: JSON.stringify(message),
          },
          secret,
        );
        if (signed.pubkey !== pubkey || !message.participants.includes(pubkey))
          throw new Error("Private message signing identity changed");
        const wraps = message.participants.map((recipient) =>
          wrapEvent(
            {
              kind: 7310,
              created_at: signed.created_at,
              tags: [],
              content: JSON.stringify(signed),
            },
            secret,
            recipient,
          ),
        );
        await Promise.all(wraps.map((wrap) => relays.publish(wrap)));
      });
    },
    async inbox(): Promise<OpenedPeerMessage[]> {
      const { unwrapEvent } = await import("nostr-tools/nip59");
      const wraps = await relays.query({
        kinds: [1059],
        "#p": [pubkey],
        limit: 1000,
      });
      return withSecret(async (secret) => {
        const messages: OpenedPeerMessage[] = [];
        for (const wrap of wraps) {
          try {
            // Bound ciphertext size before decryption; padding adds overhead to the application limit.
            if (wrap.content.length > 131_072) continue;
            const rumor = unwrapEvent(wrap, secret),
              signed = JSON.parse(rumor.content) as Event;
            assertEvent(signed);
            const message = JSON.parse(signed.content) as PeerMessage;
            if (
              rumor.kind !== 7310 ||
              signed.kind !== 7310 ||
              rumor.pubkey !== signed.pubkey ||
              message.version !== 1 ||
              message.profile !== SWAP_PROFILE ||
              !Array.isArray(message.participants) ||
              message.participants.length !== 2 ||
              new Set(message.participants).size !== 2 ||
              !message.participants.includes(pubkey) ||
              !message.participants.includes(signed.pubkey) ||
              typeof message.bytes !== "string" ||
              message.bytes.length > 32_768 ||
              !/^[0-9a-f]{64}$/.test(message.root)
            )
              continue;
            messages.push({ sender: signed.pubkey, message });
          } catch {
            /* Malformed or foreign envelopes have no authority. */
          }
        }
        return messages;
      });
    },
  };
}
