import { describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventKind, signEvent, verifyHttpAuth, type Event } from "./index.js";
import {
  discoverEscrows,
  escrowBaseUrl,
  fileStorage,
  generateSecretKey,
  httpEscrowPort,
  secretKeySigner,
} from "./node.js";

const now = Math.floor(Date.now() / 1000);

describe("node adapters", () => {
  it("signs as the key it was given", async () => {
    const secret = generateSecretKey();
    const signer = secretKeySigner(secret);
    const event = await signer.sign({ kind: 1, created_at: now, tags: [], content: "hi" });
    expect(event.pubkey).toBe(signer.pubkey);
    expect(() => secretKeySigner("nope")).toThrow("64 hex");
  });

  it("keeps records in private files that survive a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pontmore-storage-"));
    const first = fileStorage(dir, "ab".repeat(32));
    expect(await first.read("records")).toBeNull();
    await first.write("records", [{ id: 1 }]);
    expect(await fileStorage(dir, "ab".repeat(32)).read("records")).toEqual([{ id: 1 }]);
    expect(await fileStorage(dir, "cd".repeat(32)).read("records")).toBeNull();
    const folder = join(dir, "ab".repeat(32));
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    const [file] = readdirSync(folder);
    expect(file).not.toContain("records");
    expect(statSync(join(folder, file)).mode & 0o777).toBe(0o600);
  });

  it("finds an escrow's API from its descriptor", () => {
    const escrow = new Uint8Array(32).fill(7);
    const pubkey = signEvent({ kind: 0, created_at: 1, tags: [], content: "" }, escrow).pubkey;
    const descriptor = (url: string): Event =>
      signEvent(
        {
          kind: EventKind.ESCROW_DESCRIPTOR,
          created_at: now - 10,
          tags: [["d", "minmo-custodial-v1"]],
          content: JSON.stringify({
            version: 1,
            escrow_type: "custodial_escrow",
            networks: ["lightning"],
            expires_at: now + 1000,
            service: { schema: { type: "openapi", url } },
          }),
        },
        escrow,
      );
    expect(
      escrowBaseUrl(descriptor(`https://api.minmo.to/api/v1/pontmore/services/${pubkey}/v1/openapi.json`), now),
    ).toBe("https://api.minmo.to/api/v1");
    expect(() => escrowBaseUrl(descriptor("https://elsewhere.example/schema.json"), now)).toThrow("known path");
  });

  it("lists escrows whose schema names their key, newest descriptor first", async () => {
    const escrow = new Uint8Array(32).fill(8),
      other = new Uint8Array(32).fill(9);
    const key = (sk: Uint8Array) => signEvent({ kind: 0, created_at: 1, tags: [], content: "" }, sk).pubkey;
    const announce = (sk: Uint8Array, base: string, at: number) =>
      signEvent(
        {
          kind: EventKind.ESCROW_DESCRIPTOR,
          created_at: at,
          tags: [
            ["d", "minmo-custodial-v1"],
            ["t", "pontmore-network:lightning"],
          ],
          content: JSON.stringify({
            version: 1,
            escrow_type: "custodial_escrow",
            networks: ["lightning"],
            expires_at: now + 1000,
            service: {
              schema: { type: "openapi", url: `${base}/pontmore/services/${key(sk)}/v1/openapi.json` },
            },
          }),
        },
        sk,
      );
    const events = [
      announce(escrow, "https://api.minmo.to/api/v1", now - 20),
      announce(escrow, "https://api.minmo.to/api/v1", now - 10),
      announce(other, "https://imposter.example", now - 10),
    ];
    const resolver = "ef".repeat(32);
    const services = await discoverEscrows(
      { query: async () => events, publish: async () => undefined },
      {
        now,
        fetch: (async (url: string) =>
          new Response(
            JSON.stringify({
              "x-pontmore-authorities": {
                // The imposter's schema names a key it doesn't hold.
                escrow: key(escrow),
                resolver,
              },
            }),
          )) as unknown as typeof fetch,
      },
    );
    expect(services).toHaveLength(1);
    expect(services[0]).toMatchObject({
      address: `30361:${key(escrow)}:minmo-custodial-v1`,
      resolver,
      baseUrl: "https://api.minmo.to/api/v1",
    });
    expect(services[0].descriptor.id).toBe(events[1].id);
    const filtered = await discoverEscrows(
      { query: async () => events, publish: async () => undefined },
      { now, baseUrl: "https://elsewhere.example", fetch: (async () => new Response("{}")) as unknown as typeof fetch },
    );
    expect(filtered).toEqual([]);
  });

  it("signs each escrow request for its exact URL and body", async () => {
    const signer = secretKeySigner(generateSecretKey());
    const calls: { url: string; body: string; auth: string }[] = [];
    const escrow = httpEscrowPort({
      baseUrl: "https://api.example/v1/",
      sign: signer.sign,
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({
          url,
          body: init.body as string,
          auth: (init.headers as Record<string, string>).Authorization,
        });
        return new Response(JSON.stringify({ quoteBytes: "q" }), { status: 201 });
      }) as typeof fetch,
    });
    const result = await escrow.quote({ customer: signer.pubkey } as never);
    expect(result).toEqual({ quoteBytes: "q" });
    const [call] = calls;
    expect(call.url).toBe("https://api.example/v1/pontmore/execution/quote");
    const event = JSON.parse(Buffer.from(call.auth.slice(6), "base64").toString("utf8"));
    expect(verifyHttpAuth(event, call.url, "POST", Math.floor(Date.now() / 1000), call.body)).toBe(signer.pubkey);
  });

  it("passes on the escrow's reason when it refuses", async () => {
    const escrow = httpEscrowPort({
      baseUrl: "https://api.example/v1",
      sign: secretKeySigner(generateSecretKey()).sign,
      fetch: (async () =>
        new Response(JSON.stringify({ message: "Amount exceeds execution limits" }), {
          status: 400,
        })) as unknown as typeof fetch,
    });
    await expect(escrow.execute({} as never)).rejects.toThrow("Amount exceeds execution limits");
  });
});
