import { describe, expect, it } from "bun:test";
import {
  AgentStep,
  Direction,
  EventKind,
  OfferStatus,
  PaymentOutcome,
  PontmoreAgent,
  RelaySwapEngine,
  SERVICE_VERSION,
  SwapAction,
  SwapStatus,
  actionTemplate,
  parseOffer,
  parseRoot,
  reconstruct,
  satsForOffer,
  signEvent,
  tagValue,
  validateRecord,
  type AgentHooks,
  type AgentSwap,
  type DeskConfiguration,
  type Event,
  type NativeExecutionRequest,
  type PeerMessage,
  type RuntimePorts,
  type StoragePort,
} from "./index.js";

const secrets = [1, 2, 3, 4].map((n) => new Uint8Array(32).fill(n));
const pubkeys = secrets.map((sk) => signEvent({ kind: 0, created_at: 1, tags: [], content: "" }, sk).pubkey);
const [AGENT, CUSTOMER, ESCROW, RESOLVER] = [0, 1, 2, 3];
const time = 1_800_000_000;
const channel = "mpesa-ke-kes@1";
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
      expires_at: time + 100_000,
      service: { schema: { type: "openapi", url: "https://escrow.example/schema.json" } },
    }),
  },
  secrets[ESCROW],
);
const desk: DeskConfiguration = {
  name: "Server desk",
  currency: "KES",
  channels: [channel],
  marginBps: 0,
  minSats: "1000",
  maxSats: "100000",
  escrowAddress: `30361:${pubkeys[ESCROW]}:test`,
  resolver: pubkeys[RESOLVER],
  paymentDetails: { till: "123456" },
};

function memory(): StoragePort {
  const values = new Map<string, string>();
  return {
    read: async <T>(key: string) => (values.has(key) ? (JSON.parse(values.get(key)!) as T) : null),
    write: async (key, value) => {
      values.set(key, JSON.stringify(value));
    },
  };
}

function network() {
  const events: Event[] = [descriptor],
    mailbox: { sender: string; message: PeerMessage }[] = [],
    executions: NativeExecutionRequest[] = [],
    funded = new Set<string>();
  let now = time + 1;
  const ports = (identity: number): RuntimePorts => ({
    pubkey: pubkeys[identity],
    sign: async (template) => signEvent(template, secrets[identity]),
    storage: memory(),
    clock: () => now,
    relays: {
      query: async (filter) =>
        events.filter(
          (e) =>
            (!filter.kinds || filter.kinds.includes(e.kind)) &&
            (!filter.authors || filter.authors.includes(e.pubkey)) &&
            (!filter["#e"] || e.tags.some((t) => t[0] === "e" && filter["#e"]!.includes(t[1]))) &&
            (!filter["#d"] || e.tags.some((t) => t[0] === "d" && filter["#d"]!.includes(t[1]))),
        ),
      publish: async (event) => {
        if (!events.some((e) => e.id === event.id)) events.push(event);
      },
    },
    privateTransport: {
      send: async (message) => {
        mailbox.push({ sender: pubkeys[identity], message: JSON.parse(JSON.stringify(message)) });
      },
      inbox: async () => mailbox.filter((m) => m.message.participants.includes(pubkeys[identity])),
    },
    escrow: {
      quote: async (input) => {
        const offer = parseOffer(input.offer, now);
        const quote = {
          version: SERVICE_VERSION,
          customer: input.customer,
          agent: offer.event.pubkey,
          escrow: pubkeys[ESCROW],
          resolver: pubkeys[RESOLVER],
          terms: {
            direction: offer.direction,
            fiat: { currency: offer.currency, amount: input.fiatAmount },
            bitcoin: { amount: satsForOffer(offer, input.fiatAmount), unit: "sat", network: "lightning" },
            payment_channel: input.channel,
            deadlines: { fiat_pay_by: time + 3600, fiat_confirm_by: time + 7200 },
          },
          offerId: offer.event.id,
          descriptorId: descriptor.id,
          descriptorAddress: desk.escrowAddress,
          expiresAt: now + 600,
          payoutSats: satsForOffer(offer, input.fiatAmount),
          feeSats: "0",
          feeBps: 0,
          policyVersion: 1,
          privateTerms: input.privateTerms,
        };
        return {
          quoteBytes: JSON.stringify(
            signEvent({ kind: 7312, created_at: now, tags: [], content: JSON.stringify(quote) }, secrets[ESCROW]),
          ),
        };
      },
      execute: async (input) => {
        executions.push(input);
        const state = reconstruct(parseRoot(input.root), input.actions);
        const action =
          state.status === SwapStatus.ACCEPTED && funded.has(state.root.id)
            ? SwapAction.SECURE
            : state.status === SwapStatus.SETTLEMENT_AUTHORIZED
              ? SwapAction.SETTLE
              : undefined;
        return {
          payoutSats: state.root.terms.bitcoin.amount,
          fundingInvoice: `invoice-${state.root.id}-${state.root.terms.bitcoin.amount}`,
          events: action ? [signEvent(actionTemplate(state.root.id, state.tip, action, now), secrets[ESCROW])] : [],
        };
      },
    },
    wallet: {
      createInvoice: async (sats) => `invoice-own-${sats}`,
      parseInvoiceSats: async (invoice) => invoice.split("-").pop()!,
      payInvoice: async (invoice) => {
        funded.add(invoice.split("-")[1]);
        return PaymentOutcome.SUCCESS;
      },
      lookupInvoice: async (invoice) =>
        funded.has(invoice.split("-")[1]) ? PaymentOutcome.SUCCESS : PaymentOutcome.UNKNOWN,
    },
  });
  return {
    events,
    executions,
    ports,
    tick: (secs: number) => {
      now += secs;
    },
  };
}

function setup(hooks: Partial<AgentHooks> = {}) {
  const net = network();
  const errors: { step: AgentStep; error: unknown }[] = [];
  const agent = new PontmoreAgent({
    ports: net.ports(AGENT),
    desk,
    hooks: {
      btcRate: async () => "10000000",
      balanceSats: async () => "50000",
      onError: (error, { step }) => errors.push({ step, error }),
      ...hooks,
    },
  });
  const customer = new RelaySwapEngine(net.ports(CUSTOMER));
  const request = async (direction: Direction) => {
    const [offer] = await customer.discover({
      currency: "KES",
      direction,
      amount: "1000",
      network: "mainnet",
      layer: "lightning",
    });
    return customer.propose(offer.event, {
      fiatAmount: "1000",
      channel,
      paymentDetails: { phone: "+254712345678" },
    });
  };
  const status = async (id: string) => validateRecord((await customer.records()).find((r) => r.root.id === id)!).status;
  return { net, agent, customer, request, status, errors };
}

describe("PontmoreAgent", () => {
  it("publishes both sides, caps add money by its float and withdraws on stop", async () => {
    const { net, agent } = setup({ balanceSats: async () => "20000" });
    await agent.start();
    const live = net.events.filter((e) => e.kind === EventKind.OFFER);
    expect(live.map((e) => tagValue(e, "k")).sort()).toEqual(["buy", "sell"]);
    const sell = parseOffer(
      live.find((e) => tagValue(e, "k") === "sell")!,
      time + 1,
    );
    expect(sell.maxFiat).toBe("2000.00");
    expect(net.events.some((e) => e.kind === 0 && e.pubkey === pubkeys[AGENT])).toBe(true);
    await agent.stop();
    const withdrawn = net.events.filter(
      (e) => e.kind === EventKind.OFFER && tagValue(e, "s") === OfferStatus.CANCELLED,
    );
    expect(withdrawn).toHaveLength(2);
  });

  it("completes add money: accepts, locks its sats, and confirms the fiat its provider saw", async () => {
    const seen: AgentSwap[] = [];
    let arrived: string | null = null;
    const { agent, customer, request, status } = setup({
      checkFiatReceived: async (swap) => {
        seen.push(swap);
        return arrived;
      },
    });
    await agent.publishOffers();
    const record = await request(Direction.FIAT_TO_BTC);
    await agent.tick();
    expect(await status(record.root.id)).toBe(SwapStatus.SECURED);
    // The customer learns where to pay from the agent's committed instructions.
    const mine = (await customer.records())[0];
    expect(await customer.instructions(mine)).toEqual({ till: "123456" });
    await agent.tick();
    expect(await status(record.root.id)).toBe(SwapStatus.SECURED);
    expect(seen.at(-1)?.customerDetails).toEqual({ phone: "+254712345678" });
    arrived = "QK12345";
    await agent.tick();
    expect(await status(record.root.id)).toBe(SwapStatus.SETTLEMENT_AUTHORIZED);
  });

  it("completes cash out up to fiat sent, paying the customer exactly once", async () => {
    const paid: AgentSwap[] = [];
    const { agent, customer, request, status } = setup({
      payFiat: async (swap) => {
        paid.push(swap);
        return "QK999";
      },
    });
    await agent.publishOffers();
    const record = await request(Direction.BTC_TO_FIAT);
    await agent.tick();
    expect(await status(record.root.id)).toBe(SwapStatus.ACCEPTED);
    await customer.fund((await customer.records())[0]);
    expect(await status(record.root.id)).toBe(SwapStatus.SECURED);
    await agent.tick();
    await agent.tick();
    expect(paid).toHaveLength(1);
    expect(paid[0].customerDetails).toEqual({ phone: "+254712345678" });
    expect(paid[0].fiatAmount).toBe("1000");
    expect(await status(record.root.id)).toBe(SwapStatus.FIAT_SENT);
  });

  it("never retries a payout that failed, and lets the host record it", async () => {
    let calls = 0;
    const { agent, customer, request, status, errors } = setup({
      payFiat: async () => {
        calls++;
        throw new Error("provider timeout");
      },
    });
    await agent.publishOffers();
    const record = await request(Direction.BTC_TO_FIAT);
    await agent.tick();
    await customer.fund((await customer.records())[0]);
    await agent.tick();
    await agent.tick();
    expect(calls).toBe(1);
    // Reported once, not on every read.
    expect(errors.filter((e) => e.step === AgentStep.PAY_FIAT)).toHaveLength(1);
    expect(await status(record.root.id)).toBe(SwapStatus.SECURED);
    await agent.fiatSent(record.root.id, "QK-manual");
    expect(await status(record.root.id)).toBe(SwapStatus.FIAT_SENT);
  });

  it("declines requests its host turns down", async () => {
    const { agent, request, status } = setup({ shouldAccept: async () => false });
    await agent.publishOffers();
    const record = await request(Direction.FIAT_TO_BTC);
    await agent.tick();
    expect(await status(record.root.id)).toBe(SwapStatus.DECLINED);
  });

  it("confirms add money from a webhook through fiatReceived", async () => {
    const { agent, request, status } = setup();
    await agent.publishOffers();
    const record = await request(Direction.FIAT_TO_BTC);
    await agent.tick();
    const swap = await agent.fiatReceived(record.root.id, "QK777");
    expect(swap.status).toBe(SwapStatus.SETTLEMENT_AUTHORIZED);
    expect(await status(record.root.id)).toBe(SwapStatus.SETTLEMENT_AUTHORIZED);
  });
});
