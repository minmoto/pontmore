# AGENTS.md

## Purpose

This repository publishes `@minmoto/pontmore`, the TypeScript SDK for Pontmore
clients and always-on agents. It was extracted from `minmoto/mini`, whose API,
mobile app, swap site and relay consume the published package. The canonical
protocol is [pontmore/protocol](https://github.com/pontmore/protocol); this
package is one implementation of it.

## Repository map

- `src/index.ts` is the portable entry: no Node.js built-ins, so React Native
  and browsers can load it.
- `src/node.ts` is `@minmoto/pontmore/node`: key signer, file storage, NIP-98
  escrow client and escrow discovery.
- `src/agent.ts` is `PontmoreAgent`, the always-on desk.
- `src/runtime.ts` is `RelaySwapEngine` and the port interfaces.
- `src/swap.ts` validates and reconstructs PIP-02 chains.
- `DEVIATIONS.md` records where Minmo departs from the published profiles.
- `examples/server-agent.mjs` is a complete agent script.
- `dist/` is generated and must not be committed.

## Development commands

Use Node.js 22 or newer, npm, and Bun for tests.

```sh
npm install
npm run check
npm pack --dry-run
```

`npm run check` runs Prettier, both typechecks, the Bun tests, the dual ESM and
CommonJS build, the example syntax check and `verify:pack`, which installs the
tarball into empty ESM and CommonJS projects.

## Rules

- Relative imports end in `.js`; the ESM build runs as is under Node.js.
- Keep `src/index.ts` free of Node.js imports. Node-only code goes in
  `src/node.ts`.
- Validation changes affect every Minmo client and the escrow at once. Add a
  test for each rule, and record any departure from the published profiles in
  `DEVIATIONS.md`.
- Never log or persist secret keys. Signing callbacks get a copy that is zeroed.
- A step that moves money must never repeat on retry: record the attempt first,
  and treat an unknown outcome as unknown.

## Compatibility and releases

Use Conventional Commit subjects. Release Please determines versions and
generates `CHANGELOG.md`; see `RELEASING.md`. Changes to exported names, event
shapes or validation are breaking for deployed clients and must be called out,
even during `0.x`.
