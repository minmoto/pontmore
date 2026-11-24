import { verifyEvent, type Event, type EventTemplate } from "./nostr";
import { EventKind, SERVICE_VERSION, SWAP_PROFILE } from "./constants";
import { Direction, ProtocolError, type SwapRoot } from "./swap";

export enum OfferStatus {
  PENDING = "pending",
  CANCELLED = "canceled",
}
export interface OfferTerms {
  direction: Direction;
  currency: string;
  /** Exact fiat units per BTC, including the agent's margin. */
  price: string;
  minFiat: string;
  maxFiat: string;
  channels: string[];
  network: string;
  layer: string;
  descriptorAddress: string;
  resolver: string;
  expiresAt: number;
  status: OfferStatus;
  automated: boolean;
}
export interface SignedOffer extends OfferTerms {
  event: Event;
}
export interface CustodialService {
  version: typeof SERVICE_VERSION;
  escrow: string;
  resolver: string;
  policy: string;
}
export interface Descriptor {
  event: Event;
  address: string;
  expiresAt: number;
  networks: string[];
  schemaUrl: string;
}
export const hexKey = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
export const positiveDecimal = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 64 &&
  /^(0|[1-9]\d*)(\.\d{1,18})?$/.test(v) &&
  /[1-9]/.test(v);
export function tagValue(event: Event, name: string): string {
  const tags = event.tags.filter((t) => t[0] === name);
  if (tags.length !== 1 || tags[0].length !== 2)
    throw new ProtocolError("tag", `Expected one ${name} tag`);
  return tags[0][1];
}
export function assertEvent(event: Event): void {
  // verifyEvent caches its result on the object: verify a fresh copy at every boundary.
  if (
    !event ||
    !Number.isSafeInteger(event.created_at) ||
    event.created_at < 1 ||
    typeof event.content !== "string" ||
    event.content.length > 32_768 ||
    !Array.isArray(event.tags) ||
    event.tags.length > 64 ||
    event.tags.some(
      (t) =>
        !Array.isArray(t) ||
        t.length > 16 ||
        t.some((v) => typeof v !== "string" || v.length > 4096),
    ) ||
    !hexKey(event.id) ||
    !hexKey(event.pubkey) ||
    !/^[0-9a-f]{128}$/.test(event.sig ?? "") ||
    !verifyEvent(JSON.parse(JSON.stringify(event)))
  )
    throw new ProtocolError("signature", "Invalid signed event");
}
export function offerTemplate(
  offer: OfferTerms,
  createdAt: number,
): EventTemplate {
  return {
    kind: EventKind.OFFER,
    created_at: createdAt,
    content: "",
    tags: [
      ["d", `${SWAP_PROFILE}:${offer.currency}:${offer.direction}`],
      ["k", offer.direction === Direction.FIAT_TO_BTC ? "sell" : "buy"],
      ["f", offer.currency],
      ["s", offer.status],
      ["amt", "0"],
      ["fa", offer.minFiat, offer.maxFiat],
      ["pm", offer.channels.join(",")],
      ["premium", "0"],
      ["network", offer.network],
      ["layer", offer.layer],
      ["bond", "0"],
      ["expires_at", String(offer.expiresAt)],
      ["expiration", String(offer.expiresAt)],
      ["y", "minmo"],
      ["z", "order"],
      ["protocol", SWAP_PROFILE],
      ["price", offer.price],
      ["channels", ...offer.channels],
      ["a", offer.descriptorAddress, "", "escrow"],
      ["p", offer.resolver, "", "core/resolver"],
      ["minmo-service", SERVICE_VERSION],
      ["automated", String(offer.automated)],
    ],
  };
}
/** The longest an offer may last: clients reject anything longer. */
export const MAX_OFFER_LIFETIME_SECS = 30 * 60;

export function parseOffer(
  event: Event,
  now: number,
  allowExpired = false,
): SignedOffer {
  assertEvent(event);
  if (
    event.kind !== EventKind.OFFER ||
    event.content !== "" ||
    tagValue(event, "protocol") !== SWAP_PROFILE ||
    tagValue(event, "minmo-service") !== SERVICE_VERSION ||
    tagValue(event, "z") !== "order"
  )
    throw new ProtocolError("offer", "Unsupported offer");
  const side = tagValue(event, "k");
  if (side !== "buy" && side !== "sell")
    throw new ProtocolError("offer", "Unknown offer direction");
  const direction =
    side === "sell" ? Direction.FIAT_TO_BTC : Direction.BTC_TO_FIAT;
  const currency = tagValue(event, "f"),
    price = tagValue(event, "price");
  const ranges = event.tags.filter((t) => t[0] === "fa");
  const channels = event.tags.filter((t) => t[0] === "channels");
  const descriptors = event.tags.filter(
    (t) => t[0] === "a" && t[3] === "escrow",
  );
  const resolvers = event.tags.filter(
    (t) => t[0] === "p" && t[3] === "core/resolver",
  );
  const expiresAt = Number(tagValue(event, "expires_at"));
  const status = tagValue(event, "s");
  if (
    !/^[A-Z]{3}$/.test(currency) ||
    !positiveDecimal(price) ||
    ranges.length !== 1 ||
    ranges[0].length !== 3 ||
    !positiveDecimal(ranges[0][1]) ||
    !positiveDecimal(ranges[0][2]) ||
    compareDecimal(ranges[0][1], ranges[0][2]) > 0 ||
    channels.length !== 1 ||
    channels[0].length < 2 ||
    channels[0].slice(1).some((v) => !/^[a-z0-9_-]+@[1-9]\d*$/.test(v)) ||
    descriptors.length !== 1 ||
    !/^30361:[0-9a-f]{64}:[a-z0-9_-]+$/.test(descriptors[0][1]) ||
    resolvers.length !== 1 ||
    !hexKey(resolvers[0][1]) ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= event.created_at ||
    expiresAt > event.created_at + MAX_OFFER_LIFETIME_SECS ||
    event.created_at > now + 30 ||
    (!allowExpired && (expiresAt <= now || status !== OfferStatus.PENDING)) ||
    !Object.values(OfferStatus).includes(status as OfferStatus) ||
    tagValue(event, "d") !== `${SWAP_PROFILE}:${currency}:${direction}` ||
    Number(tagValue(event, "expiration")) !== expiresAt
  )
    throw new ProtocolError("offer", "Invalid or expired offer");
  const automated = tagValue(event, "automated");
  if (automated !== "true" && automated !== "false")
    throw new ProtocolError("offer", "Invalid automation claim");
  return {
    event,
    direction,
    currency,
    price,
    minFiat: ranges[0][1],
    maxFiat: ranges[0][2],
    channels: channels[0].slice(1),
    descriptorAddress: descriptors[0][1],
    resolver: resolvers[0][1],
    expiresAt,
    status: status as OfferStatus,
    automated: automated === "true",
    network: tagValue(event, "network"),
    layer: tagValue(event, "layer"),
  };
}
function decimal(value: string): [bigint, bigint] {
  if (!positiveDecimal(value))
    throw new ProtocolError("amount", "Invalid decimal amount");
  const [integer, fraction = ""] = value.split(".");
  return [BigInt(integer + fraction), 10n ** BigInt(fraction.length)];
}
export function compareDecimal(a: string, b: string): number {
  const [x, xs] = decimal(a),
    [y, ys] = decimal(b);
  const delta = x * ys - y * xs;
  return delta < 0n ? -1 : delta > 0n ? 1 : 0;
}
/** Exact arithmetic; customer buys round down, customer sells round up. */
export function satsForOffer(
  offer: Pick<OfferTerms, "price" | "direction">,
  fiat: string,
): string {
  const [f, fs] = decimal(fiat),
    [p, ps] = decimal(offer.price);
  const numerator = f * ps * 100_000_000n,
    denominator = fs * p;
  return (
    (numerator +
      (offer.direction === Direction.BTC_TO_FIAT ? denominator - 1n : 0n)) /
    denominator
  ).toString();
}
/** Offer bounds use cents, rounded inward so the signed range stays fillable. */
export function fiatForSats(
  price: string,
  sats: string,
  roundUp: boolean,
): string {
  const [p, ps] = decimal(price),
    denominator = ps * 100_000_000n;
  const cents =
    (BigInt(sats) * p * 100n + (roundUp ? denominator - 1n : 0n)) / denominator;
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}
/** Whether an amount is within an offer's limits. */
export function offerFits(offer: OfferTerms, amount: string): boolean {
  return (
    compareDecimal(amount, offer.minFiat) >= 0 &&
    compareDecimal(amount, offer.maxFiat) <= 0
  );
}
export function matchOffers(
  events: Event[],
  input: {
    currency: string;
    direction: Direction;
    /** Leave out to list every agent's offer for this market, any size. */
    amount?: string;
    channel?: string;
    network: string;
    layer: string;
  },
  now: number,
): SignedOffer[] {
  const latest = new Map<string, SignedOffer>();
  for (const event of events) {
    try {
      const offer = parseOffer(event, now, true),
        slot = `${event.pubkey}:${tagValue(event, "d")}`;
      const old = latest.get(slot)?.event;
      if (
        !old ||
        event.created_at > old.created_at ||
        (event.created_at === old.created_at && event.id < old.id)
      )
        latest.set(slot, offer);
    } catch {
      /* Untrusted relay events are independent. */
    }
  }
  return [...latest.values()]
    .filter(
      (o) =>
        o.status === OfferStatus.PENDING &&
        o.expiresAt > now &&
        o.currency === input.currency &&
        o.direction === input.direction &&
        o.network === input.network &&
        o.layer === input.layer &&
        (!input.channel || o.channels.includes(input.channel)) &&
        (input.amount === undefined || offerFits(o, input.amount)),
    )
    .sort(
      (a, b) =>
        Number(b.automated) - Number(a.automated) ||
        (input.direction === Direction.FIAT_TO_BTC
          ? compareDecimal(a.price, b.price)
          : compareDecimal(b.price, a.price)) ||
        a.event.pubkey.localeCompare(b.event.pubkey),
    );
}
export function parseDescriptor(event: Event, now: number): Descriptor {
  assertEvent(event);
  const c = JSON.parse(event.content);
  const id = tagValue(event, "d");
  if (
    event.kind !== EventKind.ESCROW_DESCRIPTOR ||
    c.version !== 1 ||
    c.escrow_type !== "custodial_escrow" ||
    !Array.isArray(c.networks) ||
    !c.networks.length ||
    c.networks.some(
      (n: unknown) => typeof n !== "string" || !/^[a-z0-9_-]+$/.test(n),
    ) ||
    !Number.isSafeInteger(c.expires_at) ||
    c.expires_at <= now ||
    event.created_at > now ||
    c.service?.schema?.type !== "openapi" ||
    typeof c.service.schema.url !== "string" ||
    !c.service.schema.url.startsWith("https://") ||
    event.tags
      .filter((t) => t[0] === "t" && t[1]?.startsWith("pontmore-network:"))
      .some((t) => !c.networks.includes(t[1].slice(17)))
  )
    throw new ProtocolError("descriptor", "Unsupported or expired descriptor");
  return {
    event,
    address: `30361:${event.pubkey}:${id}`,
    expiresAt: c.expires_at,
    networks: c.networks,
    schemaUrl: c.service.schema.url,
  };
}
export function validateDescriptorBinding(
  root: SwapRoot,
  event: Event,
  current: Event,
  at: number,
): Descriptor {
  const descriptor = parseDescriptor(event, at);
  if (
    event.id !== root.descriptorId ||
    event.id !== current.id ||
    descriptor.address !== root.descriptorAddress ||
    event.created_at > root.createdAt ||
    !descriptor.networks.includes(root.terms.bitcoin.network)
  )
    throw new ProtocolError(
      "descriptor",
      "Descriptor revision or network does not match root",
    );
  return descriptor;
}
