import { assertEvent } from "./discovery";
import { eventHash, signEvent, verifyEvent } from "./nostr";
import { SWAP_PROFILE } from "./constants";
import type { Event } from "./nostr";
import type {
  OpenedPeerMessage,
  PeerMessage,
  PrivateTransportPort,
  RelayPort,
  RelayFilter,
  Unsubscribe,
} from "./runtime";

/** The longest a read waits on the relays. */
export const QUERY_MAX_WAIT_MS = 5000;
/** After the first relay answers a read, how long the others get to add theirs. */
export const QUERY_GRACE_MS = 300;

export type WithSecret = <T>(
  work: (secret: Uint8Array) => Promise<T>,
) => Promise<T>;
async function makePool() {
  const { SimplePool } = await import("nostr-tools/pool");
  const pool = new SimplePool({ enableReconnect: true });
  // Relays resend the same events on every query; check them with the
  // verifier that remembers good signatures instead of nostr-tools' own.
  pool.verifyEvent = (event) => verifyEvent(event);
  return pool;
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
  /**
   * Reads from every relay at once and answers once the first relay has sent
   * all it holds, giving the others a short grace to add theirs, so one slow
   * relay doesn't hold up every read. What a slower relay alone holds comes
   * in on the next read.
   */
  async query(filter: RelayFilter): Promise<Event[]> {
    const pool = await this.connection();
    return new Promise((resolve) => {
      const events = new Map<string, Event>(),
        closers: { close(): void }[] = [];
      let done = false,
        finished = 0,
        grace: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(grace);
        clearTimeout(limit);
        closers.forEach((sub) => sub.close());
        resolve([...events.values()]);
      };
      const limit = setTimeout(finish, QUERY_MAX_WAIT_MS);
      // A relay that answers starts the grace; one that fails doesn't, so a
      // dead relay can't cut the others short.
      const settle = (answered: boolean) => {
        finished += 1;
        if (finished === this.urls.length) finish();
        else if (answered) grace ??= setTimeout(finish, QUERY_GRACE_MS);
      };
      for (const url of this.urls) {
        let settled = false;
        const once = (answered: boolean) => {
          if (settled || done) return;
          settled = true;
          settle(answered);
        };
        pool
          .ensureRelay(url, { connectionTimeout: QUERY_MAX_WAIT_MS })
          .then((relay) => {
            if (done) return;
            closers.push(
              relay.subscribe([filter], {
                onevent: (event) => {
                  if (!done) events.set(event.id, event);
                },
                oneose: () => once(true),
                onclose: () => once(false),
                eoseTimeout: QUERY_MAX_WAIT_MS,
              }),
            );
          })
          .catch(() => once(false));
      }
    });
  }
  subscribe(filter: RelayFilter, onEvent: (event: Event) => void): Unsubscribe {
    let stopped = false,
      closer: { close(): void } | undefined;
    void this.connection().then((pool) => {
      if (stopped) return;
      // The pool resubscribes after a dropped connection.
      closer = pool.subscribe(this.urls, filter, { onevent: onEvent });
    });
    return () => {
      stopped = true;
      closer?.close();
    };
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

const OPENED_LIMIT = 2000;

/** NIP-59 unsigned rumor containing an author-signed application envelope. */
export function giftWrapTransport(
  pubkey: string,
  withSecret: WithSecret,
  relays: RelayPort,
): PrivateTransportPort {
  const opened = new Map<string, OpenedPeerMessage | null>();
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
    watch(onMessage: () => void): Unsubscribe | undefined {
      // Wraps carry a randomized past timestamp (NIP-59), so `since` can't
      // pick out new ones: ask for none stored, then every new one live.
      return relays.subscribe?.(
        { kinds: [1059], "#p": [pubkey], limit: 0 },
        () => onMessage(),
      );
    },
    async inbox(since?: number): Promise<OpenedPeerMessage[]> {
      const { unwrapEvent } = await import("nostr-tools/nip59");
      const wraps = await relays.query({
        kinds: [1059],
        "#p": [pubkey],
        ...(since === undefined ? {} : { since }),
        limit: 1000,
      });
      // Opening a wrap decrypts and verifies it, and the inbox is re-read on
      // every refresh. Remember each wrap's outcome by an id checked against
      // its content, so a relay can't pass different bytes off under it.
      const genuine = wraps.filter((wrap) => {
        try {
          return wrap.id === eventHash(wrap);
        } catch {
          return false;
        }
      });
      const fresh = genuine.filter((wrap) => !opened.has(wrap.id));
      if (fresh.length)
        await withSecret(async (secret) => {
          for (const wrap of fresh) opened.set(wrap.id, open(wrap, secret));
        });
      while (opened.size > OPENED_LIMIT)
        opened.delete(opened.keys().next().value as string);
      const messages: OpenedPeerMessage[] = [];
      for (const wrap of genuine) {
        const message = opened.get(wrap.id);
        if (message) messages.push(message);
      }
      return messages;

      function open(wrap: Event, secret: Uint8Array): OpenedPeerMessage | null {
        try {
          // Bound ciphertext size before decryption; padding adds overhead to the application limit.
          if (wrap.content.length > 131_072) return null;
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
            return null;
          return { sender: signed.pubkey, message };
        } catch {
          /* Malformed or foreign envelopes have no authority. */
          return null;
        }
      }
    },
  };
}
