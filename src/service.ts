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
}
export interface NativeQuoteRequest {
  offer: Event;
  customer: string;
  fiatAmount: string;
  channel: string;
  /** The service receives a commitment, never the private payment instructions. */
  privateTerms: ReturnType<typeof commit>;
}
export interface NativeExecutionRequest {
  root: Event;
  actions: Event[];
  quoteBytes: string;
  destination?: ServiceDestination;
  refund?: boolean;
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
