# @minmo/pontmore

Portable experimental Pontmore coordination, discovery and custody-client logic.
The package has no Minmo account, database, React, Redux, Expo or hosted-wallet
requirement. An Android app can supply the same signer, relay, storage, private
transport, custody and wallet ports as any other client.

- Signed PIP-00 capability definitions, PIP-01 descriptors and expiring offers.
- Participant-signed roots and linked actions; deterministic validation freezes
  conflicting authorized siblings rather than choosing an arrival order.
- Private instructions and receipts use commitments and encrypted peer transport.
- Durable client outboxes retry the same signed events after restart.
- Unknown wallet payment outcomes are queried, never automatically resent.
- Identity-rotation statement hashing/signing and operator reputation verification
  are independent helpers; account mutation stays outside this package.

`RelaySwapEngine` takes explicit ports defined in `runtime.ts`. The optional
`NostrRelayAdapter` and NIP-59 transport load `nostr-tools` lazily and open no
connections merely by importing the package. Private-key callbacks must zero
temporary key material after signing. Persistent storage must protect private
records; the portable engine does not choose a platform storage implementation.

`RelaySwapEngine.closeUnfunded` uses an optional escrow port for Minmo's private
unfunded-conflict closure receipt. The host must confirm expired, conclusively
failed funding before signing it. The runtime verifies the bound escrow's
signature, keeps the conflicting actions, and shares the receipt through the
private record transport. Reconstruction remains forked; UI history may show
the operator closure. Closed records cannot fund or execute again.

The `pontmore/swap@1` implementation is experimental. Passing local tests is not
an interoperability claim; independent implementations and conformance vectors
remain necessary before making one. Where Minmo deliberately departs from the
published profiles, such as letting the fiat receiver confirm before the sender
claims payment, the deviation is recorded in [DEVIATIONS.md](./DEVIATIONS.md).

```bash
npm run build --workspace=@minmo/pontmore
npm run typecheck --workspace=@minmo/pontmore
npm run test --workspace=@minmo/pontmore
```
