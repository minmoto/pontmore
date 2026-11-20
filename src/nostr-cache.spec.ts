import { describe, expect, it } from "bun:test";
import { schnorr } from "@noble/curves/secp256k1";
import { bytesToHex } from "@noble/hashes/utils";
import {
  PrivateMessageKind,
  SWAP_PROFILE,
  giftWrapTransport,
  signEvent,
  verifyEvent,
  type Event,
  type RelayPort,
} from "./index";

const key = () => schnorr.utils.randomPrivateKey();
const pub = (secret: Uint8Array) => bytesToHex(schnorr.getPublicKey(secret));

describe("verifyEvent", () => {
  it("keeps rejecting altered events after the original verified", () => {
    const secret = key();
    const event = signEvent(
      { kind: 1, created_at: 1_800_000_000, tags: [], content: "a" },
      secret,
    );
    expect(verifyEvent(event)).toBe(true);
    expect(verifyEvent(event)).toBe(true);
    expect(verifyEvent({ ...event, content: "b" })).toBe(false);
    const other = signEvent(
      { kind: 1, created_at: 1_800_000_000, tags: [], content: "a" },
      key(),
    );
    expect(verifyEvent({ ...event, sig: other.sig })).toBe(false);
    expect(verifyEvent({ ...other, pubkey: event.pubkey })).toBe(false);
  });
});

describe("giftWrapTransport inbox", () => {
  const setup = () => {
    const sender = key(),
      recipient = key();
    const published: Event[] = [];
    const relays: RelayPort = {
      query: async () => [...published],
      publish: async (event) => {
        published.push(event);
      },
    };
    let unlocks = 0;
    const withSecret =
      (secret: Uint8Array) =>
      async <T>(work: (s: Uint8Array) => Promise<T>) => {
        unlocks++;
        return work(secret);
      };
    const outbox = giftWrapTransport(pub(sender), withSecret(sender), relays);
    const inbox = giftWrapTransport(
      pub(recipient),
      withSecret(recipient),
      relays,
    );
    const message = (bytes: string) => ({
      version: 1 as const,
      profile: SWAP_PROFILE,
      kind: PrivateMessageKind.RECORD,
      root: "ab".repeat(32),
      participants: [pub(sender), pub(recipient)],
      bytes,
    });
    return {
      published,
      inbox,
      unlocks: () => unlocks,
      send: (bytes: string) => outbox.send(message(bytes)),
      sender: pub(sender),
    };
  };

  it("opens each wrap once and needs no key when nothing is new", async () => {
    const t = setup();
    await t.send("one");
    const before = t.unlocks();
    const first = await t.inbox.inbox();
    expect(first.map((m) => m.message.bytes)).toEqual(["one"]);
    expect(first[0].sender).toBe(t.sender);
    expect(t.unlocks()).toBe(before + 1);

    expect((await t.inbox.inbox()).map((m) => m.message.bytes)).toEqual([
      "one",
    ]);
    expect(t.unlocks()).toBe(before + 1);

    await t.send("two");
    const afterSend = t.unlocks();
    expect((await t.inbox.inbox()).map((m) => m.message.bytes).sort()).toEqual([
      "one",
      "two",
    ]);
    expect(t.unlocks()).toBe(afterSend + 1);
  });

  it("ignores bytes passed off under an opened wrap's id", async () => {
    const t = setup();
    await t.send("one");
    await t.inbox.inbox();
    const wraps = t.published.filter((e) => e.tags.some((g) => g[0] === "p"));
    for (const wrap of wraps)
      t.published.push({
        ...wrap,
        content: wrap.content.slice(0, -4) + "AAAA",
      });
    expect((await t.inbox.inbox()).map((m) => m.message.bytes)).toEqual([
      "one",
    ]);
  });
});
