import { Direction } from "./swap";
import {
  OfferStatus,
  assertEvent,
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
  paymentDetails: Record<string, string>;
}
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
  return Object.values(Direction).flatMap((direction) => {
    const priceScaled =
      direction === Direction.FIAT_TO_BTC
        ? (numerator * scale * 10000n + denominator * margin - 1n) /
          (denominator * margin)
        : (numerator * scale * margin) / (denominator * 10000n);
    const price = `${priceScaled / scale}.${(priceScaled % scale).toString().padStart(8, "0")}`;
    const available = BigInt(spendableSats),
      configuredMax = BigInt(config.maxSats);
    const max =
      direction === Direction.FIAT_TO_BTC && available < configuredMax
        ? available
        : configuredMax;
    if (max < BigInt(config.minSats)) return [];
    const minFiat = fiatForSats(price, config.minSats, true),
      maxFiat = fiatForSats(price, max.toString(), false);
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
        expiresAt: now + 180,
        status: OfferStatus.PENDING,
        automated: false,
      },
    ];
  });
}
