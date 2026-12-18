import { describe, expect, it } from "vitest";
import {
  parseStepResult,
  parseStepSnapshot,
  validateStepResult,
} from "../src/step-abi.js";

const snapshot = {
  generation: 1,
  state: { count: 2 },
  config: { limit: 10 },
  reads: {
    A: { status: "available", value: 2 },
    B: { status: "unavailable" },
    C: { status: "stalled" },
    D: { status: "error" },
  },
  inbox: [
    { delivery: "e1:host.on_start", event: "e1", port: "on_start", payload: {} },
    { delivery: "e2:host.on_start", event: "e2", port: "on_start", payload: {}, causation: "e1" },
  ],
  grant: {
    composite: "C",
    epoch: 1,
    memberSet: [{ blockie: "W1" }, { composite: "Nested" }],
  },
};

describe("step ABI schemas", () => {
  it("parses a valid snapshot and preserves reads/inbox/grant", () => {
    const parsed = parseStepSnapshot(snapshot);
    expect(parsed.generation).toBe(1);
    expect(parsed.reads.A).toEqual({ status: "available", value: 2 });
    expect(parsed.inbox).toHaveLength(2);
    expect(parsed.grant?.memberSet).toHaveLength(2);
  });

  it("rejects snapshots with an available read missing its value", () => {
    expect(() =>
      parseStepSnapshot({
        ...snapshot,
        reads: { A: { status: "available" } },
      }),
    ).toThrow(/step ABI/);
  });

  it("rejects snapshots with extra fields", () => {
    expect(() => parseStepSnapshot({ ...snapshot, ambient: true })).toThrow(/step ABI/);
  });

  it("parses a complete StepResult", () => {
    const result = parseStepResult({
      state: { count: 3 },
      publish: { out: 3 },
      dispatch: [{ to: { blockie: "W2" }, port: "on_task", payload: {} }],
      effects: [{ name: "payment.authorize", request: "100", idempotencyKey: "pay-1" }],
      wait: { reason: "inbox" },
    });
    expect(result.state).toEqual({ count: 3 });
    expect(result.effects?.[0]?.idempotencyKey).toBe("pay-1");
  });

  it("rejects wait and outcome together and empty idempotency keys", () => {
    expect(
      validateStepResult({ state: 1, wait: { reason: "inbox" }, outcome: { status: "succeeded" } }),
    ).toMatchObject({ ok: false });
    expect(
      validateStepResult({
        state: 1,
        effects: [{ name: "payment.authorize", request: {}, idempotencyKey: "" }],
      }),
    ).toMatchObject({ ok: false });
  });

  it("rejects invalid outcome status and unknown nested fields", () => {
    expect(() => parseStepResult({ outcome: { status: "cancelled" } })).toThrow();
    expect(() =>
      parseStepResult({
        state: 1,
        effects: [{ name: "x", request: {}, idempotencyKey: "k", extra: true }],
      }),
    ).toThrow(/step ABI/);
  });
});
