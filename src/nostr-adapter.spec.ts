import { afterAll, describe, expect, it } from "bun:test";
import {
  NostrRelayAdapter,
  QUERY_GRACE_MS,
  QUERY_MAX_WAIT_MS,
  signEvent,
  type Event,
} from "./index";

const secret = new Uint8Array(32).fill(7);
const note = (content: string): Event =>
  signEvent({ kind: 1, created_at: 1_800_000_000, tags: [], content }, secret);

/** A relay that sends `events` after `eventsAfter` ms and EOSE after `eoseAfter` ms. */
function relay(events: Event[], eventsAfter: number, eoseAfter: number) {
  const server = Bun.serve({
    port: 0,
    fetch: (req, srv) =>
      srv.upgrade(req) ? undefined : new Response("", { status: 400 }),
    websocket: {
      message(ws, data) {
        const [type, id] = JSON.parse(String(data)) as [string, string];
        if (type !== "REQ") return;
        setTimeout(() => {
          for (const event of events)
            ws.send(JSON.stringify(["EVENT", id, event]));
        }, eventsAfter);
        setTimeout(() => ws.send(JSON.stringify(["EOSE", id])), eoseAfter);
      },
    },
  });
  servers.push(server);
  return `ws://localhost:${server.port}`;
}
const servers: ReturnType<typeof Bun.serve>[] = [];
const adapters: NostrRelayAdapter[] = [];
const adapter = (urls: string[]) => {
  const made = new NostrRelayAdapter(urls);
  adapters.push(made);
  return made;
};
afterAll(async () => {
  await Promise.all(adapters.map((a) => a.close()));
  servers.forEach((s) => s.stop(true));
});

describe("NostrRelayAdapter.query", () => {
  it("answers once the first relay is done, without waiting for a slow one", async () => {
    const fast = note("fast"),
      shared = note("shared"),
      late = note("late");
    const relays = adapter([
      relay([fast, shared], 0, 20),
      // Sends inside the grace but finishes long after it.
      relay([shared, late], 100, QUERY_MAX_WAIT_MS - 500),
    ]);
    const started = Date.now();
    const events = await relays.query({ kinds: [1] });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(events.map((e) => e.content).sort()).toEqual([
      "fast",
      "late",
      "shared",
    ]);
  });

  it("leaves out what a slow relay sends after the grace", async () => {
    const relays = adapter([
      relay([note("first")], 0, 20),
      relay([note("too late")], QUERY_GRACE_MS + 700, QUERY_GRACE_MS + 800),
    ]);
    const events = await relays.query({ kinds: [1] });
    expect(events.map((e) => e.content)).toEqual(["first"]);
  });

  it("keeps waiting for a live relay when another can't be reached", async () => {
    const relays = adapter([
      "ws://localhost:1",
      relay([note("slow but there")], 800, 900),
    ]);
    const events = await relays.query({ kinds: [1] });
    expect(events.map((e) => e.content)).toEqual(["slow but there"]);
  });
});
