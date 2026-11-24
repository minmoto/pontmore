import { describe, expect, it } from "bun:test";
import {
  actionTemplate,
  commit,
  Direction,
  EventKind,
  httpAuthTemplate,
  NativeRequestMethod,
  OfferStatus,
  offerTemplate,
  parseOffer,
  parseRoot,
  reconstruct,
  rootTemplate,
  signEvent,
  SwapAction,
  SwapStatus,
  verifyCommitment,
  verifyEvent,
  verifyHttpAuth,
  matchOffers,
  offerFits,
  type Event,
} from "./index";

const keys = [1, 2, 3, 4].map((n) => new Uint8Array(32).fill(n));
const pubkeys = keys.map(
  (key) =>
    signEvent({ kind: 0, created_at: 1, tags: [], content: "" }, key).pubkey,
);
const [agent, customer, escrow, resolver] = pubkeys;
const timestamp = 1_800_000_000;
function fixture(direction = Direction.FIAT_TO_BTC) {
  const root = signEvent(
    rootTemplate({
      agent,
      customer,
      escrow,
      resolver,
      descriptorId: "a".repeat(64),
      descriptorAddress: `30361:${escrow}:test`,
      createdAt: timestamp,
      expiresAt: timestamp + 120,
      commitments: { private_terms: commit("private") },
      terms: {
        direction,
        fiat: { currency: "KES", amount: "1000" },
        bitcoin: { amount: "10000", unit: "sat", network: "lightning" },
        payment_channel: "mpesa-ke-kes@1",
        deadlines: {
          fiat_pay_by: timestamp + 600,
          fiat_confirm_by: timestamp + 1200,
        },
      },
    }),
    keys[1],
  );
  const actions: Event[] = [];
  const append = (
    action: SwapAction,
    signer: number,
    data?: Record<string, unknown>,
    at = timestamp + actions.length + 1,
  ) => {
    const event = signEvent(
      actionTemplate(root.id, actions.at(-1)?.id ?? root.id, action, at, data),
      keys[signer],
    );
    actions.push(event);
    return event;
  };
  return {
    root,
    actions,
    append,
    state: () => reconstruct(parseRoot(root), actions),
  };
}
describe("experimental Pontmore native coordination", () => {
  for (const direction of Object.values(Direction)) {
    it(`settles ${direction} from real participant signatures, independent of arrival order`, () => {
      const f = fixture(direction),
        sender = direction === Direction.FIAT_TO_BTC ? 1 : 0,
        receiver = 1 - sender;
      f.append(SwapAction.ACCEPT, 0);
      f.append(SwapAction.SECURE, 2);
      f.append(SwapAction.FIAT_SENT, sender, {
        payment_reference: commit("private receipt"),
      });
      f.append(SwapAction.FIAT_CONFIRMED, receiver, {
        payment_reference: commit("private receipt"),
      });
      f.append(SwapAction.AUTHORIZE_SETTLEMENT, receiver);
      f.append(SwapAction.SETTLE, 2);
      expect(f.state().status).toBe(SwapStatus.SETTLED);
      expect(reconstruct(parseRoot(f.root), [...f.actions].reverse()).tip).toBe(
        f.actions.at(-1)!.id,
      );
      expect(
        reconstruct(parseRoot(f.root), [...f.actions, ...f.actions]).status,
      ).toBe(SwapStatus.SETTLED);
      f.append(SwapAction.REFUND, 2);
      expect(f.state().status).toBe(SwapStatus.SETTLED);
      expect(f.state().rejected).toHaveLength(1);
    });
    it(`refunds ${direction} only after the deadline and provider authorization`, () => {
      const f = fixture(direction);
      f.append(SwapAction.ACCEPT, 0);
      f.append(SwapAction.SECURE, 2);
      f.append(
        SwapAction.AUTHORIZE_REFUND,
        direction === Direction.FIAT_TO_BTC ? 0 : 1,
        undefined,
        timestamp + 600,
      );
      f.append(SwapAction.REFUND, 2, undefined, timestamp + 601);
      expect(f.state().status).toBe(SwapStatus.REFUNDED);
    });
  }
  describe("Minmo deviation: receiver confirms before fiat_sent", () => {
    for (const direction of Object.values(Direction)) {
      const sender = direction === Direction.FIAT_TO_BTC ? 1 : 0,
        receiver = 1 - sender;
      it(`settles ${direction} when the receiver confirms straight from secured`, () => {
        const f = fixture(direction);
        f.append(SwapAction.ACCEPT, 0);
        f.append(SwapAction.SECURE, 2);
        f.append(SwapAction.FIAT_CONFIRMED, receiver, {
          payment_reference: commit("provider receipt"),
        });
        expect(f.state().status).toBe(SwapStatus.FIAT_CONFIRMED);
        expect(f.state().paymentReference).toEqual(commit("provider receipt"));
        f.append(SwapAction.AUTHORIZE_SETTLEMENT, receiver);
        f.append(SwapAction.SETTLE, 2);
        expect(f.state().status).toBe(SwapStatus.SETTLED);
        expect(f.state().rejected).toHaveLength(0);
      });
      it(`rejects a late fiat_sent and refunds after an early ${direction} confirmation`, () => {
        const f = fixture(direction);
        f.append(SwapAction.ACCEPT, 0);
        f.append(SwapAction.SECURE, 2);
        f.append(SwapAction.FIAT_CONFIRMED, receiver, {
          payment_reference: "MPESA-QWE123",
        });
        f.append(SwapAction.FIAT_SENT, sender, {
          payment_reference: "MPESA-QWE123",
        });
        expect(f.state().status).toBe(SwapStatus.FIAT_CONFIRMED);
        expect(f.state().rejected).toHaveLength(1);

        const g = fixture(direction);
        g.append(SwapAction.ACCEPT, 0);
        g.append(SwapAction.SECURE, 2);
        g.append(SwapAction.FIAT_CONFIRMED, receiver, {
          payment_reference: "MPESA-QWE123",
        });
        // The bitcoin provider is the fiat receiver in both directions.
        g.append(
          SwapAction.AUTHORIZE_REFUND,
          receiver,
          undefined,
          timestamp + 700,
        );
        expect(g.state().status).toBe(SwapStatus.FIAT_CONFIRMED);
        expect(g.state().rejected).toHaveLength(1);
      });
    }
    it("still lets only the fiat receiver confirm from secured", () => {
      const f = fixture();
      f.append(SwapAction.ACCEPT, 0);
      f.append(SwapAction.SECURE, 2);
      f.append(SwapAction.FIAT_CONFIRMED, 1, {
        payment_reference: "MPESA-QWE123",
      });
      expect(f.state().status).toBe(SwapStatus.SECURED);
      expect(f.state().rejected).toHaveLength(1);
    });
    it("requires a valid reference and the deadline when confirming from secured", () => {
      for (const [data, at] of [
        [{ payment_reference: "254712345678 paid" }, undefined],
        [{}, undefined],
        [{ payment_reference: "MPESA-QWE123", note: "x" }, undefined],
        [{ payment_reference: "MPESA-QWE123" }, timestamp + 1200],
      ] as const) {
        const f = fixture();
        f.append(SwapAction.ACCEPT, 0);
        f.append(SwapAction.SECURE, 2);
        f.append(SwapAction.FIAT_CONFIRMED, 0, { ...data }, at);
        expect(f.state().status).toBe(SwapStatus.SECURED);
      }
    });
    it("still requires the sender's reference once fiat_sent is recorded", () => {
      const f = fixture();
      f.append(SwapAction.ACCEPT, 0);
      f.append(SwapAction.SECURE, 2);
      f.append(SwapAction.FIAT_SENT, 1, { payment_reference: "MPESA-AAA111" });
      f.append(SwapAction.FIAT_CONFIRMED, 0, {
        payment_reference: "MPESA-BBB222",
      });
      expect(f.state().status).toBe(SwapStatus.FIAT_SENT);
    });
    it("cannot confirm before the escrow is secured", () => {
      const f = fixture();
      f.append(SwapAction.ACCEPT, 0);
      f.append(SwapAction.FIAT_CONFIRMED, 0, {
        payment_reference: "MPESA-QWE123",
      });
      expect(f.state().status).toBe(SwapStatus.ACCEPTED);
    });
  });
  it("rejects forged, altered and unauthorized actions", () => {
    const f = fixture();
    f.append(SwapAction.ACCEPT, 1);
    expect(f.state().status).toBe(SwapStatus.PROPOSED);
    expect(f.state().rejected).toHaveLength(1);
    const changed = {
      ...f.root,
      content: f.root.content.replace('"1000"', '"2000"'),
    };
    expect(verifyEvent(changed)).toBe(false);
    expect(() => parseRoot(changed)).toThrow();
  });
  it("freezes valid sibling actions without choosing by arrival order", () => {
    const f = fixture();
    const accept = signEvent(
      actionTemplate(f.root.id, f.root.id, SwapAction.ACCEPT, timestamp + 1),
      keys[0],
    );
    const cancel = signEvent(
      actionTemplate(f.root.id, f.root.id, SwapAction.CANCEL, timestamp + 2),
      keys[1],
    );
    for (const events of [
      [accept, cancel],
      [cancel, accept],
    ]) {
      const state = reconstruct(parseRoot(f.root), events);
      expect(state.forked).toBe(true);
      expect(state.tip).toBe(f.root.id);
      expect(state.forkIds).toHaveLength(2);
    }
  });
  it("freezes disputed progress and requires the bound resolver", () => {
    const f = fixture();
    f.append(SwapAction.ACCEPT, 0);
    f.append(SwapAction.SECURE, 2);
    f.append(SwapAction.OPEN_DISPUTE, 1, { class: "fiat_not_received" });
    f.append(SwapAction.RESOLVE_DISPUTE, 3, {
      policy: "minmo/manual-review@1",
      effect: "authorize_refund",
    });
    f.append(SwapAction.REFUND, 2);
    expect(f.state().status).toBe(SwapStatus.REFUNDED);
  });
  it("hashes exact bytes rather than equivalent JSON", () => {
    expect(verifyCommitment('{"a":1}', commit('{ "a": 1 }'))).toBe(false);
  });
  it("binds HTTP auth to exact URL, method, body and timestamp", () => {
    const url = "https://api.minmo.to/api/v1/pontmore/quotes",
      body = '{"amount":"1000"}';
    const auth = signEvent(
      httpAuthTemplate(url, NativeRequestMethod.POST, timestamp, body),
      keys[1],
    );
    expect(verifyHttpAuth(auth, url, "POST", timestamp, body)).toBe(customer);
    for (const [u, m, t, b] of [
      [url + "?x=1", "POST", timestamp, body],
      [url, "GET", timestamp, body],
      [url, "POST", timestamp + 61, body],
      [url, "POST", timestamp, body + " "],
    ] as const)
      expect(() => verifyHttpAuth(auth, u, m, t, b)).toThrow();
  });
  it("filters expiring signed offers and keeps withdrawal authoritative", () => {
    const offer = {
      direction: Direction.FIAT_TO_BTC,
      currency: "KES",
      price: "10000000",
      minFiat: "100",
      maxFiat: "10000",
      channels: ["mpesa-ke-kes@1"],
      network: "mainnet",
      layer: "lightning",
      descriptorAddress: `30361:${escrow}:test`,
      resolver,
      expiresAt: timestamp + 180,
      status: OfferStatus.PENDING,
      automated: false,
    };
    const live = signEvent(offerTemplate(offer, timestamp), keys[0]);
    const input = {
      currency: "KES",
      direction: Direction.FIAT_TO_BTC,
      amount: "1000",
      network: "mainnet",
      layer: "lightning",
    };
    expect(matchOffers([live], input, timestamp)).toHaveLength(1);
    expect(matchOffers([live], input, timestamp + 180)).toHaveLength(0);
    // Outside the agent's limits it doesn't match, but it's still listed.
    expect(
      matchOffers([live], { ...input, amount: "50" }, timestamp),
    ).toHaveLength(0);
    const { amount: _, ...anyAmount } = input;
    expect(matchOffers([live], anyAmount, timestamp)).toHaveLength(1);
    expect(offerFits(offer, "100")).toBe(true);
    expect(offerFits(offer, "10000.01")).toBe(false);
    expect(() =>
      parseOffer({ ...live, content: "changed" }, timestamp),
    ).toThrow();
    const withdrawn = signEvent(
      offerTemplate({ ...offer, status: OfferStatus.CANCELLED }, timestamp + 1),
      keys[0],
    );
    expect(matchOffers([live, withdrawn], input, timestamp + 1)).toHaveLength(
      0,
    );
  });
});
