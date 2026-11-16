import type { EventTemplate } from "./nostr";
import {
  EventKind,
  PIP02_VERSION,
  SWAP_PROFILE,
  type SwapAction,
} from "./constants";
import type { CommitmentObject, SwapTerms } from "./swap";

export interface RootInput {
  agent: string;
  customer: string;
  escrow: string;
  resolver: string;
  descriptorId: string;
  descriptorAddress: string;
  terms: SwapTerms;
  expiresAt: number;
  createdAt: number;
  commitments: Record<string, CommitmentObject>;
  quoteEventId?: string;
}
export function rootTemplate(input: RootInput): EventTemplate {
  return {
    kind: EventKind.ROOT,
    created_at: input.createdAt,
    tags: [
      ["p", input.agent, "", "swap/agent"],
      ["p", input.customer, "", "swap/customer"],
      ["p", input.escrow, "", "core/escrow"],
      ["p", input.resolver, "", "core/resolver"],
      ["e", input.descriptorId, "", "escrow-version"],
      ["a", input.descriptorAddress, "", "escrow"],
      ...(input.quoteEventId
        ? [["e", input.quoteEventId, "", "quote-version"]]
        : []),
    ],
    content: JSON.stringify({
      version: PIP02_VERSION,
      profile: SWAP_PROFILE,
      terms: input.terms,
      expires_at: input.expiresAt,
      commitments: input.commitments,
    }),
  };
}
export function actionTemplate(
  rootId: string,
  prevId: string,
  action: SwapAction,
  createdAt: number,
  data?: Record<string, unknown>,
): EventTemplate {
  return {
    kind: EventKind.ACTION,
    created_at: createdAt,
    tags: [
      ["e", rootId, "", "root"],
      ["e", prevId, "", "prev"],
    ],
    content: JSON.stringify({
      version: PIP02_VERSION,
      action,
      ...(data ? { data } : {}),
    }),
  };
}
