# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## Working on examples

**The library is the deliverable.** Use the priorities in [AGENTS.md](AGENTS.md)
when planning, implementing, and reviewing the demo. Keep each example small
enough for a reader to trace the public API calls. Use it to find friction in
the library. Production deployment is outside the demo's scope. Preserve
the safety of the user's tmux session.

For example, if showing a successful attach requires every consumer to coordinate
several events in a precise order, investigate the library's startup contract
before adding a coordinator to the demo. A test should prove the outcome a
reader sees. Receiving bytes after reconnect proves delivery resumed. Claiming
that a recording resumed also requires evidence that the recorder saved those bytes.

## Commands

Build / typecheck:

```
pnpm run build       # fast iteration loop
pnpm run dev         # watch mode
pnpm run clean
pnpm run typecheck   # full check: build + tests + e2e typecheck (see package.json)
```

Project references require `tsc --build` (or `--build --watch`) — emit is non-optional, so don't reach for `--noEmit` when adapting these.

Tests — **agents MUST run the full suite with tmux integration**. `pnpm test` (unit-only) exists for CI hosts without tmux; agents never run in CI, and every agent environment has tmux available, so the canonical command is `test:all`:

```
pnpm run test:all              # unit + integration — USE THIS as an agent
pnpm run test:integration      # sets TMUX_INTEGRATION=1 so the gate opens
pnpm test                      # unit only — CI-skip path, do NOT use to verify work
pnpm run test:watch
TMUX_INTEGRATION=1 pnpm exec vitest run <path>    # single file
TMUX_INTEGRATION=1 pnpm exec vitest run -t "<name>"  # single test by name
```

Integration tests are gated behind `TMUX_INTEGRATION=1`; individual tests may also probe `tmux -V` and skip if the running tmux lacks a feature they exercise (e.g. `requestReport` needs tmux ≥ 3.5 for `refresh-client -r`). If tmux is missing from an agent's environment, that's a setup bug — stop and report, do not fall back to unit-only.

Lint / format / deps:

```
pnpm run lint
pnpm run lint:fix
pnpm run format
pnpm run format:check
pnpm run check:deps     # fails if root "dependencies" is non-empty
```

Demo (web-multiplexer workspace):

```
pnpm run demo           # starts bridge + Vite; needs at least one local tmux session
```

## Architecture

Layered architecture, built as TS project references and shipped as subpath exports — `tsconfig.json` lists the references; the `exports` map in `package.json` is the source of truth for what ships. The conceptual layering:

- `src/protocol/` — **pure**, zero Node.js deps. Parses tmux control-mode lines into a discriminated-union `TmuxMessage`, encodes outbound commands, decodes octal escapes. Usable in browser/Deno/Bun. Declared `"sideEffects": false`.
- `src/transport/` — Node-only. `spawnTmux()` forks `tmux -C` via `child_process`; `TmuxTransport` is the interface every consumer writes against (so tests can substitute a fake transport).
- `src/client.ts` — `TmuxClient` orchestrates transport + parser + `TypedEmitter`. Owns the **sole** command-correlation state: `execute()` numbers each command line and follows it with a sentinel line, and every block up to that sentinel's parse error answers that line's caller, however many commands tmux ran for it (`SPEC.md` §5.6).

Use the public entry points in the `package.json` exports map, including the
root entry point in `src/index.ts`. The demo page uses the package's browser
connectors (`./websocket/client`, `./electron/renderer`). Only its Node hosts
(the bridge and Electron main) spawn tmux.

### Non-obvious invariants

- **Zero runtime dependencies.** Enforced by `scripts/check-no-deps.mjs` on `prepublishOnly`. Demo-only deps belong in `examples/web-multiplexer/package.json`, never the root.
- **tmux 3.2 is the load-bearing floor** (format subscriptions, pane flow control, `%client-detached`). `requestReport` additionally needs 3.4+/3.5+ — see `README.md` compatibility table.
- **Published package ships `dist/` only** (see `"files"` in `package.json`); never hand-edit `dist/`.
- Notifications never appear inside a `%begin`/`%end` response block — the parser relies on this (see `SPEC_MANIFEST.md` §4).

### Specs

- `SPEC.md` — library spec, derived from tmux 3.7.
- `SPEC_MANIFEST.md` — exhaustive catalogue of tmux control-mode surface with source citations into the tmux C source. Use it as the authoritative reference for protocol shape, notification filtering rules, and backpressure semantics.
- `IMPL.md` — implementation rationale and roadmap.
- `tests/integration/client.test.ts` is the spec-conformance gate: per `README.md`, it asserts at least one observation per major event in `SPEC.md` §23.

### Architectural law markers

Source files tag decisions with `// [LAW:<token>] reason` (e.g. `one-source-of-truth`, `single-enforcer`, `dataflow-not-control-flow`). These are load-bearing — preserve and respect them when editing, and add new ones when a change is influenced by or violates a law.
