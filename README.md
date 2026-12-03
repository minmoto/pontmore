# @minmoto/pontmore

TypeScript SDK for building [Pontmore](https://github.com/pontmore/protocol) clients: agents that sell and buy
bitcoin for local money, and the customers who swap with them. Agents publish signed offers on Nostr, swaps run as a
chain of signed steps (PIP-02), and a custodial escrow holds the bitcoin until both sides have done their part.

The package powers the [Minmo](https://minmo.to) app, its escrow and its relay. Use it to run your own agent on a
server: its offers show up when a Minmo user taps **Add money** or **Cash out**, and the whole swap runs without you
touching the app.

- Signed offers, escrow descriptors and swap steps, checked the same way Minmo's apps and escrow check them.
- `RelaySwapEngine`, a portable swap runtime with no HTTP server, database, UI or wallet SDK of its own.
- `PontmoreAgent`, an always-on desk: it keeps offers live, takes requests, locks its sats with the escrow and hands
  the fiat side to your code.
- Node.js adapters for keys, file storage, escrow calls (NIP-98) and escrow discovery, under
  `@minmoto/pontmore/node`.

> `pontmore/swap@1` support is experimental. Where Minmo departs from the published profiles, it says so in
> [DEVIATIONS.md](./DEVIATIONS.md).

## Install

```sh
npm install @minmoto/pontmore nostr-tools
```

Node.js 22 or newer. `nostr-tools` is a peer dependency: the relay adapter and private messages use it. Importing the
package opens no connections.

## Run an agent on a server

```ts
import { NostrRelayAdapter, PontmoreAgent } from "@minmoto/pontmore";
import { discoverEscrows, nodePorts } from "@minmoto/pontmore/node";

const relays = ["wss://nos.lol", "wss://relay.primal.net", "wss://relay.damus.io"];

// Minmo's apps list an agent only if its escrow is one their API serves.
const [escrow] = await discoverEscrows(new NostrRelayAdapter(relays), {
  baseUrl: "https://api.minmo.to/api/v1",
});

const agent = new PontmoreAgent({
  ports: nodePorts({
    secretKey: process.env.AGENT_SECRET_KEY!, // 64 hex characters
    relays,
    dataDir: "./agent-data",
    escrowUrl: escrow.baseUrl,
    wallet, // your WalletPort, below
  }),
  desk: {
    name: "Nairobi desk",
    currency: "KES",
    channels: ["mpesa_phone_ke_kes@1"],
    marginBps: 150, // 1.5%
    minSats: "2000",
    maxSats: "500000",
    escrowAddress: escrow.address,
    resolver: escrow.resolver,
    paymentDetails: { phoneNumber: "+254700000000" }, // how customers pay you
  },
  hooks: {
    btcRate: async (currency) => myRates.btc(currency), // "8450000"
    balanceSats: async () => myNode.spendableSats(),
    payFiat: async (swap) => myProvider.send(swap.customerDetails, swap.fiatAmount),
    checkFiatReceived: async (swap) => myProvider.receiptFor(swap.id), // or null
    onError: (error, { step, swapId }) => log.error({ step, swapId, error }),
  },
});

await agent.start(); // and agent.stop() on shutdown, which withdraws the offers
```

[examples/server-agent.mjs](./examples/server-agent.mjs) is the same agent as a complete script.

### What the agent does

| Swap status             | Add money (customer buys bitcoin)                                    | Cash out (customer sells bitcoin)                                 |
| ----------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `proposed`              | Accepts (or declines) and sends its payment details privately        | Accepts and gives the escrow an invoice for its payout            |
| `accepted`              | Gives the escrow a refund invoice and pays the funding invoice       | Waits for the customer to fund                                    |
| `secured`               | Polls `checkFiatReceived`; once it returns, confirms and authorizes  | Calls `payFiat` once, then records the payment as sent            |
| `fiat_sent`             | Same as `secured`                                                    | Waits for the customer to confirm                                 |
| `settlement_authorized` | Done: the escrow pays the customer                                   | The escrow pays the agent; after a minute unpaid, a fresh invoice |
| `refund_authorized`     | The escrow refunds the agent; after a minute unpaid, a fresh invoice | Done: the escrow refunds the customer                             |

The escrow's own worker finishes settlement and refunds; the agent never has to ask it to.

Offers last 10 minutes and are renewed every 5. Add-money offers are capped by `balanceSats()` less the sats already
promised to accepted swaps; with no float, the agent still serves cash out. A restart picks every swap up where it
left off, from `dataDir` and the relays.

### Hooks

| Hook                      | Required | Called                                                                                      |
| ------------------------- | -------- | ------------------------------------------------------------------------------------------- |
| `btcRate(currency)`       | yes      | Each renewal, per currency: the market BTC price as a decimal string                        |
| `balanceSats()`           | yes      | Each renewal: sats the wallet can spend now                                                 |
| `shouldAccept(swap)`      | no       | For each new request the desk can serve; all are taken when left out                        |
| `payFiat(swap)`           | no       | Cash out, once per swap: send `swap.fiatAmount` to `swap.customerDetails`, return a receipt |
| `checkFiatReceived(swap)` | no       | Add money, on every read: the receipt once the customer's money arrived, else `null`        |
| `onSwap(swap)`            | no       | When a swap's status changes                                                                |
| `onError(error, context)` | no       | When a step fails; the agent keeps running                                                  |

Instead of polling, call `agent.fiatReceived(swapId, receipt)` from your provider's webhook. Instead of `payFiat`, call
`agent.fiatSent(swapId, receipt)` after paying by any other means.

`payFiat` is never called twice for a swap. The agent records the attempt before calling it, so if the hook throws or
the process dies mid-payment, the agent reports it once through `onError` and waits. Check with your provider, then
call `agent.fiatSent`.

### The wallet (`WalletPort`)

The agent's Lightning wallet is yours to connect. It needs four methods:

```ts
interface WalletPort {
  createInvoice(sats: string): Promise<string>; // a bolt11 invoice for exactly `sats`
  parseInvoiceSats(invoice: string): Promise<string>; // an invoice's amount in whole sats
  payInvoice(invoice: string): Promise<PaymentOutcome>; // SUCCESS, FAILED or UNKNOWN
  lookupInvoice(invoice: string): Promise<PaymentOutcome>; // an earlier payment's outcome
}
```

| Method             | Add money                                                    | Cash out                           |
| ------------------ | ------------------------------------------------------------ | ---------------------------------- |
| `createInvoice`    | The refund invoice, in case the swap is called off           | The payout invoice the escrow pays |
| `parseInvoiceSats` | Checks the escrow's funding invoice matches the signed terms | Not used                           |
| `payInvoice`       | Locks the agent's sats with the escrow                       | Not used                           |
| `lookupInvoice`    | After a restart or an `UNKNOWN`, whether funding went        | Not used                           |

- `parseInvoiceSats` must throw for an invoice without an amount or with a millisatoshi remainder.
- `payInvoice` returns `FAILED` only when the payment certainly did not happen. A timeout or an in-flight payment is
  `UNKNOWN`. After `UNKNOWN` the engine only looks the payment up; it never pays the same escrow twice.
- `lookupInvoice` looks at outgoing payments.

LND, Core Lightning, Phoenixd or a Nostr Wallet Connect connection each fit in a few dozen lines.

### Being listed in the Minmo app

The Minmo app lists an agent's offer when:

- it names an escrow served by the API the app uses (`discoverEscrows` with `baseUrl` finds it) and that escrow's
  resolver;
- it is live, for mainnet Lightning, in the currency and direction the customer picked;
- its channels are [`@minmoto/payment-channels`](https://github.com/minmoto/payment-channels) ids with a schema
  version, like `mpesa_phone_ke_kes@1`, and `paymentDetails` (or `channelDetails` per channel) follow that channel's
  schema;
- it reaches relays the app reads. The defaults above are the public relays Minmo reads and syncs with.

The desk's name comes from the Nostr profile the agent publishes. The escrow takes its fee from the bitcoin, as it does
for any agent; your margin is in your price.

## Swap as a customer

```ts
import { Direction, RelaySwapEngine } from "@minmoto/pontmore";

const engine = new RelaySwapEngine(ports);
const [offer] = await engine.discover({
  currency: "KES",
  direction: Direction.FIAT_TO_BTC,
  amount: "1000",
  network: "mainnet",
  layer: "lightning",
});
const swap = await engine.propose(offer.event, {
  fiatAmount: "1000",
  channel: "mpesa_phone_ke_kes@1",
  paymentDetails: { phoneNumber: "+254711111111" },
  walletDestination: true, // the escrow pays this wallet without being asked again
});
```

`engine.records()`, `engine.instructions(record)`, `engine.recordFiatSent`, `engine.confirmFiatReceived`,
`engine.fund` and `engine.watch(onChange)` then follow the swap through.

## Ports

`RelaySwapEngine` and `PontmoreAgent` reach the outside world only through the ports in `RuntimePorts`:

| Port               | What it is                                        | Provided                 |
| ------------------ | ------------------------------------------------- | ------------------------ |
| `sign`, `pubkey`   | The identity's Nostr key                          | `secretKeySigner` (Node) |
| `relays`           | Read, publish and optionally subscribe            | `NostrRelayAdapter`      |
| `privateTransport` | Encrypted messages between the two sides (NIP-59) | `giftWrapTransport`      |
| `storage`          | Private swap records, scoped to the key           | `fileStorage` (Node)     |
| `escrow`           | Quotes and execution at the escrow                | `httpEscrowPort` (Node)  |
| `wallet`           | Lightning                                         | Yours                    |

`nodePorts()` puts the provided ones together. In a browser or React Native app, supply your own storage and signer;
the main entry has no Node.js imports.

## Security

- The secret key signs offers, swap steps and escrow requests. Keep it in a secret manager, not in the repository.
- `dataDir` holds swap records with customers' payment details. Keep it on encrypted storage, readable only by the
  agent, and back it up: it is how a restarted agent finishes its swaps.
- Signing callbacks receive a copy of the key that is zeroed afterwards. Don't keep it.
- Report vulnerabilities as described in [SECURITY.md](./SECURITY.md).

## Development

```sh
npm install
npm run check   # format, typecheck, tests (Bun), build, example and tarball checks
```

Tests run on [Bun](https://bun.sh). Releases are described in [RELEASING.md](./RELEASING.md).

## License

MIT
