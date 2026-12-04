import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Installs the packed tarball, with its nostr-tools peer, into throwaway ESM
// and CommonJS projects and builds an agent through both entry points, the
// way an outside developer would, instead of resolving repository source.

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workDir = mkdtempSync(path.join(tmpdir(), "pontmore-pack-"));
const nostrTools = JSON.parse(
  execFileSync("node", ["-p", "JSON.stringify(require('./package.json').devDependencies['nostr-tools'])"], {
    cwd: repoRoot,
    encoding: "utf8",
  }),
);

const body = `
  const secretKey = generateSecretKey();
  const ports = nodePorts({
    secretKey,
    relays: ["wss://relay.example"],
    dataDir: "./data",
    escrowUrl: "https://escrow.example/api/v1",
    wallet: {
      createInvoice: async () => "",
      parseInvoiceSats: async () => "0",
      payInvoice: async () => "unknown",
      lookupInvoice: async () => "unknown",
    },
  });
  const agent = new PontmoreAgent({
    ports,
    desk: {
      name: "Pack check",
      currency: "KES",
      channels: ["mpesa_phone_ke_kes@1"],
      marginBps: 100,
      minSats: "1000",
      maxSats: "100000",
      escrowAddress: "30361:" + "ab".repeat(32) + ":minmo-custodial-v1",
      resolver: "cd".repeat(32),
      paymentDetails: {},
    },
    hooks: { btcRate: async () => "10000000", balanceSats: async () => "0" },
  });
  const offers = deskOffers(
    { currency: "KES", channels: ["mpesa_phone_ke_kes@1"], marginBps: 0, minSats: "1000", maxSats: "100000",
      escrowAddress: "x", resolver: "y", name: "n", paymentDetails: {} },
    "10000000", "0", 1,
  );
  console.log(JSON.stringify({ agent: agent.pubkey === ports.pubkey, sides: offers.length, swap: SWAP_PROFILE }));
`;
const expected = { agent: true, sides: 1, swap: "pontmore/swap@1" };
// "npm pack --dry-run" runs this through "prepack" with npm_config_dry_run set,
// which would stop the pack and installs below from writing anything.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "npm_config_dry_run"),
);

try {
  // --ignore-scripts: "prepack" runs "npm run check", which runs this file.
  const tarballName = execFileSync("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", workDir], {
    cwd: repoRoot,
    encoding: "utf8",
    env,
  }).trim();
  const tarballPath = path.join(workDir, tarballName);

  const esm = runConsumer("esm", { type: "module" }, "run.mjs", tarballPath, [
    'import { PontmoreAgent, SWAP_PROFILE, deskOffers } from "@minmoto/pontmore";',
    'import { generateSecretKey, nodePorts } from "@minmoto/pontmore/node";',
    body,
  ]);
  const cjs = runConsumer("cjs", { type: "commonjs" }, "run.cjs", tarballPath, [
    'const { PontmoreAgent, SWAP_PROFILE, deskOffers } = require("@minmoto/pontmore");',
    'const { generateSecretKey, nodePorts } = require("@minmoto/pontmore/node");',
    body,
  ]);
  assert.deepEqual(esm, expected, "ESM consumer result did not match");
  assert.deepEqual(cjs, expected, "CommonJS consumer result did not match");
  console.log("verify:pack passed for ESM and CommonJS consumers");
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

function runConsumer(kind, manifest, scriptName, tarballPath, lines) {
  const dir = path.join(workDir, `${kind}-consumer`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: `${kind}-consumer`, version: "0.0.0", private: true, ...manifest }, null, 2),
  );
  execFileSync(
    "npm",
    ["install", "--no-audit", "--no-fund", "--no-save", "--ignore-scripts", tarballPath, `nostr-tools@${nostrTools}`],
    { cwd: dir, stdio: "pipe", env },
  );
  writeFileSync(path.join(dir, scriptName), lines.join("\n"));
  return JSON.parse(execFileSync("node", [scriptName], { cwd: dir, encoding: "utf8" }).trim());
}
