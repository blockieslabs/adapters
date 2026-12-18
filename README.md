# Blockies Adapters (A2)

Non-deterministic and external work sits here behind narrow contracts so A1 stays deterministic.

## Contents

- `src/step-abi.ts` — **BPR B-13/B-14 step ABI** modelled with **Effect Schema**:
  `StepSnapshot`, `StepResult`, `ReadValue`, `DispatchGrant`, `InboxItem`, wait/outcome/effect
  shapes, plus cross-field validation (`wait`/`outcome` mutual exclusion, non-empty effect
  `idempotencyKey`, strict excess-property rejection).
- `src/quickjs-step-engine.ts` — **QuickJS script adapter**:
  - fresh QuickJS context per step (no hidden state between steps);
  - module contract `exports.step(snapshot)` / `module.exports.step` / `globalThis.step`;
  - ambient lockdown: no `Date`, `Math.random`, `performance`, timers, `fetch`, `XMLHttpRequest`;
  - deterministic **fuel** via QuickJS interrupt-handler quanta, memory and stack limits;
  - outcome classification:
    - `ok` — schema-valid `StepResult`;
    - `yielded` — fuel exhausted (no result applied, BPS P-23/P-24);
    - `failed` — throw/trap/memory/module failure (run-local failure);
    - `invalid` — shape or cross-field violation (contract violation).
- `src/wasm-step-engine.ts` — **WASM script adapter**:
  - bounded `WebAssembly.Memory` (host import `env.memory`) and deterministic fuel import
    `env.fuel(units)`;
  - step ABI: snapshot JSON at offset 1024, `step(ptr, len) -> i32`, result JSON at offset 0 as
    a 4-byte little-endian length prefix + UTF-8 bytes;
  - allowed imports only `env.memory` and `env.fuel`; no time/random/network/filesystem;
  - same `ok` / `yielded` / `failed` / `invalid` outcome classification as the QuickJS adapter.
- `src/effect-executor.ts` — **post-commit effect executor** with Effect:
  - executes committed outbox requests sequentially in deterministic order;
  - forwards each request's `idempotencyKey` to the external handler;
  - returns `ok`/`error` completion envelopes for the host to deliver in a later transaction;
  - never writes World state; missing handlers fail safely as error completions.

## WASM step build tooling

`scripts/build-wasm-step.mjs` (bin: `blockies-wasm-step`) has two paths:

- **WAT** — injects deterministic `env.fuel(1)` calls at function entry and loop heads
  (idempotently), validates the `env.memory` / `env.fuel` ABI, compiles with `wabt`, and prints
  sha256/import/export metadata.
- **Compiled `.wasm`** — delegates to the Rust binary instrumenter in `rust/wasm-step-tool`
  (`wasmparser` + `wasm-encoder`). It validates allowed imports and the exported `step` function,
  appends an `env.fuel(i32)` import plus function type when missing, remaps all defined function
  indices (exports, calls, tables/elements, `ref.func`, names), injects `call env.fuel(1)` at every
  function entry and loop head, validates the rewritten module, and emits the same metadata.

```sh
pnpm wasm-step build path/to/step.wat -o step.wasm
pnpm wasm-step build compiled-rust.wasm -o compiled-rust.instrumented.wasm
pnpm wasm-step inspect step.wasm
```

`instrumentWat`, `buildWasmStep`, and `inspectWasmStep` are exported from the WAT tool, and
`instrumentWasmBinary` / `inspectWasmBinary` from `scripts/wasm-step-binary.mjs`. The Rust CLI
is available directly as `cargo run --manifest-path rust/wasm-step-tool/Cargo.toml -- build ...` /
`inspect ...`.

## Commands

```sh
pnpm install
pnpm check        # tsc --noEmit && cargo test (Rust tool) && vitest run
```

## Boundary notes

- A1 owns authority, commit, generations, outbox atomicity and duplicate-completion suppression.
  A2 only performs bounded adapter work after commit (BFX/BPR).
- `fuel` units are deterministic QuickJS interrupt callbacks for this reference adapter; the
  production host may map them to BPS limits without exposing wall-clock guards as semantics.
- Host wiring (A3) registers these adapters behind `blockies-wasm` / the TS host loop.
- WASM modules are expected to call `env.fuel(units)` in loops; the Rust binary pass inserts
  these calls into arbitrary compiled Rust/C modules at build time.
