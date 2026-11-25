import { Direction } from "./swap";
import {
  OfferStatus,
  assertEvent,
  compareDecimal,
  fiatForSats,
  positiveDecimal,
  type OfferTerms,
} from "./discovery";
import type { Event } from "./nostr";

export interface DeskConfiguration {
  name: string;
  currency: string;
  channels: string[];
  marginBps: number;
  minSats: string;
  maxSats: string;
  escrowAddress: string;
  resolver: string;
  fxPubkey: string;
  /** Details for the first channel, from desks saved before `channelDetails`. */
  paymentDetails: Record<string, string>;
  /** How customers pay the agent on each channel, keyed by versioned channel. */
  channelDetails?: Record<string, Record<string, string>>;
  /** Sides the agent serves. Left out, the desk serves both. */
  directions?: Direction[];
  /** More currencies, each with its own channels, sharing the rest. */
  markets?: DeskMarket[];
  /**
   * Smallest and largest amount per currency, in that currency. A currency
   * without one uses `minSats` and `maxSats` at the live rate.
   */
  fiatLimits?: Record<string, { min: string; max: string }>;
  /**
   * Channels the agent pays and confirms by hand where Minmo could automate
   * them. Automation is on everywhere else. Private: never in offers.
   */
  manualChannels?: string[];
}
/** Another currency a desk serves and the channels customers use there. */
export interface DeskMarket {
  currency: string;
  channels: string[];
}
/** One configuration per currency the desk serves, the main one first. */
export function deskMarkets(config: DeskConfiguration): DeskConfiguration[] {
  return [
    { ...config, markets: undefined },
    ...(config.markets ?? [])
      .filter((m) => m.currency !== config.currency && m.channels.length > 0)
      .map((m) => ({
        ...config,
        currency: m.currency,
        channels: m.channels,
        markets: undefined,
      })),
  ];
}
/** The details a customer needs to pay the agent on a channel. */
export function deskPaymentDetails(
  config: DeskConfiguration,
  channel: string,
): Record<string, string> {
  return (
    config.channelDetails?.[channel] ??
    (channel === config.channels[0] ? config.paymentDetails : {})
  );
}
/**
 * How long a desk offer stays valid. The desk renews it every minute and
 * withdraws it when the agent closes, so this only bounds a vanished phone.
 */
export const DESK_OFFER_LIFETIME_SECS = 10 * 60;
/** Commercial policy belongs to the agent. The FX operator supplies only a signed base rate. */
export function deskOffers(
  config: DeskConfiguration,
  fxQuote: Event,
  spendableSats: string,
  now: number,
): OfferTerms[] {
  assertEvent(fxQuote);
  const rate = JSON.parse(fxQuote.content);
  if (
    fxQuote.kind !== 7313 ||
    fxQuote.pubkey !== config.fxPubkey ||
    rate.version !== "minmo/fx@1" ||
    rate.base !== "BTC" ||
    rate.currency !== config.currency ||
    !positiveDecimal(rate.rate) ||
    !Number.isSafeInteger(rate.expires_at) ||
    rate.expires_at <= now ||
    fxQuote.created_at > now + 30 ||
    !Number.isInteger(config.marginBps) ||
    config.marginBps < 0 ||
    config.marginBps >= 10000 ||
    !/^[1-9]\d*$/.test(config.minSats) ||
    !/^[1-9]\d*$/.test(config.maxSats) ||
    BigInt(config.maxSats) < BigInt(config.minSats)
  )
    throw new Error("Invalid desk settings or expired FX quote");
  const [whole, fraction = ""] = rate.rate.split(".");
  const numerator = BigInt(whole + fraction),
    denominator = 10n ** BigInt(fraction.length),
    scale = 100_000_000n;
  const margin = BigInt(10000 - config.marginBps);
  const served = config.directions ?? Object.values(Direction);
  return Object.values(Direction).flatMap((direction) => {
    if (!served.includes(direction)) return [];
    const priceScaled =
      direction === Direction.FIAT_TO_BTC
        ? (numerator * scale * 10000n + denominator * margin - 1n) /
          (denominator * margin)
        : (numerator * scale * margin) / (denominator * 10000n);
    const price = `${priceScaled / scale}.${(priceScaled % scale).toString().padStart(8, "0")}`;
    const limits = config.fiatLimits?.[config.currency];
    let minFiat: string, maxFiat: string;
    if (limits) {
      if (
        !positiveDecimal(limits.min) ||
        !positiveDecimal(limits.max) ||
        compareDecimal(limits.max, limits.min) < 0
      )
        throw new Error("Invalid desk limits");
      minFiat = limits.min;
      maxFiat = limits.max;
      if (direction === Direction.FIAT_TO_BTC) {
        // The float caps how much bitcoin the agent can sell. An empty float
        // sells nothing, but customers can still cash out.
        const float = fiatForSats(price, spendableSats, false);
        if (!positiveDecimal(float)) return [];
        if (compareDecimal(float, limits.max) < 0) maxFiat = float;
      }
      if (compareDecimal(maxFiat, minFiat) < 0) return [];
    } else {
      const available = BigInt(spendableSats),
        configuredMax = BigInt(config.maxSats);
      const max =
        direction === Direction.FIAT_TO_BTC && available < configuredMax
          ? available
          : configuredMax;
      if (max < BigInt(config.minSats)) return [];
      minFiat = fiatForSats(price, config.minSats, true);
      maxFiat = fiatForSats(price, max.toString(), false);
    }
    if (
      !positiveDecimal(minFiat) ||
      !positiveDecimal(maxFiat) ||
      Number(minFiat) > Number(maxFiat)
    )
      return [];
    return [
      {
        direction,
        currency: config.currency,
        price,
        minFiat,
        maxFiat,
        channels: config.channels,
        network: "mainnet",
        layer: "lightning",
        descriptorAddress: config.escrowAddress,
        resolver: config.resolver,
        expiresAt: now + DESK_OFFER_LIFETIME_SECS,
        status: OfferStatus.PENDING,
        automated: false,
      },
    ];
  });
}
