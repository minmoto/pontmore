import { Direction } from "./swap";
import {
  OfferStatus,
  compareDecimal,
  fiatForSats,
  positiveDecimal,
  type OfferTerms,
} from "./discovery";

export interface DeskConfiguration {
  name: string;
  currency: string;
  channels: string[];
  marginBps: number;
  minSats: string;
  maxSats: string;
  escrowAddress: string;
  resolver: string;
  /** The rate service older desks priced from. No longer used. */
  fxPubkey?: string;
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
  /**
   * The agent's own rate per currency: how much of it one US dollar buys,
   * like "4000" for MWK. A currency with one is priced from the BTC/USD
   * rate times this, not the market rate for that currency, with that
   * currency's own fee from `usdFees` instead of the desk's. Private:
   * customers see only the price.
   */
  usdRates?: Record<string, string>;
  /** The fee for each currency at the agent's own rate, in basis points. None by default. */
  usdFees?: Record<string, number>;
}
/** Another currency a desk serves and the channels customers use there. */
export interface DeskMarket {
  currency: string;
  channels: string[];
}
/** The currency agents set their own rates against. */
export const DESK_RATE_BASE = "USD";
/** The agent's own rate for the desk's currency, if they set one. */
export const deskUsdRate = (config: DeskConfiguration): string | undefined =>
  config.currency === DESK_RATE_BASE
    ? undefined
    : config.usdRates?.[config.currency] || undefined;
/**
 * The fee a desk's currency is priced with: where the agent set their own
 * rate, that rate's own fee (none unless set); the desk's fee elsewhere.
 */
export const deskMarginBps = (config: DeskConfiguration): number =>
  deskUsdRate(config)
    ? (config.usdFees?.[config.currency] ?? 0)
    : config.marginBps;
/**
 * The currency of the BTC rate a desk's offers are priced from: US dollars
 * where the agent set their own rate, else the desk's currency.
 */
export const deskQuoteCurrency = (config: DeskConfiguration): string =>
  deskUsdRate(config) ? DESK_RATE_BASE : config.currency;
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
/**
 * The desk's offers. Pricing is the agent's: `btcRate` is the market BTC
 * price in `deskQuoteCurrency(config)`, as a decimal, from the agent's own
 * rate source. The agent's dollar rate, or else their fee, is applied here.
 */
export function deskOffers(
  config: DeskConfiguration,
  btcRate: string,
  spendableSats: string,
  now: number,
): OfferTerms[] {
  const usdRate = deskUsdRate(config);
  if (
    !positiveDecimal(btcRate) ||
    (usdRate !== undefined && !positiveDecimal(usdRate)) ||
    !Number.isInteger(config.marginBps) ||
    config.marginBps < 0 ||
    config.marginBps >= 10000 ||
    !Number.isInteger(deskMarginBps(config)) ||
    deskMarginBps(config) < 0 ||
    deskMarginBps(config) >= 10000 ||
    !/^[1-9]\d*$/.test(config.minSats) ||
    !/^[1-9]\d*$/.test(config.maxSats) ||
    BigInt(config.maxSats) < BigInt(config.minSats)
  )
    throw new Error("Invalid desk settings or rate");
  // The BTC price in the desk's currency, as a fraction: the market rate,
  // or the BTC/USD rate times the agent's own rate per dollar.
  const fraction = (value: string) => {
    const [whole, decimals = ""] = value.split(".");
    return [BigInt(whole + decimals), 10n ** BigInt(decimals.length)];
  };
  const [btc, btcScale] = fraction(btcRate),
    [own, ownScale] = usdRate ? fraction(usdRate) : [1n, 1n];
  const numerator = btc * own,
    denominator = btcScale * ownScale,
    scale = 100_000_000n;
  const margin = BigInt(10000 - deskMarginBps(config));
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
