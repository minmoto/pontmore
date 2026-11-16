import { describe, it, expect } from "bun:test";
import { signEvent } from "./nostr";
import { verifiedLegacyReputation, legacyReputationLabel } from "./reputation";
const key = new Uint8Array(32).fill(9),
  now = 1800000000,
  agent = "a".repeat(64);
const descriptor = signEvent(
  {
    kind: 30361,
    created_at: now - 1,
    tags: [
      ["d", "service"],
      ["t", "pontmore-network:lightning"],
    ],
    content: JSON.stringify({
      version: 1,
      escrow_type: "custodial_escrow",
      networks: ["lightning"],
      expires_at: now + 100,
      service: {
        schema: { type: "openapi", url: "https://operator.example/schema" },
      },
    }),
  },
  key,
);
const template = {
  kind: 1985,
  created_at: now - 10,
  tags: [
    ["L", "pontmore/reputation"],
    ["l", "legacy-minmo", "pontmore/reputation"],
    ["p", agent],
  ],
  content: JSON.stringify({
    version: 1,
    source: "minmo-legacy",
    cutover: "2026-01-01T00:00:00Z",
    computedOn: "2026-01-01",
    completed: 120,
    resolvedDisputes: 1,
    refunded: 2,
    agentCancelled: 3,
    completedVolumeBand: "10k-100k",
    medianCompletionMinutes: 3,
    firstCompletedMonth: "2025-03",
    lastCompletedMonth: "2025-12",
  }),
};
describe("operator reputation trust", () => {
  it("accepts only the selected descriptor's signer and the requested agent", () => {
    const label = signEvent(template, key),
      value = verifiedLegacyReputation([label], agent, descriptor, now);
    expect(value?.completed).toBe(120);
    expect(legacyReputationLabel(value!)).toBe(
      "Verified by Minmo: 120 swaps since 2025-03",
    );
    expect(
      verifiedLegacyReputation(
        [signEvent(template, new Uint8Array(32).fill(8))],
        agent,
        descriptor,
        now,
      ),
    ).toBeNull();
    expect(
      verifiedLegacyReputation([label], "b".repeat(64), descriptor, now),
    ).toBeNull();
    expect(
      verifiedLegacyReputation(
        [{ ...label, content: "{}" }],
        agent,
        descriptor,
        now,
      ),
    ).toBeNull();
    expect(
      verifiedLegacyReputation([label], agent, descriptor, now + 101),
    ).toBeNull();
  });
});
