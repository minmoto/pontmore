import { SWAP_PROFILE, SwapAction } from "./constants.js";
import {
  DESK_OFFER_LIFETIME_SECS,
  deskMarkets,
  deskOffers,
  deskPaymentDetails,
  deskQuoteCurrency,
  type DeskConfiguration,
} from "./desk.js";
import { OfferStatus, offerTemplate, tagValue } from "./discovery.js";
import type { Event, EventTemplate } from "./nostr.js";
import { RelaySwapEngine, type RuntimePorts, type Unsubscribe } from "./runtime.js";
import type { NativeSwapRecord } from "./service.js";
import { validateRecord } from "./client.js";
import { Direction, SwapStatus, fiatReceiver, fiatSender, isTerminal, type SwapState } from "./swap.js";

/** How often an always-on agent reads its swaps when relays can't push changes. */
export const AGENT_POLL_SECS = 30;
/**
 * How long after both sides finished an agent waits for the escrow to pay
 * its payout (cash out) or refund (add money) before giving a fresh invoice.
 */
export const AGENT_RECEIVE_AFTER_SECS = 60;
/** The least time between two fresh invoices for the same swap. */
export const AGENT_REBIND_SECS = 5 * 60;
/** How long a withdrawn offer stays on relays, marked cancelled. */
const WITHDRAWN_OFFER_SECS = 180;

/** The step an agent was taking when a hook reports an error. */
export enum AgentStep {
  PUBLISH = "publish",
  READ = "read",
  ACCEPT = "accept",
  DECLINE = "decline",
  FUND = "fund",
  PAY_FIAT = "pay_fiat",
  CONFIRM_FIAT = "confirm_fiat",
  RECEIVE = "receive",
}

/** A swap as an agent's hooks see it. */
export interface AgentSwap {
  id: string;
  status: SwapStatus;
  direction: Direction;
  customer: string;
  currency: string;
  /** Fiat the customer pays (add money) or receives (cash out), as a decimal. */
  fiatAmount: string;
  /** Versioned payment channel, like `mpesa_phone_ke_kes@1`. */
  channel: string;
  /** Sats the escrow holds for the swap, before its fee. */
  sats: string;
  /**
   * The customer's private payment details from the request. On cash out,
   * where the agent sends the fiat.
   */
  customerDetails: Record<string, string>;
  record: NativeSwapRecord;
  state: SwapState;
}

export interface AgentHooks {
  /**
   * The market BTC price in `currency` as a decimal string, like "8450000"
   * for KES. Offers apply the desk's fee or own dollar rate to it.
   */
  btcRate(currency: string): Promise<string>;
  /** Sats the agent's wallet can spend now. Caps what add-money offers sell. */
  balanceSats(): Promise<string>;
  /** Whether to take a request. Every request the desk can serve is taken if left out. */
  shouldAccept?(swap: AgentSwap): Promise<boolean>;
  /**
   * Cash out: send `swap.fiatAmount` to the customer using
   * `swap.customerDetails`, and return the provider's reference (or nothing).
   * Called at most once per swap. If it throws, the agent can't tell whether
   * money moved, so it never calls again for that swap: settle it by calling
   * `PontmoreAgent.fiatSent` once you know. Leave it out to send fiat
   * yourself and call `fiatSent`.
   */
  payFiat?(swap: AgentSwap): Promise<string | void>;
  /**
   * Add money: whether the customer's fiat has arrived. Return the
   * provider's reference ("" for none) once it has, null until then. Polled
   * while the swap waits. Leave it out to call `PontmoreAgent.fiatReceived`
   * from your provider's webhook instead.
   */
  checkFiatReceived?(swap: AgentSwap): Promise<string | null>;
  /** A swap of this agent's changed status. */
  onSwap?(swap: AgentSwap): void;
  /** Something failed; the agent keeps running and retries where it safely can. */
  onError?(error: unknown, context: { step: AgentStep; swapId?: string }): void;
}

export interface AgentOptions {
  ports: RuntimePorts;
  desk: DeskConfiguration;
  hooks: AgentHooks;
  /** How long each offer lasts. Defaults to `DESK_OFFER_LIFETIME_SECS`. */
  offerLifetimeSecs?: number;
  /** How often offers are renewed. Defaults to half their lifetime. */
  renewEverySecs?: number;
  /** How often swaps are read on a timer, besides live relay updates. */
  pollEverySecs?: number;
  /** For tests: an engine built from the same ports. */
  engine?: RelaySwapEngine;
}

/** A cancelled copy of an offer, so clients drop it at once. */
export function withdrawnOfferTemplate(offer: Event, now: number): EventTemplate {
  return {
    kind: offer.kind,
    content: offer.content,
    created_at: Math.max(now, offer.created_at + 1),
    tags: offer.tags.map((t) =>
      t[0] === "s"
        ? ["s", OfferStatus.CANCELLED]
        : t[0] === "expires_at" || t[0] === "expiration"
          ? [t[0], String(now + WITHDRAWN_OFFER_SECS)]
          : t,
    ),
  };
}

interface FiatPayment {
  started: number;
  reference?: string;
  done?: boolean;
}

/**
 * An always-on Pontmore agent: it keeps a desk's offers live, takes requests,
 * locks its sats with the escrow, and hands fiat to the host's hooks. Minmo
 * customers see its offers in Add money and Cash out like any phone desk's.
 */
export class PontmoreAgent {
  readonly engine: RelaySwapEngine;
  private readonly clock: () => number;
  private readonly lifetime: number;
  private desk: DeskConfiguration;
  private offers: Event[] = [];
  private profilePublished = false;
  private timers: ReturnType<typeof setInterval>[] = [];
  private unwatch?: Unsubscribe;
  private running?: Promise<void>;
  private again = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly seen = new Map<string, SwapStatus>();
  private readonly rebound = new Map<string, number>();
  /** Swaps whose unknown fiat payout was already reported by this process. */
  private readonly unknownPayouts = new Set<string>();

  constructor(private readonly options: AgentOptions) {
    this.engine = options.engine ?? new RelaySwapEngine(options.ports);
    this.clock = options.ports.clock ?? (() => Math.floor(Date.now() / 1000));
    this.desk = options.desk;
    this.lifetime = options.offerLifetimeSecs ?? DESK_OFFER_LIFETIME_SECS;
  }

  get pubkey(): string {
    return this.options.ports.pubkey;
  }

  /** Publishes offers and starts serving requests until `stop`. */
  async start(): Promise<void> {
    if (this.timers.length) return;
    await this.publishOffers().catch((e) => this.fail(e, AgentStep.PUBLISH));
    const renew = (this.options.renewEverySecs ?? Math.floor(this.lifetime / 2)) * 1000;
    const poll = (this.options.pollEverySecs ?? AGENT_POLL_SECS) * 1000;
    this.timers = [
      setInterval(() => void this.publishOffers().catch((e) => this.fail(e, AgentStep.PUBLISH)), renew),
      setInterval(() => void this.tick(), poll),
    ];
    this.unwatch = this.engine.watch(() => void this.tick());
    await this.tick();
  }

  /** Withdraws offers and stops. Swaps in flight resume on the next `start`. */
  async stop(): Promise<void> {
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.unwatch?.();
    this.unwatch = undefined;
    await this.running;
    await this.withdrawOffers();
  }

  /** Changes the desk and republishes its offers. */
  async update(desk: DeskConfiguration): Promise<void> {
    this.desk = desk;
    this.profilePublished = false;
    await this.publishOffers();
  }

  /** Signs and publishes the desk's offers, withdrawing sides it can't fill now. */
  async publishOffers(): Promise<Event[]> {
    return this.serial(async () => {
      const { hooks, ports } = this.options;
      const now = this.clock();
      const reserved = (await this.engine.savedRecords()).reduce((sum, record) => {
        try {
          const state = validateRecord(record);
          return state.root.agent === this.pubkey &&
            state.root.terms.direction === Direction.FIAT_TO_BTC &&
            state.status === SwapStatus.ACCEPTED
            ? sum + BigInt(state.root.terms.bitcoin.amount)
            : sum;
        } catch {
          return sum;
        }
      }, 0n);
      const balance = BigInt(await hooks.balanceSats()) - reserved;
      const spendable = (balance > 0n ? balance : 0n).toString();
      const published: Event[] = [];
      let priced = 0,
        lastError: unknown;
      for (const market of deskMarkets(this.desk)) {
        let rate: string;
        try {
          rate = await hooks.btcRate(deskQuoteCurrency(market));
          priced++;
        } catch (error) {
          // One currency without a rate sits out this round.
          lastError = error;
          continue;
        }
        for (const offer of deskOffers(market, rate, spendable, now)) {
          const slot = `${SWAP_PROFILE}:${offer.currency}:${offer.direction}`;
          const previous = this.offers.find((e) => tagValue(e, "d") === slot);
          const createdAt = Math.max(now, (previous?.created_at ?? 0) + 1);
          const event = await ports.sign(offerTemplate({ ...offer, expiresAt: createdAt + this.lifetime }, createdAt));
          await ports.relays.publish(event);
          published.push(event);
        }
      }
      if (!priced) throw lastError ?? new Error("No rate available");
      for (const old of this.offers)
        if (!published.some((e) => tagValue(e, "d") === tagValue(old, "d")))
          await ports.relays.publish(await ports.sign(withdrawnOfferTemplate(old, now)));
      this.offers = published;
      // The relay keeps a profile only for a key it already knows from an offer.
      if (published.length && !this.profilePublished) {
        await ports.relays.publish(
          await ports.sign({
            kind: 0,
            created_at: now,
            tags: [],
            content: JSON.stringify({ name: this.desk.name.trim() }),
          }),
        );
        this.profilePublished = true;
      }
      return published;
    });
  }

  /** Cancels every live offer this agent published. */
  async withdrawOffers(): Promise<void> {
    await this.serial(async () => {
      const now = this.clock();
      for (const old of this.offers)
        await this.options.ports.relays.publish(await this.options.ports.sign(withdrawnOfferTemplate(old, now)));
      this.offers = [];
    });
  }

  /** Reads swaps and takes every step that is this agent's to take. */
  tick(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        let records: NativeSwapRecord[];
        try {
          records = await this.engine.records();
        } catch (error) {
          this.fail(error, AgentStep.READ);
          break;
        }
        for (const record of records) await this.advance(record);
      } while (this.again);
    })().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** This agent's swaps, newest first, from local storage. */
  async swaps(): Promise<AgentSwap[]> {
    const swaps: AgentSwap[] = [];
    for (const record of await this.engine.savedRecords()) {
      const swap = this.view(record);
      if (swap) swaps.push(swap);
    }
    return swaps;
  }

  /**
   * Add money: the customer's fiat arrived. Confirms it and authorizes the
   * escrow to pay the customer. Call it from your provider's webhook.
   */
  async fiatReceived(swapId: string, reference?: string): Promise<AgentSwap> {
    const record = await this.find(swapId);
    const next = await this.serial(() => this.engine.confirmFiatReceived(record, reference));
    return this.view(next)!;
  }

  /**
   * Cash out: the agent sent the customer's fiat. Records it, so the
   * customer can confirm. Use it when `payFiat` is left out or failed.
   */
  async fiatSent(swapId: string, reference?: string): Promise<AgentSwap> {
    const record = await this.find(swapId);
    const next = await this.serial(async () => {
      await this.options.ports.storage.write<FiatPayment>(fiatKey(swapId), {
        started: this.clock(),
        reference,
        done: true,
      });
      return this.engine.recordFiatSent(record, reference);
    });
    return this.view(next)!;
  }

  private async find(swapId: string): Promise<NativeSwapRecord> {
    const record = (await this.engine.savedRecords()).find((r) => r.root.id === swapId);
    if (!record) throw new Error(`Unknown swap ${swapId}`);
    return record;
  }

  private view(record: NativeSwapRecord): AgentSwap | null {
    let state: SwapState;
    try {
      state = validateRecord(record);
    } catch {
      return null;
    }
    const { root } = state;
    if (root.agent !== this.pubkey) return null;
    let customerDetails: Record<string, string> = {};
    try {
      customerDetails = JSON.parse(record.privateTermsBytes).paymentDetails ?? {};
    } catch {
      /* Requests without details still show. */
    }
    return {
      id: root.id,
      status: state.status,
      direction: root.terms.direction,
      customer: root.customer,
      currency: root.terms.fiat.currency,
      fiatAmount: root.terms.fiat.amount,
      channel: root.terms.payment_channel,
      sats: root.terms.bitcoin.amount,
      customerDetails,
      record,
      state,
    };
  }

  private async advance(record: NativeSwapRecord): Promise<void> {
    let swap = this.view(record);
    if (!swap) return;
    this.report(swap);
    const { state } = swap;
    if (record.closure || state.forked || state.disputed || isTerminal(state)) return;
    const me = this.pubkey,
      now = this.clock(),
      { root } = state,
      addMoney = root.terms.direction === Direction.FIAT_TO_BTC;
    try {
      switch (state.status) {
        case SwapStatus.PROPOSED:
          if (now < root.expiresAt) swap = await this.answer(swap);
          break;
        case SwapStatus.ACCEPTED:
          if (me === fiatReceiver(root)) swap = await this.fund(swap);
          break;
        case SwapStatus.SECURED:
        case SwapStatus.FIAT_SENT:
          if (me === fiatSender(root)) {
            if (state.status === SwapStatus.SECURED) swap = await this.payFiat(swap);
          } else swap = await this.checkFiat(swap);
          break;
        case SwapStatus.FIAT_CONFIRMED:
          // Confirmed but not yet authorized, as after a restart between the two.
          if (me === fiatReceiver(root)) swap = await this.confirm(swap);
          break;
        case SwapStatus.SETTLEMENT_AUTHORIZED:
        case SwapStatus.REFUND_AUTHORIZED: {
          const refund = state.status === SwapStatus.REFUND_AUTHORIZED;
          // The agent is paid out on cash out and refunded on add money.
          if (refund === addMoney) await this.receive(swap, refund);
          break;
        }
      }
    } catch (error) {
      this.fail(error, stepFor(state.status, me === fiatSender(root)), swap.id);
    }
    if (swap) this.report(swap);
  }

  private async answer(swap: AgentSwap): Promise<AgentSwap> {
    const market = deskMarkets(this.desk).find((m) => m.currency === swap.currency);
    const served =
      !!market &&
      market.channels.includes(swap.channel) &&
      (this.desk.directions ?? Object.values(Direction)).includes(swap.direction);
    const take = served && swap.customer !== this.pubkey && ((await this.options.hooks.shouldAccept?.(swap)) ?? true);
    if (!take) return this.view(await this.serial(() => this.engine.act(swap.record, SwapAction.DECLINE)))!;
    let record = await this.serial(async () => {
      const commitment = await this.engine.sendInstructions(swap.record, deskPaymentDetails(market!, swap.channel));
      return this.engine.act(swap.record, SwapAction.ACCEPT, {
        evidence: [{ type: "commitment", value: commitment.digest }],
      });
    });
    const addMoney = swap.direction === Direction.FIAT_TO_BTC;
    // Tell the escrow where this agent's sats go: the payout on cash out,
    // the refund on add money. If it fails, `receive` gives one later.
    try {
      record = await this.serial(() => this.engine.bindWalletDestination(record, addMoney));
    } catch (error) {
      this.fail(error, AgentStep.RECEIVE, swap.id);
    }
    const accepted = this.view(record)!;
    return addMoney ? this.fund(accepted) : accepted;
  }

  private async fund(swap: AgentSwap): Promise<AgentSwap> {
    return this.view(await this.serial(() => this.engine.fund(swap.record)))!;
  }

  private async payFiat(swap: AgentSwap): Promise<AgentSwap> {
    const { hooks, ports } = this.options;
    const key = fiatKey(swap.id);
    const payment = await ports.storage.read<FiatPayment>(key);
    if (payment?.done)
      // Paid, but the claim wasn't published before a restart.
      return this.view(await this.serial(() => this.engine.recordFiatSent(swap.record, payment.reference)))!;
    if (payment) {
      // Started but never finished: a failed hook or a crash mid-payment.
      if (this.unknownPayouts.has(swap.id)) return swap;
      this.unknownPayouts.add(swap.id);
      throw new Error(
        `The fiat payout for ${swap.id} may or may not have gone through. Check with your provider, then call fiatSent.`,
      );
    }
    if (!hooks.payFiat) return swap;
    if (this.clock() >= swap.state.root.terms.deadlines.fiat_pay_by) return swap;
    // Written before paying: a crash mid-payment must never pay twice.
    await ports.storage.write<FiatPayment>(key, { started: this.clock() });
    let reference: string | undefined;
    try {
      reference = (await hooks.payFiat(swap)) || undefined;
    } catch (error) {
      this.unknownPayouts.add(swap.id);
      throw new Error(
        `payFiat failed for ${swap.id}; it won't be called again. Call fiatSent once the payment is known to have gone through: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await ports.storage.write<FiatPayment>(key, {
      started: this.clock(),
      reference,
      done: true,
    });
    return this.view(await this.serial(() => this.engine.recordFiatSent(swap.record, reference)))!;
  }

  private async checkFiat(swap: AgentSwap): Promise<AgentSwap> {
    const check = this.options.hooks.checkFiatReceived;
    if (!check) return swap;
    if (this.clock() >= swap.state.root.terms.deadlines.fiat_confirm_by) return swap;
    const reference = await check(swap);
    if (reference === null) return swap;
    return this.confirm(swap, reference);
  }

  private async confirm(swap: AgentSwap, reference?: string) {
    return this.view(await this.serial(() => this.engine.confirmFiatReceived(swap.record, reference || undefined)))!;
  }

  private async receive(swap: AgentSwap, refund: boolean): Promise<void> {
    const now = this.clock();
    const { chain, root } = swap.state;
    const last = chain[chain.length - 1]?.createdAt ?? root.createdAt;
    if (now - last < AGENT_RECEIVE_AFTER_SECS) return;
    if (now - (this.rebound.get(swap.id) ?? 0) < AGENT_REBIND_SECS) return;
    this.rebound.set(swap.id, now);
    await this.serial(() => this.engine.bindWalletDestination(swap.record, refund));
  }

  private report(swap: AgentSwap): void {
    if (this.seen.get(swap.id) === swap.status) return;
    this.seen.set(swap.id, swap.status);
    try {
      this.options.hooks.onSwap?.(swap);
    } catch {
      /* A hook's own failure doesn't stop the agent. */
    }
  }

  private fail(error: unknown, step: AgentStep, swapId?: string): void {
    try {
      this.options.hooks.onError?.(error, { step, swapId });
    } catch {
      /* A hook's own failure doesn't stop the agent. */
    }
  }

  /** One signing step at a time, so the agent never signs two sibling steps. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

const fiatKey = (swapId: string) => `agent.fiat.${swapId}`;

function stepFor(status: SwapStatus, fiatSenderIsMe: boolean): AgentStep {
  switch (status) {
    case SwapStatus.PROPOSED:
      return AgentStep.ACCEPT;
    case SwapStatus.ACCEPTED:
      return AgentStep.FUND;
    case SwapStatus.SECURED:
    case SwapStatus.FIAT_SENT:
      return fiatSenderIsMe ? AgentStep.PAY_FIAT : AgentStep.CONFIRM_FIAT;
    case SwapStatus.FIAT_CONFIRMED:
      return AgentStep.CONFIRM_FIAT;
    default:
      return AgentStep.RECEIVE;
  }
}
