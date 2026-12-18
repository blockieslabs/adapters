/**
 * Blockies step ABI (BPR B-13 / B-14) modelled with Effect Schema.
 *
 * A step is a bounded synchronous function: snapshot in, StepResult out. The adapter runner
 * validates both sides before the runtime sees them; invalid results are contract violations.
 */

import { Schema } from "effect";

export const WaitReasonSchema = Schema.Literals([
  "inbox",
  "human_permission",
  "human_question",
  "human_auth",
  "external_service",
  "timer",
  "dependency",
]);

export const EntityRefSchema = Schema.Union([
  Schema.Struct({ blockie: Schema.String }),
  Schema.Struct({ composite: Schema.String }),
]);

export const ReadValueSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal("available"), value: Schema.Json }),
  Schema.Struct({
    status: Schema.Literals(["unavailable", "stalled", "error"]),
  }),
]);

export const DispatchGrantSchema = Schema.Struct({
  composite: Schema.String,
  epoch: Schema.Number,
  memberSet: Schema.Array(EntityRefSchema),
});

export const InboxItemSchema = Schema.Struct({
  delivery: Schema.String,
  event: Schema.String,
  port: Schema.String,
  payload: Schema.Json,
  causation: Schema.optional(Schema.String),
});

export const StepSnapshotSchema = Schema.Struct({
  generation: Schema.Number,
  state: Schema.Json,
  config: Schema.Json,
  reads: Schema.Record(Schema.String, ReadValueSchema),
  inbox: Schema.Array(InboxItemSchema),
  grant: Schema.optional(DispatchGrantSchema),
});

export const DispatchSchema = Schema.Struct({
  to: EntityRefSchema,
  port: Schema.String,
  payload: Schema.Json,
});

export const EffectRequestSchema = Schema.Struct({
  name: Schema.String,
  request: Schema.Json,
  idempotencyKey: Schema.String,
});

export const WaitSchema = Schema.Struct({
  reason: WaitReasonSchema,
  detail: Schema.optional(Schema.String),
});

export const OutcomeSchema = Schema.Struct({
  status: Schema.Literals(["succeeded", "failed"]),
  detail: Schema.optional(Schema.String),
});

export const StepResultSchema = Schema.Struct({
  state: Schema.Json,
  publish: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  dispatch: Schema.optional(Schema.Array(DispatchSchema)),
  effects: Schema.optional(Schema.Array(EffectRequestSchema)),
  wait: Schema.optional(WaitSchema),
  outcome: Schema.optional(OutcomeSchema),
});

export type WaitReason = Schema.Schema.Type<typeof WaitReasonSchema>;
export type EntityRef = Schema.Schema.Type<typeof EntityRefSchema>;
export type ReadValue = Schema.Schema.Type<typeof ReadValueSchema>;
export type InboxItem = Schema.Schema.Type<typeof InboxItemSchema>;
export type DispatchGrant = Schema.Schema.Type<typeof DispatchGrantSchema>;
export type StepSnapshot = Schema.Schema.Type<typeof StepSnapshotSchema>;
export type StepResult = Schema.Schema.Type<typeof StepResultSchema>;

function decodeError(what: string, error: unknown): Error {
  return new Error(
    `${what} does not match the step ABI: ${error instanceof Error ? error.message : String(error)}`,
  );
}

export function parseStepSnapshot(input: unknown): StepSnapshot {
  try {
    return Schema.decodeUnknownSync(StepSnapshotSchema)(input, { onExcessProperty: "error" });
  } catch (error) {
    throw decodeError("snapshot", error);
  }
}

export type StepResultValidation =
  | { readonly ok: true; readonly result: StepResult }
  | { readonly ok: false; readonly error: string };

/** Validate a step result: Effect Schema shape plus B-14 cross-field rules. */
export function validateStepResult(input: unknown): StepResultValidation {
  let result: StepResult;
  try {
    result = Schema.decodeUnknownSync(StepResultSchema)(input, { onExcessProperty: "error" });
  } catch (error) {
    return { ok: false, error: decodeError("step result", error).message };
  }
  if (result.wait !== undefined && result.outcome !== undefined) {
    return { ok: false, error: "step result cannot contain both wait and outcome" };
  }
  for (const effect of result.effects ?? []) {
    if (effect.idempotencyKey.length === 0) {
      return { ok: false, error: "effect request requires a non-empty idempotencyKey" };
    }
  }
  return { ok: true, result };
}

export function parseStepResult(input: unknown): StepResult {
  const validation = validateStepResult(input);
  if (!validation.ok) throw new Error(validation.error);
  return validation.result;
}
