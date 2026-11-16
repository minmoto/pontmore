/** Experimental PIP-02 v2 and pontmore/swap@1. Pin versions for active swaps. */
export enum EventKind {
  AGENT_DEFINITION = 30360,
  ESCROW_DESCRIPTOR = 30361,
  ROOT = 7300,
  ACTION = 7301,
  OFFER = 38383,
  HTTP_AUTH = 27235,
}

export const KIND = { root: EventKind.ROOT, action: EventKind.ACTION };
export const PIP02_VERSION = 2;
export const SWAP_PROFILE = "pontmore/swap@1";
export const SERVICE_VERSION = "minmo/custodial-swap@1";
export const RESOLUTION_POLICY = "minmo/manual-review@1";
export enum SwapAction {
  ACCEPT = "core/accept",
  DECLINE = "core/decline",
  CANCEL = "core/cancel",
  EXPIRE = "core/expire",
  SECURE = "core/secure",
  FIAT_SENT = "swap/fiat_sent",
  FIAT_CONFIRMED = "swap/fiat_confirmed",
  AUTHORIZE_SETTLEMENT = "core/authorize_settlement",
  SETTLE = "core/settle",
  AUTHORIZE_REFUND = "core/authorize_refund",
  REFUND = "core/refund",
  OPEN_DISPUTE = "core/open_dispute",
  RESOLVE_DISPUTE = "core/resolve_dispute",
}
export enum DisputeClass {
  FIAT_NOT_RECEIVED = "fiat_not_received",
  INCORRECT_FIAT_AMOUNT = "incorrect_fiat_amount",
  PAYMENT_REFERENCE_INVALID = "payment_reference_invalid",
  ESCROW_NOT_SECURED = "escrow_not_secured",
  BITCOIN_NOT_RELEASED = "bitcoin_not_released",
  CONFLICTING_CONFIRMATION = "conflicting_confirmation",
  TIMEOUT = "timeout",
}
export const DISPUTE_CLASSES = Object.values(DisputeClass);
export enum ResolutionEffect {
  RESUME = "resume",
  AUTHORIZE_SETTLEMENT = "authorize_settlement",
  AUTHORIZE_REFUND = "authorize_refund",
  CANCEL = "cancel",
}
