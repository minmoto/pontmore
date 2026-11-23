import { actionTemplate, rootTemplate } from "./events";
import { commit, verifyCommitment } from "./commitments";
import {
  assertEvent,
  parseDescriptor,
  parseOffer,
  satsForOffer,
  validateDescriptorBinding,
  type SignedOffer,
} from "./discovery";
import {
  Direction,
  parseRoot,
  ProtocolError,
  reconstruct,
  type SwapState,
} from "./swap";
import { SERVICE_VERSION, SwapAction } from "./constants";
import type { Event, EventTemplate } from "./nostr";
import { validateClosureReceipt } from "./service";
import type {
  NativeQuote,
  NativeQuoteRequest,
  NativeSwapRecord,
} from "./service";

export type EventSigner = (template: EventTemplate) => Promise<Event>;
export enum SubmissionKind {
  CREATE = "create",
  ACTION = "action",
}
export interface PendingSubmission {
  kind: SubmissionKind;
  event: Event;
  quoteBytes?: string;
  privateTermsBytes?: string;
}
/** Persist before network work; retry the same signed bytes after a restart. */
export interface CoordinationOutbox {
  put(item: PendingSubmission): Promise<void>;
  pending(): Promise<PendingSubmission[]>;
  remove(id: string): Promise<void>;
}
export interface CoordinationTransport {
  quote(input: NativeQuoteRequest): Promise<{ quoteBytes: string }>;
  publish(event: Event): Promise<void>;
  /** Encrypted peer transport and self-copy for recovery, independent of the operator API. */
  publishPrivate(record: NativeSwapRecord): Promise<void>;
  rememberAction?(event: Event): Promise<void>;
}

export function validateRecord(record: NativeSwapRecord): SwapState {
  const root = parseRoot(record.root);
  if (
    !verifyCommitment(record.quoteBytes, root.commitments.quote) ||
    !verifyCommitment(record.privateTermsBytes, root.commitments.private_terms)
  )
    throw new ProtocolError(
      "commitments",
      "Operator returned altered private bytes",
    );
  const quoteEvent = JSON.parse(record.quoteBytes) as Event;
  assertEvent(quoteEvent);
  const quote = JSON.parse(quoteEvent.content) as NativeQuote;
  if (
    quote.version !== SERVICE_VERSION ||
    quoteEvent.pubkey !== root.escrow ||
    quote.customer !== root.customer ||
    quote.agent !== root.agent ||
    quote.descriptorId !== root.descriptorId ||
    quote.escrow !== root.escrow ||
    quote.resolver !== root.resolver ||
    JSON.stringify(quote.terms) !== JSON.stringify(root.terms) ||
    record.payoutSats !== quote.payoutSats ||
    !verifyCommitment(record.privateTermsBytes, quote.privateTerms)
  )
    throw new ProtocolError("quote", "Record does not match its signed quote");
  const state = reconstruct(root, record.actions);
  if (record.closure) {
    validateClosureReceipt(record.closure, root.id, root.escrow);
    const receipt = JSON.parse(record.closure.content);
    if (
      !state.forked ||
      !receipt.forkIds.every((id: string) =>
        record.actions.some((event) => event.id === id),
      )
    )
      throw new ProtocolError(
        "closure",
        "Closure does not match the conflicting updates",
      );
  }
  return state;
}

/** The longest window to accept a quoted request this client trusts. */
export const MAX_QUOTE_WINDOW_SECS = 30 * 60;

export class CoordinationClient {
  constructor(
    private readonly sign: EventSigner,
    private readonly transport: CoordinationTransport,
    private readonly outbox: CoordinationOutbox,
    private readonly clock = () => Math.floor(Date.now() / 1000),
  ) {}

  async propose(
    offerEvent: Event,
    descriptor: Event,
    input: Omit<NativeQuoteRequest, "offer" | "privateTerms"> & {
      privateTermsBytes: string;
    },
  ): Promise<NativeSwapRecord> {
    const offer = parseOffer(offerEvent, this.clock());
    const { privateTermsBytes, ...terms } = input;
    const response = await this.transport.quote({
      ...terms,
      privateTerms: commit(privateTermsBytes),
      offer: offerEvent,
    });
    return this.proposeQuoted(offer, descriptor, {
      ...response,
      privateTermsBytes,
    });
  }

  async proposeQuoted(
    offer: SignedOffer,
    descriptor: Event,
    response: { quoteBytes: string; privateTermsBytes: string },
  ): Promise<NativeSwapRecord> {
    const quoteEvent = JSON.parse(response.quoteBytes) as Event;
    assertEvent(quoteEvent);
    const quote = JSON.parse(quoteEvent.content) as NativeQuote;
    parseDescriptor(descriptor, this.clock());
    if (
      quote.version !== SERVICE_VERSION ||
      quoteEvent.pubkey !== descriptor.pubkey ||
      quote.escrow !== descriptor.pubkey ||
      quote.agent !== offer.event.pubkey ||
      quote.offerId !== offer.event.id ||
      quote.resolver !== offer.resolver ||
      quote.descriptorAddress !== offer.descriptorAddress ||
      quote.descriptorId !== descriptor.id ||
      // The service gives a fixed window to accept, which may outlast the
      // offer; it only had to be live when quoted.
      quote.expiresAt <= this.clock() ||
      quote.expiresAt > this.clock() + MAX_QUOTE_WINDOW_SECS ||
      quote.terms.direction !== offer.direction ||
      quote.terms.fiat.currency !== offer.currency ||
      quote.terms.bitcoin.amount !==
        satsForOffer(offer, quote.terms.fiat.amount) ||
      !offer.channels.includes(quote.terms.payment_channel) ||
      !verifyCommitment(response.privateTermsBytes, quote.privateTerms)
    )
      throw new ProtocolError(
        "quote",
        "Quote is incompatible with the selected offer",
      );
    const root = await this.sign(
      rootTemplate({
        agent: quote.agent,
        customer: quote.customer,
        escrow: quote.escrow,
        resolver: quote.resolver,
        descriptorId: descriptor.id,
        descriptorAddress: quote.descriptorAddress,
        quoteEventId: quoteEvent.id,
        terms: quote.terms,
        expiresAt: quote.expiresAt,
        createdAt: this.clock(),
        commitments: {
          quote: commit(response.quoteBytes),
          private_terms: commit(response.privateTermsBytes),
        },
      }),
    );
    const parsed = parseRoot(root);
    validateDescriptorBinding(parsed, descriptor, descriptor, this.clock());
    const submission = {
      kind: SubmissionKind.CREATE,
      event: root,
      ...response,
    };
    await this.outbox.put(submission);
    const record: NativeSwapRecord = {
      root,
      actions: [],
      ...response,
      payoutSats: quote.payoutSats,
    };
    validateRecord(record);
    await this.transport.publishPrivate(record);
    await this.transport.publish(quoteEvent);
    await this.transport.publish(root);
    await this.outbox.remove(root.id);
    return record;
  }

  async act(
    record: NativeSwapRecord,
    action: SwapAction,
    data?: Record<string, unknown>,
  ): Promise<Event> {
    const state = validateRecord(record);
    if (state.forked)
      throw new ProtocolError(
        "fork",
        "Swap is frozen because conflicting actions were signed",
      );
    const event = await this.sign(
      actionTemplate(state.root.id, state.tip, action, this.clock(), data),
    );
    const candidate = reconstruct(state.root, [...record.actions, event]);
    if (!candidate.chain.some((a) => a.id === event.id))
      throw new ProtocolError(
        "action",
        "This identity cannot perform that action now",
      );
    await this.outbox.put({ kind: SubmissionKind.ACTION, event });
    await this.transport.rememberAction?.(event);
    await this.transport.publish(event);
    await this.outbox.remove(event.id);
    return event;
  }

  async flush(): Promise<void> {
    for (const item of await this.outbox.pending()) {
      if (item.kind === SubmissionKind.CREATE) {
        if (!item.quoteBytes || !item.privateTermsBytes)
          throw new ProtocolError("outbox", "Creation payload is missing");
        const quote = JSON.parse(
          JSON.parse(item.quoteBytes).content,
        ) as NativeQuote;
        const record = {
          root: item.event,
          actions: [],
          quoteBytes: item.quoteBytes,
          privateTermsBytes: item.privateTermsBytes,
          payoutSats: quote.payoutSats,
        };
        validateRecord(record);
        await this.transport.publishPrivate(record);
        await this.transport.publish(JSON.parse(item.quoteBytes) as Event);
        await this.transport.publish(item.event);
      } else {
        await this.transport.rememberAction?.(item.event);
        await this.transport.publish(item.event);
      }
      await this.outbox.remove(item.event.id);
    }
  }
}
