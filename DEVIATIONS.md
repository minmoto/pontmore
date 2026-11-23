# Deviations from the canonical Pontmore profiles

Minmo does not have to implement the published profiles exactly. Where it
deliberately behaves differently, it is recorded here so the profile can be
improved later. The canonical source is
[pontmore/protocol](https://github.com/pontmore/protocol); this file is not.

Each entry names the profile, the canonical rule, what Minmo does instead,
why, and what a profile change would need to settle.

## `pontmore/swap@1`: the fiat receiver may confirm before `fiat_sent`

**Canonical rule** (`profiles/swap-v1.md`, "Swap actions"):
`swap/fiat_confirmed` is valid only after a valid `swap/fiat_sent`, and its
`payment_reference` must identify the same payment.

**Minmo** (`src/swap.ts`, `swap/fiat_confirmed`):

- The fiat receiver may record `swap/fiat_confirmed` from `secured`, before
  `fiat_confirm_by`, without a prior `swap/fiat_sent`.
- From `secured`, the receiver's own `payment_reference` (opaque identifier or
  `sha256-bytes@1` commitment, the same format rules as `fiat_sent`) becomes
  the swap's payment reference. `RelaySwapEngine.confirmFiatReceived` commits
  the provider's transaction code when it has one, or a fixed placeholder.
- After `swap/fiat_sent`, nothing changes: the receiver must confirm the
  sender's reference.
- A `swap/fiat_sent` after an early confirmation is invalid (the swap is no
  longer `secured`). `RelaySwapEngine.recordFiatSent` checks the current chain
  and publishes nothing in that case.
- `core/authorize_refund` still requires `secured`, so a confirmed swap cannot
  be refunded.

**Why:** the person who receives the money is the only one who can know it
arrived, and with automated payment channels the provider reports it before
the payer does. Waiting for the payer's claim added minutes to a swap (about
4 of 6.5 minutes in a staging test on 2026-11-23) and left the receiver unable
to release bitcoin for money already in hand.

**Interoperability:** validators that follow the canonical profile reject the
early `swap/fiat_confirmed` and everything after it, so they see the swap stuck
at `secured` while Minmo's escrow settles it. Every Minmo client, the API
escrow and the swap site use this package, so they agree.

**Open questions for a profile change:**

1. **Concurrent actions.** If the sender's `fiat_sent` and the receiver's
   `fiat_confirmed` both reference the `secured` tip, PIP-02 treats it as a
   fork and the swap freezes until resolved. Minmo narrows the window (the
   sender's client skips `fiat_sent` once it sees a confirmation) but cannot
   remove it. A profile could let the escrow reconcile this particular fork,
   since both branches agree the fiat was paid.
2. **Reference semantics.** The canonical profile ties the reference to the
   sender's claim. With an early confirmation it is the receiver's evidence
   of receipt. A profile should say which party's reference disputes use.
3. **Versioning.** Changing `swap@1` in place breaks validators already
   deployed; a `swap@2` (or a negotiated capability) avoids that.
4. **Disputes.** `fiat_not_received` and `incorrect_fiat_amount` assume the
   sender claimed first; their meaning after a receiver-first confirmation
   needs wording.
