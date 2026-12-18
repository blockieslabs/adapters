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
- `src/effect-executor.ts` — **post-commit effect executor** with Effect:
  - executes committed outbox requests sequentially in deterministic order;
  - forwards each request's `idempotencyKey` to the external handler;
  - returns `ok`/`error` completion envelopes for the host to deliver in a later transaction;
  - never writes World state; missing handlers fail safely as error completions.

## Commands

```sh
pnpm install
pnpm check        # tsc --noEmit && vitest run
```

## Boundary notes

- A1 owns authority, commit, generations, outbox atomicity and duplicate-completion suppression.
  A2 only performs bounded adapter work after commit (BFX/BPR).
- `fuel` units are deterministic QuickJS interrupt callbacks for this reference adapter; the
  production host may map them to BPS limits without exposing wall-clock guards as semantics.
- Host wiring (A3) will register these adapters behind `blockies-wasm` / the TS host loop.
