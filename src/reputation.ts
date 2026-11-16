import { assertEvent, parseDescriptor } from "./discovery";
import type { Event } from "./nostr";

export enum LegacyVolumeBand {
  UNDER_10K = "under-10k",
  FROM_10K = "10k-100k",
  FROM_100K = "100k-1m",
  FROM_1M = "1m-and-over",
}

export interface LegacyReputation {
  version: number;
  source: string;
  cutover: string;
  computedOn: string;
  completed: number;
  resolvedDisputes: number;
  refunded: number;
  agentCancelled: number;
  completedVolumeBand: LegacyVolumeBand;
  medianCompletionMinutes: number | null;
  firstCompletedMonth: string | null;
  lastCompletedMonth: string | null;
}
/** The caller supplies its selected, trusted service descriptor, never one suggested by a label. */
export function verifiedLegacyReputation(
  events: Event[],
  agent: string,
  trustedDescriptor: Event,
  now: number,
): LegacyReputation | null {
  try {
    parseDescriptor(trustedDescriptor, now);
  } catch {
    return null;
  }
  const valid = events
    .flatMap((event) => {
      try {
        assertEvent(event);
        if (
          event.kind !== 1985 ||
          event.pubkey !== trustedDescriptor.pubkey ||
          event.created_at > now + 30 ||
          !event.tags.some((t) => t[0] === "p" && t[1] === agent) ||
          !event.tags.some(
            (t) => t[0] === "L" && t[1] === "pontmore/reputation",
          ) ||
          !event.tags.some(
            (t) =>
              t[0] === "l" &&
              t[1] === "legacy-minmo" &&
              t[2] === "pontmore/reputation",
          )
        )
          return [];
        const value = JSON.parse(event.content) as LegacyReputation;
        if (
          value.version !== 1 ||
          value.source !== "minmo-legacy" ||
          ![
            value.completed,
            value.resolvedDisputes,
            value.refunded,
            value.agentCancelled,
          ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
          ![value.firstCompletedMonth, value.lastCompletedMonth].every(
            (m) => m === null || /^\d{4}-(0[1-9]|1[0-2])$/.test(m),
          )
        )
          return [];
        if (
          !/^\d{4}-\d{2}-\d{2}T/.test(value.cutover) ||
          !Number.isFinite(Date.parse(value.cutover)) ||
          Date.parse(value.cutover) > now * 1000 ||
          !/^\d{4}-\d{2}-\d{2}$/.test(value.computedOn) ||
          !Object.values(LegacyVolumeBand).includes(
            value.completedVolumeBand,
          ) ||
          (value.medianCompletionMinutes !== null &&
            (!Number.isSafeInteger(value.medianCompletionMinutes) ||
              value.medianCompletionMinutes < 0))
        )
          return [];
        return [{ event, value }];
      } catch {
        return [];
      }
    })
    .sort(
      (a, b) =>
        b.event.created_at - a.event.created_at ||
        a.event.id.localeCompare(b.event.id),
    );
  return valid[0]?.value ?? null;
}
export function legacyReputationLabel(value: LegacyReputation): string {
  return `Verified by Minmo: ${value.completed} swaps${value.firstCompletedMonth ? ` since ${value.firstCompletedMonth}` : ""}`;
}
