// An always-on Pontmore agent whose offers Minmo app users see under Add money
// and Cash out. Run it with Node.js 22 or newer:
//
//   AGENT_SECRET_KEY=<64 hex> node examples/server-agent.mjs
//
// Replace the three marked parts with your own wallet, rate source and fiat
// provider before going live: the stand-ins below move no money.
import { NostrRelayAdapter, PaymentOutcome, PontmoreAgent } from "@minmoto/pontmore";
import { discoverEscrows, generateSecretKey, nodePorts } from "@minmoto/pontmore/node";

const MINMO_API = "https://api.minmo.to/api/v1";
const relays = (process.env.RELAYS ?? "wss://nos.lol,wss://relay.primal.net,wss://relay.damus.io").split(",");
const secretKey = process.env.AGENT_SECRET_KEY;
if (!secretKey) {
  console.error(`Set AGENT_SECRET_KEY. Here is a new one; keep it safe: ${generateSecretKey()}`);
  process.exit(1);
}

// 1. Your Lightning wallet. Each method is described in the README.
const wallet = {
  async createInvoice(sats) {
    throw new Error(`Create a ${sats} sat invoice with your node`);
  },
  async parseInvoiceSats(invoice) {
    throw new Error(`Decode ${invoice} with your node and return its exact sats`);
  },
  async payInvoice(_invoice) {
    // Return FAILED only when the payment certainly did not happen.
    return PaymentOutcome.UNKNOWN;
  },
  async lookupInvoice(_invoice) {
    return PaymentOutcome.UNKNOWN;
  },
};

// Minmo's apps list an agent only if its escrow is one their API serves.
const [escrow] = await discoverEscrows(new NostrRelayAdapter(relays), { baseUrl: MINMO_API });
if (!escrow) throw new Error("Minmo's escrow isn't on these relays");

const agent = new PontmoreAgent({
  ports: nodePorts({ secretKey, relays, dataDir: "./agent-data", escrowUrl: escrow.baseUrl, wallet }),
  desk: {
    name: "Example desk",
    currency: "KES",
    channels: ["mpesa_phone_ke_kes@1"],
    marginBps: 150,
    minSats: "2000",
    maxSats: "500000",
    escrowAddress: escrow.address,
    resolver: escrow.resolver,
    // How customers pay you when they add money.
    paymentDetails: { phoneNumber: "+254700000000" },
  },
  hooks: {
    // 2. Your rate source: the market BTC price in that currency.
    btcRate: async (_currency) => {
      throw new Error("Return the BTC price, like '8450000' for KES");
    },
    balanceSats: async () => "0",
    // 3. Your fiat provider.
    payFiat: async (swap) => {
      // Cash out: send swap.fiatAmount to swap.customerDetails, return the receipt.
      throw new Error(`Send ${swap.currency} ${swap.fiatAmount} to ${JSON.stringify(swap.customerDetails)}`);
    },
    checkFiatReceived: async (_swap) => {
      // Add money: return the receipt once the customer's payment arrived, else null.
      return null;
    },
    onSwap: (swap) => console.log(`${swap.id.slice(0, 8)} ${swap.direction} ${swap.status}`),
    onError: (error, { step, swapId }) => console.error(step, swapId ?? "", error),
  },
});

await agent.start();
console.log(`Agent ${agent.pubkey} is live`);
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, async () => {
    await agent.stop();
    process.exit(0);
  });
