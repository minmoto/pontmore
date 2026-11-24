import type { Event, EventTemplate } from "./nostr";
import { assertEvent, tagValue } from "./discovery";
import { commit } from "./commitments";
import { EventKind, SERVICE_VERSION } from "./constants";
import { ProtocolError, type SwapTerms } from "./swap";
export interface ServiceDestination {
  type: string;
  value: string;
}

/** Private operator contract; never publish these payloads to a relay. */
export interface NativePrivateTerms {
  paymentDetails: Record<string, string>;
}
export interface NativeQuote {
  version: typeof SERVICE_VERSION;
  customer: string;
  agent: string;
  offerId: string;
  descriptorId: string;
  descriptorAddress: string;
  escrow: string;
  resolver: string;
  terms: SwapTerms;
  expiresAt: number;
  payoutSats: string;
  feeSats: string;
  feeBps: number;
  policyVersion: number;
  privateTerms: ReturnType<typeof commit>;
  /**
   * The customer's destination from the quote request, encrypted by and for
   * the escrow (NIP-44). Opaque to everyone else; a destination bound later
   * through execution replaces it.
   */
  sealedDestination?: string;
}
export interface NativeQuoteRequest {
  offer: Event;
  customer: string;
  fiatAmount: string;
  channel: string;
  /** The service receives a commitment, never the private payment instructions. */
  privateTerms: ReturnType<typeof commit>;
  /**
   * The customer's own bitcoin destination, given at the start: the payout
   * when adding money, the refund when cashing out. The escrow seals it into
   * the signed quote, so it can pay without the customer coming back.
   */
  destination?: ServiceDestination;
}
export interface NativeExecutionRequest {
  root: Event;
  actions: Event[];
  quoteBytes: string;
  destination?: ServiceDestination;
  refund?: boolean;
  /**
   * Set by the funder right after paying the escrow's funding invoice, so
   * the escrow looks for the payment now. Other calls check only what the
   * escrow's wallet has already seen, which is much faster.
   */
  paid?: boolean;
}
export interface NativeExecutionResult {
  events: Event[];
  fundingInvoice?: string;
  payoutSats: string;
  refundSats?: string;
}
export interface NativeSwapRecord {
  root: Event;
  actions: Event[];
  /** Exact signed quote bytes, transported privately. */
  quoteBytes: string;
  privateTermsBytes: string;
  fundingInvoice?: string;
  payoutSats: string;
  refundSats?: string;
  /** This wallet's invoices for the payout and any refund, kept on the phone. */
  payoutInvoice?: string;
  refundInvoice?: string;
  /** Private operator receipt; preserves the fork rather than rewriting its chain. */
  closure?: Event;
}
export const UNFUNDED_CLOSURE = "minmo/unfunded-conflict-closure@1";
export function validateClosureReceipt(
  event: Event,
  root: string,
  escrow: string,
): void {
  assertEvent(event);
  const data = JSON.parse(event.content);
  if (
    event.kind !== 30078 ||
    event.pubkey !== escrow ||
    tagValue(event, "d") !== `${UNFUNDED_CLOSURE}:${root}` ||
    data.version !== UNFUNDED_CLOSURE ||
    data.root !== root ||
    !Array.isArray(data.forkIds) ||
    data.forkIds.length < 2 ||
    new Set(data.forkIds).size !== data.forkIds.length ||
    data.forkIds.some(
      (id: unknown) => typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id),
    )
  )
    throw new ProtocolError("closure", "Invalid escrow closure receipt");
}
export interface NativeDestinationRequest {
  destination: ServiceDestination;
  refund: boolean;
}
export enum NativeRequestMethod {
  GET = "GET",
  POST = "POST",
}
export function httpAuthTemplate(
  url: string,
  method: NativeRequestMethod,
  createdAt: number,
  body?: string,
): EventTemplate {
  return {
    kind: EventKind.HTTP_AUTH,
    created_at: createdAt,
    content: "",
    tags: [
      ["u", url],
      ["method", method],
      ...(body === undefined
        ? []
        : [["payload", commit(body).digest.slice(7)]]),
    ],
  };
}
export function verifyHttpAuth(
  event: Event,
  url: string,
  method: string,
  now: number,
  body?: string,
): string {
  assertEvent(event);
  if (
    event.kind !== EventKind.HTTP_AUTH ||
    event.content !== "" ||
    Math.abs(event.created_at - now) > 60 ||
    tagValue(event, "u") !== url ||
    tagValue(event, "method") !== method ||
    (body !== undefined &&
      tagValue(event, "payload") !== commit(body).digest.slice(7))
  )
    throw new ProtocolError("http_auth", "Invalid signed request");
  return event.pubkey;
}
