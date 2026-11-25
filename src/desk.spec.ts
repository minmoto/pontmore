import { describe, expect, it } from "bun:test";
import {
  DESK_OFFER_LIFETIME_SECS,
  deskMarkets,
  deskOffers,
  deskPaymentDetails,
  Direction,
  signEvent,
  type DeskConfiguration,
} from "./index";

const fxKey = new Uint8Array(32).fill(7);
const now = 1_800_000_000;
const quote = signEvent(
  {
    kind: 7313,
    created_at: now,
    tags: [],
    content: JSON.stringify({
      version: "minmo/fx@1",
      base: "BTC",
      currency: "KES",
      rate: "8450000",
      expires_at: now + 60,
    }),
  },
  fxKey,
);
const config = (directions?: Direction[]): DeskConfiguration => ({
  name: "Wanjiku",
  currency: "KES",
  channels: ["mpesa_phone_ke_kes@1"],
  marginBps: 200,
  minSats: "1000",
  maxSats: "100000",
  escrowAddress: "30361:escrow:minmo-custodial-v1",
  resolver: "resolver",
  fxPubkey: quote.pubkey,
  paymentDetails: {},
  directions,
});
const sides = (directions?: Direction[]) =>
  deskOffers(config(directions), quote, "50000", now).map((o) => o.direction);

describe("deskOffers", () => {
  it("serves both sides when the agent has not chosen", () => {
    expect(sides()).toEqual([Direction.FIAT_TO_BTC, Direction.BTC_TO_FIAT]);
  });

  it("serves only the sides the agent chose", () => {
    expect(sides([Direction.BTC_TO_FIAT])).toEqual([Direction.BTC_TO_FIAT]);
    expect(sides([Direction.FIAT_TO_BTC])).toEqual([Direction.FIAT_TO_BTC]);
    expect(sides([])).toEqual([]);
  });

  it("keeps offers valid for the desk's offer lifetime", () => {
    const [offer] = deskOffers(config(), quote, "50000", now);
    expect(offer.expiresAt).toBe(now + DESK_OFFER_LIFETIME_SECS);
  });
});

describe("deskMarkets", () => {
  it("gives one configuration per currency, sharing fee and limits", () => {
    const markets = deskMarkets({
      ...config(),
      markets: [
        { currency: "UGX", channels: ["cash_ug_ugx@1"] },
        { currency: "TZS", channels: [] },
        { currency: "KES", channels: ["cash_ke_kes@1"] },
      ],
    });
    expect(markets.map((m) => [m.currency, m.channels])).toEqual([
      ["KES", ["mpesa_phone_ke_kes@1"]],
      ["UGX", ["cash_ug_ugx@1"]],
    ]);
    expect(markets.every((m) => m.marginBps === 200 && !m.markets)).toBe(true);
  });
});

describe("deskPaymentDetails", () => {
  it("uses each channel's own details", () => {
    const desk = {
      ...config(),
      channels: ["mpesa_phone_ke_kes@1", "mpesa_till_ke_kes@1"],
      channelDetails: { "mpesa_till_ke_kes@1": { till: "123456" } },
    };
    expect(deskPaymentDetails(desk, "mpesa_till_ke_kes@1")).toEqual({
      till: "123456",
    });
    expect(deskPaymentDetails(desk, "cash_ke_kes@1")).toEqual({});
  });

  it("reads older desks' details for their first channel", () => {
    const desk = { ...config(), paymentDetails: { phone: "+254700000000" } };
    expect(deskPaymentDetails(desk, "mpesa_phone_ke_kes@1")).toEqual({
      phone: "+254700000000",
    });
  });
});

describe("desk fiat limits", () => {
  const limited = (spendableSats: string) =>
    deskOffers(
      { ...config(), fiatLimits: { KES: { min: "100", max: "2000" } } },
      quote,
      spendableSats,
      now,
    );

  it("offers the agent's own range in their currency", () => {
    const cashOut = limited("1000000").find(
      (o) => o.direction === Direction.BTC_TO_FIAT,
    )!;
    expect([cashOut.minFiat, cashOut.maxFiat]).toEqual(["100", "2000"]);
  });

  it("caps add money at what the float is worth", () => {
    const add = limited("10000").find(
      (o) => o.direction === Direction.FIAT_TO_BTC,
    )!;
    expect(add.minFiat).toBe("100");
    expect(Number(add.maxFiat)).toBeLessThan(2000);
    expect(Number(add.maxFiat)).toBeGreaterThan(800);
  });

  it("skips add money when the float is below the smallest amount", () => {
    expect(
      limited("100").some((o) => o.direction === Direction.FIAT_TO_BTC),
    ).toBe(false);
  });

  it("still offers cash out with an empty float", () => {
    // New agents start with nothing to sell; customers can still cash out.
    expect(limited("0").map((o) => o.direction)).toEqual([
      Direction.BTC_TO_FIAT,
    ]);
  });
});
