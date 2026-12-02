import {
  CoordinationClient,
  validateRecord,
  type CoordinationOutbox,
  type EventSigner,
  type PendingSubmission,
} from "./client";
import { commit, verifyCommitment } from "./commitments";
import { EventKind, SWAP_PROFILE, SwapAction } from "./constants";
import {
  assertEvent,
  matchOffers,
  parseDescriptor,
  parseOffer,
  tagValue,
  type SignedOffer,
} from "./discovery";
import {
  isTerminal,
  parseRoot,
  ProtocolError,
  reconstruct,
  SwapStatus,
} from "./swap";
import { type Event } from "./nostr";
import type {
  NativeExecutionRequest,
  NativeExecutionResult,
  NativeQuote,
  NativeQuoteRequest,
  NativeSwapRecord,
  ServiceDestination,
} from "./service";

/** Private receipt text when a receiver confirms early without its own code. */
export const RECEIVER_CONFIRMED_REFERENCE = "received-by-fiat-receiver";
/** Private receipt text when the payer says it paid without giving a code. */
export const SENDER_SENT_REFERENCE = "sent-by-fiat-sender";
/** How long a fetched escrow descriptor is reused before reading it again. */
export const DESCRIPTOR_CACHE_SECS = 5 * 60;
/** How long an escrow funding invoice counts as just given, so it's paid as is. */
export const FRESH_INVOICE_SECS = 60;
/** Swaps this recent are watched live for new steps; older ones are read on reload. */
export const WATCH_SWAPS_SECS = 24 * 60 * 60;
/**
 * How far back private messages are read past the last read: NIP-59 dates a
 * wrap up to two days early, and an hour more covers a relay slow to carry it.
 */
export const INBOX_LOOKBACK_SECS = 2 * 24 * 60 * 60 + 60 * 60;
/** At most this many swaps are watched live, newest first. */
const WATCH_SWAPS_LIMIT = 100;

export interface RelayFilter {
  ids?: string[];
  kinds?: number[];
  authors?: string[];
  [tag: `#${string}`]: string[] | undefined;
  since?: number;
  until?: number;
  limit?: number;
}
/** Stops a live subscription. */
export type Unsubscribe = () => void;
export interface RelayPort {
  query(filter: RelayFilter): Promise<Event[]>;
  publish(event: Event): Promise<void>;
  /**
   * Hands over matching events as relays receive them, until stopped.
   * Optional: without it, hosts read swaps again on a timer.
   */
  subscribe?(filter: RelayFilter, onEvent: (event: Event) => void): Unsubscribe;
}
/** Secure local persistence belongs to the host app. Keys must be scoped to the signing identity. */
export interface StoragePort {
  read<T>(key: string): Promise<T | null>;
  write<T>(key: string, value: T): Promise<void>;
}
export interface EscrowPort {
  quote(input: NativeQuoteRequest): Promise<{ quoteBytes: string }>;
  execute(input: NativeExecutionRequest): Promise<NativeExecutionResult>;
  closeUnfunded?(input: NativeExecutionRequest): Promise<{ closure: Event }>;
}
export enum PrivateMessageKind {
  RECORD = "record",
  INSTRUCTIONS = "instructions",
  RECEIPT = "receipt",
}
export interface PeerMessage {
  version: 1;
  profile: typeof SWAP_PROFILE;
  kind: PrivateMessageKind;
  root: string;
  participants: string[];
  bytes: string;
}
export interface OpenedPeerMessage {
  sender: string;
  message: PeerMessage;
}
export interface PrivateTransportPort {
  /** NIP-59 or equivalent authenticated encryption; include a self-copy for recovery. */
  send(message: PeerMessage): Promise<void>;
  /**
   * Messages in this key's inbox. With `since`, only those dated from then
   * on: a host that kept earlier ones needn't read them again.
   */
  inbox(since?: number): Promise<OpenedPeerMessage[]>;
  /** Calls `onMessage` when a new message may be waiting in the inbox. */
  watch?(onMessage: () => void): Unsubscribe | undefined;
}
export enum PaymentOutcome {
  SUCCESS = "success",
  FAILED = "failed",
  UNKNOWN = "unknown",
}
export interface WalletPort {
  createInvoice(sats: string): Promise<string>;
  parseInvoiceSats(invoice: string): Promise<string>;
  payInvoice(invoice: string): Promise<PaymentOutcome>;
  lookupInvoice(invoice: string): Promise<PaymentOutcome>;
}
export interface RuntimePorts {
  pubkey: string;
  sign: EventSigner;
  relays: RelayPort;
  privateTransport: PrivateTransportPort;
  storage: StoragePort;
  escrow: EscrowPort;
  wallet: WalletPort;
  clock?: () => number;
}
export interface PrepareInput {
  fiatAmount: string;
  channel: string;
  paymentDetails: Record<string, string>;
  /** The customer's payout (add money) or refund (cash out) destination. */
  destination?: ServiceDestination;
  /** Use an invoice from this wallet's port as the destination. */
  walletDestination?: boolean;
}
export interface PreparedSwap {
  offer: Event;
  descriptor: Event;
  quoteBytes: string;
  privateTermsBytes: string;
}

/** Portable runtime. It has no HTTP endpoint, UI, account, database, or wallet-SDK knowledge. */
export class RelaySwapEngine {
  get pubkey(): string {
    return this.ports.pubkey;
  }
  readonly client: CoordinationClient;
  private readonly clock: () => number;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly descriptors = new Map<
    string,
    { event: Event; at: number }
  >();
  /** When the escrow last handed this engine each swap's funding invoice. */
  private readonly invoicesFetched = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private inboxWatch?: Unsubscribe;
  private stepsWatch?: { roots: string; stop: Unsubscribe };
  constructor(private readonly ports: RuntimePorts) {
    this.clock = ports.clock ?? (() => Math.floor(Date.now() / 1000));
    const outbox: CoordinationOutbox = {
      pending: async () =>
        (await ports.storage.read<PendingSubmission[]>("outbox")) ?? [],
      put: async (item) => {
        const pending =
          (await ports.storage.read<PendingSubmission[]>("outbox")) ?? [];
        await ports.storage.write("outbox", [
          ...pending.filter((i) => i.event.id !== item.event.id),
          item,
        ]);
      },
      remove: async (id) => {
        await ports.storage.write(
          "outbox",
          (
            (await ports.storage.read<PendingSubmission[]>("outbox")) ?? []
          ).filter((i) => i.event.id !== id),
        );
      },
    };
    this.client = new CoordinationClient(
      ports.sign,
      {
        quote: (input) => ports.escrow.quote(input),
        publish: (event) => ports.relays.publish(event),
        publishPrivate: (record) => this.sendRecord(record),
        rememberAction: async (event) => {
          const id = event.tags.find(
            (t) => t[0] === "e" && t[3] === "root",
          )?.[1];
          const local =
            (await ports.storage.read<NativeSwapRecord[]>("records")) ?? [];
          const record = local.find((r) => r.root.id === id);
          if (record && !record.actions.some((e) => e.id === event.id)) {
            record.actions.push(event);
            await ports.storage.write("records", local);
          }
        },
      },
      outbox,
      this.clock,
    );
  }
  /** Serialize mutations to avoid sibling signatures and lost outbox writes on one device. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => undefined);
    return result;
  }
  /**
   * Calls `onChange` as soon as the relays carry something new for this key:
   * a private message (a new request, a record or instructions) or a step on
   * one of its open swaps. The host then reads `records()` again. Returns
   * undefined when the relay port can't subscribe, so the host keeps polling.
   */
  watch(onChange: () => void): Unsubscribe | undefined {
    if (!this.ports.relays.subscribe) return undefined;
    this.listeners.add(onChange);
    if (this.listeners.size === 1) {
      this.inboxWatch = this.ports.privateTransport.watch?.(() =>
        this.changed(),
      );
      void this.ports.storage
        .read<NativeSwapRecord[]>("records")
        .then((records) => this.watchSteps(records ?? []))
        .catch(() => undefined);
    }
    return () => {
      if (!this.listeners.delete(onChange) || this.listeners.size) return;
      this.inboxWatch?.();
      this.inboxWatch = undefined;
      this.stepsWatch?.stop();
      this.stepsWatch = undefined;
    };
  }
  private changed(): void {
    for (const listener of this.listeners) listener();
  }
  /** Follows steps on the open swaps among `records`, resubscribing when they change. */
  private watchSteps(records: NativeSwapRecord[]): void {
    const subscribe = this.ports.relays.subscribe?.bind(this.ports.relays);
    if (!subscribe || !this.listeners.size) return;
    const since = this.clock() - WATCH_SWAPS_SECS;
    const roots = records
      .filter((record) => {
        if (record.closure || record.root.created_at < since) return false;
        try {
          return !isTerminal(validateRecord(record));
        } catch {
          return false;
        }
      })
      .sort((a, b) => b.root.created_at - a.root.created_at)
      .slice(0, WATCH_SWAPS_LIMIT)
      .map((record) => record.root.id)
      .sort();
    const key = roots.join(",");
    if (this.stepsWatch?.roots === key) return;
    this.stepsWatch?.stop();
    this.stepsWatch = roots.length
      ? {
          roots: key,
          // Only steps from now on: the reload that follows reads the rest.
          stop: subscribe(
            { kinds: [EventKind.ACTION], "#e": roots, since: this.clock() },
            () => this.changed(),
          ),
        }
      : { roots: key, stop: () => undefined };
  }
  async discover(
    input: Parameters<typeof matchOffers>[1],
  ): Promise<SignedOffer[]> {
    // Ask only for this market's offers: verifying every unrelated offer on
    // a phone takes minutes. Offers live at most 30 minutes.
    const now = this.clock();
    const events = await this.ports.relays.query({
      kinds: [EventKind.OFFER],
      "#d": [`${SWAP_PROFILE}:${input.currency}:${input.direction}`],
      since: now - 1800,
      limit: 1000,
    });
    return matchOffers(events, input, now);
  }
  async descriptor(address: string): Promise<Event> {
    // A descriptor changes rarely; accepting shouldn't wait on the relays
    // for one this engine read minutes ago.
    const cached = this.descriptors.get(address);
    if (cached && this.clock() - cached.at < DESCRIPTOR_CACHE_SECS)
      return cached.event;
    const event = await this.fetchDescriptor(address);
    this.descriptors.set(address, { event, at: this.clock() });
    return event;
  }
  private async fetchDescriptor(address: string): Promise<Event> {
    const [kind, pubkey, ...parts] = address.split(":"),
      id = parts.join(":");
    if (
      kind !== String(EventKind.ESCROW_DESCRIPTOR) ||
      !/^[0-9a-f]{64}$/.test(pubkey) ||
      !id
    )
      throw new ProtocolError("descriptor", "Invalid descriptor address");
    const events = await this.ports.relays.query({
      kinds: [EventKind.ESCROW_DESCRIPTOR],
      authors: [pubkey],
      "#d": [id],
      limit: 20,
    });
    const valid = events
      .filter((e) => {
        try {
          assertEvent(e);
          return e.pubkey === pubkey && tagValue(e, "d") === id;
        } catch {
          return false;
        }
      })
      .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
    if (!valid[0])
      throw new ProtocolError(
        "descriptor",
        "Escrow descriptor is unavailable from relays",
      );
    parseDescriptor(valid[0], this.clock());
    return valid[0];
  }
  async propose(offer: Event, input: PrepareInput): Promise<NativeSwapRecord> {
    return this.proposePrepared(await this.prepare(offer, input));
  }
  /**
   * Quotes a swap. A destination given here is sealed into the escrow's
   * signed quote, so the escrow can pay out (or refund) without the customer
   * coming back. `walletDestination` asks this wallet for an invoice of the
   * exact quoted amount instead; if the wallet can't make one, the swap goes
   * ahead and the destination can still be given later.
   */
  async prepare(offer: Event, input: PrepareInput): Promise<PreparedSwap> {
    const parsed = parseOffer(offer, this.clock()),
      descriptor = await this.descriptor(parsed.descriptorAddress);
    const privateTermsBytes = JSON.stringify({
      paymentDetails: input.paymentDetails,
    });
    const request = {
      offer,
      customer: this.ports.pubkey,
      fiatAmount: input.fiatAmount,
      channel: input.channel,
      privateTerms: commit(privateTermsBytes),
    };
    let destination = input.destination;
    let response = destination
      ? await this.ports.escrow.quote({ ...request, destination })
      : await this.ports.escrow.quote(request);
    if (!destination && input.walletDestination) {
      try {
        const sats = (
          JSON.parse(JSON.parse(response.quoteBytes).content) as NativeQuote
        ).payoutSats;
        destination = {
          type: "lightning_invoice",
          value: await this.ports.wallet.createInvoice(sats),
        };
      } catch {
        destination = undefined;
      }
      if (destination)
        response = await this.ports.escrow.quote({ ...request, destination });
    }
    return { offer, descriptor, ...response, privateTermsBytes };
  }
  async proposePrepared(prepared: PreparedSwap): Promise<NativeSwapRecord> {
    return this.serial(async () => {
      await this.client.flush();
      const parsed = parseOffer(prepared.offer, this.clock());
      const record = await this.client.proposeQuoted(
        parsed,
        prepared.descriptor,
        prepared,
      );
      await this.remember(record);
      return record;
    });
  }
  async records(): Promise<NativeSwapRecord[]> {
    return this.serial(() => this.recordsUnlocked());
  }
  /**
   * Records already on this device, without touching the network, so a
   * screen can show known activity while `records()` refreshes it. Every
   * stored record was validated before it was written.
   */
  async savedRecords(): Promise<NativeSwapRecord[]> {
    const local =
      (await this.ports.storage.read<NativeSwapRecord[]>("records")) ?? [];
    return [...local].sort((a, b) => b.root.created_at - a.root.created_at);
  }
  private async recordsUnlocked(): Promise<NativeSwapRecord[]> {
    // Public state and committed private terms are recoverable without the Minmo index.
    const local =
      (await this.ports.storage.read<NativeSwapRecord[]>("records")) ?? [];
    // Messages read before were saved below; read only what came since.
    // The first read on a phone (or after restoring the 12 words) reads all.
    const readAt = this.clock(),
      lastRead = await this.ports.storage.read<number>("inboxReadAt");
    for (const { sender, message } of await this.ports.privateTransport.inbox(
      lastRead === null ? undefined : lastRead - INBOX_LOOKBACK_SECS,
    )) {
      if (
        message.version !== 1 ||
        message.profile !== SWAP_PROFILE ||
        !message.participants.includes(this.ports.pubkey) ||
        !message.participants.includes(sender)
      )
        continue;
      try {
        if (message.kind === PrivateMessageKind.RECORD) {
          const record = JSON.parse(message.bytes) as NativeSwapRecord,
            state = validateRecord(record);
          if (
            record.root.id !== message.root ||
            !message.participants.includes(state.root.agent) ||
            !message.participants.includes(state.root.customer) ||
            message.participants.length !== 2 ||
            (sender !== state.root.agent && sender !== state.root.customer)
          )
            continue;
          const existing = local.find((r) => r.root.id === record.root.id);
          if (!existing) local.push(record);
          else if (record.closure) {
            const merged = {
              ...existing,
              closure: record.closure,
              actions: [
                ...new Map(
                  [...existing.actions, ...record.actions].map((e) => [
                    e.id,
                    e,
                  ]),
                ).values(),
              ],
            };
            validateRecord(merged);
            Object.assign(existing, merged);
          }
        } else {
          await this.ports.storage.write(
            `private.${message.root}.${message.kind}.${commit(message.bytes).digest}`,
            { sender, bytes: message.bytes },
          );
          const references =
            (await this.ports.storage.read<string[]>(
              `messages.${message.root}`,
            )) ?? [];
          const key = `private.${message.root}.${message.kind}.${commit(message.bytes).digest}`;
          if (!references.includes(key))
            await this.ports.storage.write(`messages.${message.root}`, [
              ...references,
              key,
            ]);
        }
      } catch {
        /* Invalid peer payloads cannot replace a validated record. */
      }
    }
    for (const record of local) {
      const incoming = await this.ports.relays.query({
        kinds: [EventKind.ACTION],
        "#e": [record.root.id],
        limit: 500,
      });
      record.actions = [
        ...new Map(
          [...record.actions, ...incoming].map((e) => [e.id, e]),
        ).values(),
      ];
      validateRecord(record);
    }
    await this.ports.storage.write("records", local);
    // Only once everything read is saved, so a failed read is read again.
    await this.ports.storage.write("inboxReadAt", readAt);
    this.watchSteps(local);
    return local.sort((a, b) => b.root.created_at - a.root.created_at);
  }
  async act(
    record: NativeSwapRecord,
    action: SwapAction,
    data?: Record<string, unknown>,
  ): Promise<NativeSwapRecord> {
    return this.serial(async () => {
      await this.client.flush();
      const current = await this.refresh(record);
      if (current.closure)
        throw new ProtocolError("closure", "This request is closed");
      if (action === SwapAction.ACCEPT) {
        const root = parseRoot(current.root);
        if (this.clock() >= root.expiresAt)
          throw new ProtocolError(
            "accept",
            "This request expired before it was accepted",
          );
        const descriptor = await this.descriptor(root.descriptorAddress);
        if (descriptor.id !== root.descriptorId)
          throw new ProtocolError(
            "accept",
            "The escrow service changed since this request was made",
          );
      }
      // The new step is ours: keep it without reading the relays again.
      const event = await this.client.act(current, action, data);
      const next = { ...current, actions: [...current.actions, event] };
      validateRecord(next);
      await this.remember(next);
      return next;
    });
  }
  async execute(
    record: NativeSwapRecord,
    destination?: ServiceDestination,
    refund = false,
  ): Promise<NativeSwapRecord> {
    return this.serial(async () =>
      this.executeUnlocked(await this.refresh(record), destination, refund),
    );
  }
  async closeUnfunded(record: NativeSwapRecord): Promise<NativeSwapRecord> {
    return this.serial(async () => {
      const current = await this.refresh(record);
      const state = validateRecord(current);
      if (![state.root.agent, state.root.customer].includes(this.ports.pubkey))
        throw new ProtocolError(
          "closure",
          "Only a participant can close this request",
        );
      if (!state.forked)
        throw new ProtocolError("closure", "This request is not on hold");
      if (!current.closure) {
        if (!this.ports.escrow.closeUnfunded)
          throw new ProtocolError(
            "closure",
            "This escrow service cannot close held requests",
          );
        const result = await this.ports.escrow.closeUnfunded({
          root: current.root,
          actions: current.actions,
          quoteBytes: current.quoteBytes,
        });
        current.closure = result.closure;
        validateRecord(current);
        await this.remember(current);
      }
      await this.sendMessage(
        current,
        PrivateMessageKind.RECORD,
        JSON.stringify(current),
      );
      return current;
    });
  }
  private async executeUnlocked(
    record: NativeSwapRecord,
    destination?: ServiceDestination,
    refund = false,
    paid = false,
  ): Promise<NativeSwapRecord> {
    validateRecord(record);
    if (record.closure)
      throw new ProtocolError("closure", "This request is closed");
    const response = await this.ports.escrow.execute({
      root: record.root,
      actions: record.actions,
      quoteBytes: record.quoteBytes,
      ...(destination ? { destination, refund } : {}),
      ...(paid ? { paid: true } : {}),
    });
    for (const event of response.events) {
      assertEvent(event);
      const candidate = reconstruct(parseRoot(record.root), [
        ...record.actions,
        event,
      ]);
      if (!candidate.chain.some((a) => a.id === event.id))
        throw new ProtocolError("execution", "Invalid escrow attestation");
      record.actions.push(event);
      await this.remember(record);
      await this.ports.relays.publish(event);
    }
    record.fundingInvoice = response.fundingInvoice ?? record.fundingInvoice;
    if (response.fundingInvoice)
      this.invoicesFetched.set(record.root.id, this.clock());
    record.refundSats = response.refundSats;
    await this.remember(record);
    return record;
  }
  async bindWalletDestination(
    record: NativeSwapRecord,
    refund = false,
  ): Promise<NativeSwapRecord> {
    const invoice = await this.ports.wallet.createInvoice(record.payoutSats);
    return this.execute(
      {
        ...record,
        ...(refund ? { refundInvoice: invoice } : { payoutInvoice: invoice }),
      },
      { type: "lightning_invoice", value: invoice },
      refund,
    );
  }
  async fund(record: NativeSwapRecord): Promise<NativeSwapRecord> {
    return this.serial(async () => {
      let current = await this.refresh(record);
      // The escrow gave its invoice moments ago (the step before funding):
      // pay it rather than asking again.
      const fetchedAt = this.invoicesFetched.get(current.root.id);
      const fresh =
        !!current.fundingInvoice &&
        fetchedAt !== undefined &&
        this.clock() - fetchedAt < FRESH_INVOICE_SECS &&
        validateRecord(current).status === SwapStatus.ACCEPTED;
      if (!fresh) current = await this.executeUnlocked(current);
      const state = validateRecord(current),
        provider =
          state.root.terms.direction === "fiat_to_btc"
            ? state.root.agent
            : state.root.customer;
      if (
        state.forked ||
        state.disputed ||
        current.closure ||
        provider !== this.ports.pubkey ||
        state.status !== SwapStatus.ACCEPTED ||
        !current.fundingInvoice
      )
        throw new ProtocolError(
          "funding",
          "This wallet cannot fund the swap now",
        );
      if (
        (await this.ports.wallet.parseInvoiceSats(current.fundingInvoice)) !==
        state.root.terms.bitcoin.amount
      )
        throw new ProtocolError(
          "funding",
          "Escrow invoice amount does not match signed terms",
        );
      const key = `funding.${current.root.id}`;
      const attempt = await this.ports.storage.read<{
        invoice: string;
        outcome: PaymentOutcome;
      }>(key);
      if (attempt && attempt.outcome !== PaymentOutcome.FAILED) {
        const known = await this.ports.wallet.lookupInvoice(attempt.invoice);
        if (known !== PaymentOutcome.SUCCESS)
          throw new ProtocolError(
            "payment_unknown",
            "Check the wallet payment outcome before trying again",
          );
      } else {
        await this.ports.storage.write(key, {
          invoice: current.fundingInvoice,
          outcome: PaymentOutcome.UNKNOWN,
        });
        const outcome = await this.ports.wallet.payInvoice(
          current.fundingInvoice,
        );
        await this.ports.storage.write(key, {
          invoice: current.fundingInvoice,
          outcome,
        });
        if (outcome !== PaymentOutcome.SUCCESS)
          throw new ProtocolError(
            "payment_unknown",
            "Payment has not completed; check its outcome before retrying",
          );
      }
      // Just paid: the escrow should look for the payment straight away.
      return this.executeUnlocked(current, undefined, false, true);
    });
  }
  async sendInstructions(
    record: NativeSwapRecord,
    details: Record<string, string>,
  ): Promise<ReturnType<typeof commit>> {
    const bytes = JSON.stringify({ paymentDetails: details });
    await this.sendMessage(record, PrivateMessageKind.INSTRUCTIONS, bytes);
    return commit(bytes);
  }
  /**
   * Fiat sender: claim the payment as sent. If the receiver already confirmed
   * it (Minmo's early confirmation, see DEVIATIONS.md), nothing is published:
   * a late fiat_sent would be invalid, and racing one would fork the chain.
   */
  async recordFiatSent(
    record: NativeSwapRecord,
    reference?: string,
  ): Promise<NativeSwapRecord> {
    const current = await this.refresh(record);
    if (validateRecord(current).status !== SwapStatus.SECURED) return current;
    const commitment = await this.sendReceipt(
      current,
      reference?.trim() || SENDER_SENT_REFERENCE,
    );
    return this.act(current, SwapAction.FIAT_SENT, {
      payment_reference: commitment,
    });
  }
  /**
   * Fiat receiver: confirm the payment and authorize settlement. After the
   * sender's fiat_sent this confirms their reference. Straight from secured
   * (Minmo's early confirmation, see DEVIATIONS.md) the receiver commits its
   * own reference, such as the provider's transaction code.
   */
  async confirmFiatReceived(
    record: NativeSwapRecord,
    reference?: string,
  ): Promise<NativeSwapRecord> {
    let current = await this.refresh(record);
    const state = validateRecord(current);
    // Already confirmed and authorized, or finished: a repeat (an automatic
    // step replayed from an older copy of the swap) has nothing left to sign.
    if (
      ![
        SwapStatus.SECURED,
        SwapStatus.FIAT_SENT,
        SwapStatus.FIAT_CONFIRMED,
      ].includes(state.status)
    )
      return current;
    if (state.status === SwapStatus.SECURED) {
      const commitment = await this.sendReceipt(
        current,
        reference?.trim() || RECEIVER_CONFIRMED_REFERENCE,
      );
      current = await this.act(current, SwapAction.FIAT_CONFIRMED, {
        payment_reference: commitment,
      });
    } else if (state.status === SwapStatus.FIAT_SENT) {
      current = await this.act(current, SwapAction.FIAT_CONFIRMED, {
        payment_reference: state.paymentReference,
      });
    }
    return this.act(current, SwapAction.AUTHORIZE_SETTLEMENT);
  }
  async sendReceipt(
    record: NativeSwapRecord,
    reference: string,
  ): Promise<ReturnType<typeof commit>> {
    const bytes = JSON.stringify({ root: record.root.id, reference });
    await this.sendMessage(record, PrivateMessageKind.RECEIPT, bytes);
    return commit(bytes);
  }
  async instructions(
    record: NativeSwapRecord,
  ): Promise<Record<string, string> | null> {
    const state = validateRecord(record),
      accept = state.chain.find((a) => a.action === SwapAction.ACCEPT);
    const evidence = accept?.data?.evidence as
      { type: string; value: string }[] | undefined;
    for (const key of (await this.ports.storage.read<string[]>(
      `messages.${record.root.id}`,
    )) ?? []) {
      const message = await this.ports.storage.read<{
        sender: string;
        bytes: string;
      }>(key);
      if (
        message?.sender === state.root.agent &&
        evidence?.some(
          (e) =>
            e.type === "commitment" && e.value === commit(message.bytes).digest,
        )
      )
        return JSON.parse(message.bytes).paymentDetails;
    }
    return null;
  }
  private async sendRecord(record: NativeSwapRecord): Promise<void> {
    await this.remember(record);
    await this.sendMessage(
      record,
      PrivateMessageKind.RECORD,
      JSON.stringify({ ...record, actions: [] }),
    );
  }
  private async sendMessage(
    record: NativeSwapRecord,
    kind: PrivateMessageKind,
    bytes: string,
  ): Promise<void> {
    const root = parseRoot(record.root);
    await this.ports.privateTransport.send({
      version: 1,
      profile: SWAP_PROFILE,
      kind,
      root: root.id,
      participants: [root.agent, root.customer],
      bytes,
    });
  }
  private async refresh(record: NativeSwapRecord): Promise<NativeSwapRecord> {
    const events = await this.ports.relays.query({
      kinds: [EventKind.ACTION],
      "#e": [record.root.id],
      limit: 500,
    });
    const local = (
      (await this.ports.storage.read<NativeSwapRecord[]>("records")) ?? []
    ).find((r) => r.root.id === record.root.id);
    const current = {
      ...record,
      payoutInvoice: record.payoutInvoice ?? local?.payoutInvoice,
      refundInvoice: record.refundInvoice ?? local?.refundInvoice,
      closure: local?.closure ?? record.closure,
      actions: [
        ...new Map(
          [...record.actions, ...(local?.actions ?? []), ...events].map((e) => [
            e.id,
            e,
          ]),
        ).values(),
      ],
    };
    validateRecord(current);
    await this.remember(current);
    return current;
  }
  private async remember(record: NativeSwapRecord): Promise<void> {
    const records =
      (await this.ports.storage.read<NativeSwapRecord[]>("records")) ?? [];
    const index = records.findIndex((r) => r.root.id === record.root.id);
    if (index < 0) records.push(record);
    else records[index] = record;
    await this.ports.storage.write("records", records);
    this.watchSteps(records);
  }
}
