import { describe, expect, it } from "bun:test";
import {
  DESK_OFFER_LIFETIME_SECS,
  deskOffers,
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
