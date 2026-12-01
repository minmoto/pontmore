import { describe, expect, it } from "bun:test";
import {
  CoordinationClient,
  Direction,
  EventKind,
  INBOX_LOOKBACK_SECS,
  NativeRequestMethod,
  OfferStatus,
  PaymentOutcome,
  RelaySwapEngine,
  MAX_QUOTE_WINDOW_SECS,
  SENDER_SENT_REFERENCE,
  SERVICE_VERSION,
  SWAP_PROFILE,
  SwapAction,
  SwapStatus,
  UNFUNDED_CLOSURE,
  actionTemplate,
  commit,
  offerTemplate,
  parseRoot,
  reconstruct,
  rootTemplate,
  signEvent,
  validateRecord,
  type Event,
  type OpenedPeerMessage,
  type PeerMessage,
  type NativeExecutionRequest,
  type NativeQuoteRequest,
  type NativeSwapRecord,
  type RelayFilter,
  type RuntimePorts,
  type StoragePort,
} from "./index";

const secrets = [1, 2, 3, 4].map((n) => new Uint8Array(32).fill(n));
const pubkeys = secrets.map(
  (sk) =>
    signEvent({ kind: 0, created_at: 1, tags: [], content: "" }, sk).pubkey,
);
const [agent, customer, escrow, resolver] = pubkeys;
const time = 1_800_000_000;
const descriptor = signEvent(
  {
    kind: EventKind.ESCROW_DESCRIPTOR,
    created_at: time - 100,
    tags: [
      ["d", "test"],
      ["t", "pontmore-network:lightning"],
    ],
    content: JSON.stringify({
      version: 1,
      escrow_type: "custodial_escrow",
      networks: ["lightning"],
      expires_at: time + 10_000,
      service: {
        schema: {
          type: "openapi",
          url: "https://escrow.example/v1/schema.json",
        },
      },
    }),
  },
  secrets[2],
);
const offer = signEvent(
  offerTemplate(
    {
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
      expiresAt: time + 180,
      status: OfferStatus.PENDING,
      automated: false,
    },
    time,
  ),
  secrets[0],
);
function memory(): StoragePort {
  const values = new Map<string, string>();
  return {
    read: async <T>(key: string) =>
      values.has(key) ? (JSON.parse(values.get(key)!) as T) : null,
    write: async (key, value) => {
      values.set(key, JSON.stringify(value));
    },
  };
}
function fixture() {
  const publicEvents: Event[] = [descriptor, offer],
    mailbox: { sender: string; message: PeerMessage }[] = [],
    quoteRequests: NativeQuoteRequest[] = [],
    executions: NativeExecutionRequest[] = [];
  let descriptorReads = 0;
  const stores = [memory(), memory()];
  let publicationFailure = false,
    funded = false,
    payments = 0,
    quoteExpiresAt = time + 120,
    now = time + 1;
  const ports = (identity: number): RuntimePorts => ({
    pubkey: pubkeys[identity],
    sign: async (template) => signEvent(template, secrets[identity]),
    storage: stores[identity],
    clock: () => now,
    relays: {
      query: async (filter) => {
        if (filter.kinds?.includes(descriptor.kind)) descriptorReads++;
        return publicEvents.filter(
          (e) =>
            (!filter.kinds || filter.kinds.includes(e.kind)) &&
            (!filter.authors || filter.authors.includes(e.pubkey)) &&
            (!filter["#e"] ||
              e.tags.some(
                (t) => t[0] === "e" && filter["#e"]!.includes(t[1]),
              )) &&
            (!filter["#d"] ||
              e.tags.some((t) => t[0] === "d" && filter["#d"]!.includes(t[1]))),
        );
      },
      publish: async (event) => {
        if (publicationFailure) throw new Error("relay offline");
        if (!publicEvents.some((e) => e.id === event.id))
          publicEvents.push(event);
      },
    },
    privateTransport: {
      send: async (message) => {
        mailbox.push({
          sender: pubkeys[identity],
          message: JSON.parse(JSON.stringify(message)),
        });
      },
      inbox: async () =>
        mailbox.filter((m) =>
          m.message.participants.includes(pubkeys[identity]),
        ),
    },
    escrow: {
      quote: async (input) => {
        quoteRequests.push(input);
        const terms = {
          direction: Direction.FIAT_TO_BTC,
          fiat: { currency: "KES", amount: input.fiatAmount },
          bitcoin: { amount: "10000", unit: "sat", network: "lightning" },
          payment_channel: input.channel,
          deadlines: { fiat_pay_by: time + 600, fiat_confirm_by: time + 1200 },
        };
        const quote = {
          version: SERVICE_VERSION,
          customer,
          agent,
          escrow,
          resolver,
          terms,
          offerId: offer.id,
          descriptorId: descriptor.id,
          descriptorAddress: `30361:${escrow}:test`,
          expiresAt: quoteExpiresAt,
          payoutSats: "9980",
          feeSats: "20",
          feeBps: 20,
          policyVersion: 1,
          privateTerms: input.privateTerms,
          ...(input.destination
            ? { sealedDestination: `sealed:${input.destination.value}` }
            : {}),
        };
        return {
          quoteBytes: JSON.stringify(
            signEvent(
              {
                kind: 7312,
                created_at: time,
                tags: [],
                content: JSON.stringify(quote),
              },
              secrets[2],
            ),
          ),
        };
      },
      execute: async (input) => {
        executions.push(input);
        const state = reconstruct(parseRoot(input.root), input.actions);
        let action: SwapAction | undefined;
        if (state.status === SwapStatus.ACCEPTED && funded)
          action = SwapAction.SECURE;
        if (state.status === SwapStatus.SETTLEMENT_AUTHORIZED)
          action = SwapAction.SETTLE;
        return {
          payoutSats: "9980",
          fundingInvoice: "invoice-10000",
          events: action
            ? [
                signEvent(
                  actionTemplate(input.root.id, state.tip, action, time + 2),
                  secrets[2],
                ),
              ]
            : [],
        };
      },
    },
    wallet: {
      createInvoice: async (sats) => `invoice-${sats}`,
      parseInvoiceSats: async (invoice) => invoice.replace("invoice-", ""),
      payInvoice: async () => {
        payments++;
        funded = true;
        return PaymentOutcome.SUCCESS;
      },
      lookupInvoice: async () =>
        funded ? PaymentOutcome.SUCCESS : PaymentOutcome.UNKNOWN,
    },
  });
  return {
    ports,
    publicEvents,
    stores,
    failPublish: (fail: boolean) => {
      publicationFailure = fail;
    },
    payments: () => payments,
    quoteRequests,
    executions,
    descriptorReads: () => descriptorReads,
    setNow: (t: number) => {
      now = t;
    },
    setQuoteExpiresAt: (t: number) => {
      quoteExpiresAt = t;
    },
  };
}
describe("portable relay runtime without a Minmo coordination API", () => {
  it("preserves a held fork and shares only a verified private closure receipt", async () => {
    const f = fixture();
    const user = new RelaySwapEngine(f.ports(1));
    const proposed = await user.propose(offer, {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
    });
    const agentPorts = f.ports(0);
    let receiptSigner = 0;
    agentPorts.escrow.closeUnfunded = async (input) => ({
      closure: signEvent(
        {
          kind: 30078,
          created_at: time + 10,
          tags: [["d", `${UNFUNDED_CLOSURE}:${input.root.id}`]],
          content: JSON.stringify({
            version: UNFUNDED_CLOSURE,
            root: input.root.id,
            forkIds: validateRecord({ ...proposed, actions: input.actions })
              .forkIds,
          }),
        },
        secrets[receiptSigner],
      ),
    });
    const desk = new RelaySwapEngine(agentPorts);
    const accepted = await desk.act(proposed, SwapAction.ACCEPT);
    const tip = validateRecord(accepted).tip;
    for (const signer of [0, 1])
      f.publicEvents.push(
        signEvent(
          actionTemplate(proposed.root.id, tip, SwapAction.CANCEL, time + 3),
          secrets[signer],
        ),
      );
    const held = (await desk.records())[0];
    expect(validateRecord(held).forked).toBe(true);
    await expect(desk.closeUnfunded(held)).rejects.toThrow("closure receipt");
    expect((await desk.records())[0].closure).toBeUndefined();
    receiptSigner = 2;
    const closed = await desk.closeUnfunded(held);
    expect(closed.actions).toHaveLength(3);
    expect(validateRecord(closed).forked).toBe(true);
    expect((await user.records())[0].closure?.id).toBe(closed.closure?.id);
    const restarted = new RelaySwapEngine(agentPorts);
    expect((await restarted.records())[0].closure?.id).toBe(closed.closure?.id);
    await expect(restarted.fund(held)).rejects.toThrow("closed");
    expect(f.payments()).toBe(0);
    expect(f.publicEvents.some((e) => e.kind === 30078)).toBe(false);
  });
  it("says a request expired when the agent accepts too late", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1)),
      desk = new RelaySwapEngine(f.ports(0));
    await user.propose(offer, {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
    });
    const request = (await desk.records())[0];
    f.setNow(time + 120);
    await expect(desk.act(request, SwapAction.ACCEPT)).rejects.toThrow(
      "This request expired before it was accepted",
    );
  });

  it("two independent identities reconstruct and complete a swap using relays and a custody port", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1)),
      desk = new RelaySwapEngine(f.ports(0));
    const matches = await user.discover({
      currency: "KES",
      direction: Direction.FIAT_TO_BTC,
      amount: "1000",
      network: "mainnet",
      layer: "lightning",
    });
    expect(matches).toHaveLength(1);
    const proposed = await user.propose(offer, {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
    });
    const recovered = (await desk.records())[0];
    expect(recovered.root.id).toBe(proposed.root.id);
    let accepted = await desk.act(recovered, SwapAction.ACCEPT);
    accepted = await desk.fund(accepted);
    expect(validateRecord(accepted).status).toBe(SwapStatus.SECURED);
    const receipt = commit("private receipt");
    const sent = await user.act(
      (await user.records())[0],
      SwapAction.FIAT_SENT,
      { payment_reference: receipt },
    );
    let confirmed = await desk.act(
      (await desk.records())[0],
      SwapAction.FIAT_CONFIRMED,
      { payment_reference: receipt },
    );
    confirmed = await desk.act(confirmed, SwapAction.AUTHORIZE_SETTLEMENT);
    await desk.execute(confirmed);
    expect(validateRecord((await user.records())[0]).status).toBe(
      SwapStatus.SETTLED,
    );
    expect(f.payments()).toBe(1);
    // A fresh client with empty local storage recovers private bytes and public state from peers/relays.
    const freshPorts = f.ports(1);
    freshPorts.storage = memory();
    const restored = (await new RelaySwapEngine(freshPorts).records())[0];
    expect(validateRecord(restored).status).toBe(SwapStatus.SETTLED);
  });
  it("lets the fiat receiver settle before the sender claims payment, and skips the sender's late claim", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1)),
      desk = new RelaySwapEngine(f.ports(0));
    const proposed = await user.propose(offer, {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
    });
    let accepted = await desk.act((await desk.records())[0], SwapAction.ACCEPT);
    accepted = await desk.fund(accepted);
    const settling = await desk.confirmFiatReceived(accepted, "QWE123ABC");
    const state = validateRecord(settling);
    expect(state.status).toBe(SwapStatus.SETTLEMENT_AUTHORIZED);
    expect(state.chain.map((a) => a.action)).not.toContain(
      SwapAction.FIAT_SENT,
    );
    await desk.execute(settling);
    const late = await user.recordFiatSent(proposed, "QWE123ABC");
    expect(validateRecord(late).status).toBe(SwapStatus.SETTLED);
    expect(validateRecord(late).rejected).toHaveLength(0);
    expect(f.payments()).toBe(1);
  });
  it("confirms only once when an older copy of the swap asks again", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1)),
      desk = new RelaySwapEngine(f.ports(0));
    await user.propose(offer, {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
    });
    let secured = await desk.act((await desk.records())[0], SwapAction.ACCEPT);
    secured = await desk.fund(secured);
    const settling = await desk.confirmFiatReceived(secured, "QWE123ABC");
    // The stale copy still reads "secured"; replaying it must not throw.
    const again = await desk.confirmFiatReceived(secured, "QWE123ABC");
    expect(validateRecord(again).status).toBe(SwapStatus.SETTLEMENT_AUTHORIZED);
    expect(validateRecord(again).chain).toHaveLength(
      validateRecord(settling).chain.length,
    );
    await desk.execute(settling);
    const done = await desk.confirmFiatReceived(secured, "QWE123ABC");
    expect(validateRecord(done).status).toBe(SwapStatus.SETTLED);
  });

  it("pays a just-given funding invoice and tells the escrow once it has paid", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1)),
      desk = new RelaySwapEngine(f.ports(0));
    await user.propose(offer, {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
    });
    const accepted = await desk.act(
      (await desk.records())[0],
      SwapAction.ACCEPT,
    );
    // The desk gives its destination first; the escrow answers with its invoice.
    const bound = await desk.bindWalletDestination(accepted, true);
    const before = f.executions.length;
    const secured = await desk.fund(bound);
    expect(validateRecord(secured).status).toBe(SwapStatus.SECURED);
    // No second request for the invoice: one call, after paying, flagged paid.
    expect(f.executions.length - before).toBe(1);
    expect(f.executions.at(-1)?.paid).toBe(true);
    expect(f.executions.slice(0, before).every((e) => !e.paid)).toBe(true);
  });

  it("reads the escrow descriptor once for several accepts", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1)),
      desk = new RelaySwapEngine(f.ports(0));
    for (let i = 0; i < 2; i++)
      await user.propose(offer, {
        fiatAmount: "1000",
        channel: "mpesa-ke-kes@1",
        paymentDetails: {},
      });
    const reads = f.descriptorReads();
    for (const record of await desk.records())
      await desk.act(record, SwapAction.ACCEPT);
    expect(f.descriptorReads() - reads).toBe(1);
  });

  it("lets the payer say it paid without giving a code", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1)),
      desk = new RelaySwapEngine(f.ports(0));
    await user.propose(offer, {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
    });
    let accepted = await desk.act((await desk.records())[0], SwapAction.ACCEPT);
    accepted = await desk.fund(accepted);
    const sent = await user.recordFiatSent((await user.records())[0]);
    expect(validateRecord(sent).status).toBe(SwapStatus.FIAT_SENT);
    expect(validateRecord(sent).paymentReference).toEqual(
      commit(
        JSON.stringify({
          root: sent.root.id,
          reference: SENDER_SENT_REFERENCE,
        }),
      ),
    );
  });
  it("confirms the sender's own reference when fiat_sent came first", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1)),
      desk = new RelaySwapEngine(f.ports(0));
    await user.propose(offer, {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
    });
    let accepted = await desk.act((await desk.records())[0], SwapAction.ACCEPT);
    accepted = await desk.fund(accepted);
    const sent = await user.recordFiatSent(
      (await user.records())[0],
      "QWE123ABC",
    );
    expect(validateRecord(sent).status).toBe(SwapStatus.FIAT_SENT);
    const settling = await desk.confirmFiatReceived(
      (await desk.records())[0],
      "ignored-when-sender-named-it",
    );
    const state = validateRecord(settling);
    expect(state.status).toBe(SwapStatus.SETTLEMENT_AUTHORIZED);
    expect(state.paymentReference).toEqual(
      validateRecord(sent).paymentReference,
    );
  });
  it("takes a quote whose accept window outlasts the offer", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1));
    const input = {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
    };
    // The offer expires at time + 180; the service gives five minutes.
    f.setQuoteExpiresAt(time + 1 + 300);
    const record = await user.propose(offer, input);
    expect(parseRoot(record.root).expiresAt).toBe(time + 301);
    f.setQuoteExpiresAt(time + 1 + MAX_QUOTE_WINDOW_SECS + 1);
    await expect(user.propose(offer, input)).rejects.toThrow(
      "Quote is incompatible",
    );
  });
  it("seals a destination given at the start into the signed quote", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1));
    const quoted = (p: { quoteBytes: string }) =>
      JSON.parse(JSON.parse(p.quoteBytes).content).sealedDestination;
    const input = {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
    };
    const address = await user.prepare(offer, {
      ...input,
      destination: { type: "lightning_address", value: "me@example.com" },
    });
    expect(f.quoteRequests).toHaveLength(1);
    expect(quoted(address)).toBe("sealed:me@example.com");

    // A wallet invoice needs the quoted amount first, so it quotes twice.
    const wallet = await user.prepare(offer, {
      ...input,
      walletDestination: true,
    });
    expect(f.quoteRequests.slice(1).map((r) => r.destination)).toEqual([
      undefined,
      { type: "lightning_invoice", value: "invoice-9980" },
    ]);
    expect(quoted(wallet)).toBe("sealed:invoice-9980");
    const record = await user.proposePrepared(wallet);
    expect(
      JSON.parse(JSON.parse(record.quoteBytes).content).sealedDestination,
    ).toBe("sealed:invoice-9980");
  });
  it("still starts the swap when the wallet can't make an invoice", async () => {
    const f = fixture(),
      ports = f.ports(1);
    ports.wallet.createInvoice = async () => {
      throw new Error("wallet offline");
    };
    const prepared = await new RelaySwapEngine(ports).prepare(offer, {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
      walletDestination: true,
    });
    expect(f.quoteRequests).toHaveLength(1);
    expect(
      JSON.parse(JSON.parse(prepared.quoteBytes).content).sealedDestination,
    ).toBeUndefined();
  });
  it("keeps the wallet's payout invoice on the record across refreshes", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1));
    const proposed = await user.propose(offer, {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
    });
    const bound = await user.bindWalletDestination(proposed);
    expect(bound.payoutInvoice).toBe(`invoice-${proposed.payoutSats}`);
    expect(bound.refundInvoice).toBeUndefined();
    await user.act(proposed, SwapAction.CANCEL);
    expect((await user.records())[0].payoutInvoice).toBe(bound.payoutInvoice);
  });
  it("watches its inbox and open swaps live, and stops when nobody listens", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1));
    const proposed = await user.propose(offer, {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
    });
    const subs: { filter: RelayFilter; onEvent: (e: Event) => void }[] = [];
    const ports = f.ports(0);
    let inboxWatches = 0;
    const desk = new RelaySwapEngine({
      ...ports,
      relays: {
        ...ports.relays,
        subscribe: (filter, onEvent) => {
          const sub = { filter, onEvent };
          subs.push(sub);
          return () => void subs.splice(subs.indexOf(sub), 1);
        },
      },
      privateTransport: {
        ...ports.privateTransport,
        watch: () => {
          inboxWatches++;
          return () => void inboxWatches--;
        },
      },
    });
    expect(
      new RelaySwapEngine(f.ports(0)).watch(() => undefined),
    ).toBeUndefined();
    let changes = 0;
    const stop = desk.watch(() => changes++)!;
    expect(inboxWatches).toBe(1);
    await desk.records();
    expect(subs).toHaveLength(1);
    expect(subs[0].filter["#e"]).toEqual([proposed.root.id]);
    subs[0].onEvent(f.publicEvents[0]);
    expect(changes).toBe(1);
    // A swap that ends is no longer watched.
    await desk.act(proposed, SwapAction.DECLINE);
    expect(subs).toHaveLength(0);
    stop();
    expect(inboxWatches).toBe(0);
  });
  it("reads only private messages since its last saved read", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1));
    const proposed = await user.propose(offer, {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
    });
    const ports = f.ports(0),
      reads: (number | undefined)[] = [];
    let failSteps = false;
    const desk = new RelaySwapEngine({
      ...ports,
      relays: {
        ...ports.relays,
        query: async (filter) => {
          if (failSteps) throw new Error("relay offline");
          return ports.relays.query(filter);
        },
      },
      privateTransport: {
        ...ports.privateTransport,
        inbox: async (since) => {
          reads.push(since);
          return ports.privateTransport.inbox(since);
        },
      },
    });
    expect((await desk.records())[0].root.id).toBe(proposed.root.id);
    expect(reads).toEqual([undefined]);
    // A read that fails before saving is read again from the same point.
    f.setNow(time + 50);
    failSteps = true;
    await expect(desk.records()).rejects.toThrow("relay offline");
    failSteps = false;
    await desk.records();
    expect(reads.slice(1)).toEqual([
      time + 1 - INBOX_LOOKBACK_SECS,
      time + 1 - INBOX_LOOKBACK_SECS,
    ]);
    await desk.records();
    expect(reads[3]).toBe(time + 50 - INBOX_LOOKBACK_SECS);
  });
  it("reads saved records without the relays", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1));
    const proposed = await user.propose(offer, {
      fiatAmount: "1000",
      channel: "mpesa-ke-kes@1",
      paymentDetails: {},
    });
    await user.records();
    f.failPublish(true);
    const ports = f.ports(1);
    const offline = new RelaySwapEngine({
      ...ports,
      relays: {
        ...ports.relays,
        query: async () => {
          throw new Error("offline");
        },
      },
    });
    const saved = await offline.savedRecords();
    expect(saved.map((r) => r.root.id)).toEqual([proposed.root.id]);
  });
  it("retries the same signed root after restart without creating another coordination", async () => {
    const f = fixture(),
      user = new RelaySwapEngine(f.ports(1));
    f.failPublish(true);
    await expect(
      user.propose(offer, {
        fiatAmount: "1000",
        channel: "mpesa-ke-kes@1",
        paymentDetails: {},
      }),
    ).rejects.toThrow();
    const pending = await f.stores[1].read<{ event: Event }[]>("outbox");
    expect(pending).toHaveLength(1);
    f.failPublish(false);
    await new RelaySwapEngine(f.ports(1)).client.flush();
    expect(
      f.publicEvents.filter((e) => e.kind === EventKind.ROOT).map((e) => e.id),
    ).toEqual([pending![0].event.id]);
  });
});
