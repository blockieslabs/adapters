/**
 * Post-commit effect executor (A2).
 *
 * Effects run only after the core has committed an outbox entry (BFX/BPR). The executor passes
 * the idempotency key to every external operation, never writes World state, and always returns a
 * completion value (success becomes an error completion on failure). Completion delivery and
 * duplicate-request suppression belong to the A3 host / A1 engine.
 */

import { Effect } from "effect";
import type { StepSnapshot } from "./step-abi.js";

export type BtsJson = StepSnapshot["state"];

export interface EffectRequestRecord {
  readonly id: string;
  readonly run: string;
  readonly host: string;
  readonly name: string;
  readonly request: BtsJson;
  readonly idempotencyKey: string;
  readonly completionPort: string;
  readonly status?: string;
}

export interface EffectCompletion {
  readonly status: "ok" | "error";
  readonly value?: BtsJson;
  readonly error?: string;
}

export interface EffectExecutionRecord {
  readonly requestId: string;
  readonly name: string;
  readonly idempotencyKey: string;
  readonly completion: EffectCompletion;
}

export type EffectHandler = (
  request: EffectRequestRecord,
) => Effect.Effect<EffectCompletion, never, never>;

export class EffectExecutor {
  private readonly handlers: Readonly<Record<string, EffectHandler>>;

  constructor(handlers: Readonly<Record<string, EffectHandler>>) {
    this.handlers = handlers;
  }

  /** Execute one committed outbox request. Missing handlers fail safely without throwing. */
  execute(request: EffectRequestRecord): Effect.Effect<EffectCompletion, never, never> {
    const handler = this.handlers[request.name];
    if (!handler) {
      return Effect.succeed({
        status: "error",
        error: `no effect handler registered for ${request.name}`,
      });
    }
    return Effect.gen(function* () {
      const completion = yield* handler(request);
      if (completion.status === "ok") {
        return { status: "ok" as const, ...(completion.value !== undefined ? { value: completion.value } : {}) };
      }
      return {
        status: "error" as const,
        ...(completion.error !== undefined ? { error: completion.error } : {}),
      };
    });
  }

  /**
   * Run committed outbox entries sequentially (deterministic order) and return completion
   * envelopes for the host to deliver in a later transaction.
   */
  runOutbox(
    outbox: ReadonlyArray<EffectRequestRecord>,
  ): Effect.Effect<ReadonlyArray<EffectExecutionRecord>, never, never> {
    const self = this;
    return Effect.forEach(
      outbox,
      (request): Effect.Effect<EffectExecutionRecord, never, never> =>
        Effect.gen(function* () {
          const completion = yield* self.execute(request);
          return {
            requestId: request.id,
            name: request.name,
            idempotencyKey: request.idempotencyKey,
            completion,
          };
        }),
      { concurrency: 1 },
    );
  }
}
