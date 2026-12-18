import { beforeAll, describe, expect, it } from "vitest";
import {
  QuickJsStepEngine,
  createQuickJsStepEngine,
} from "../src/quickjs-step-engine.js";
import type { StepSnapshot } from "../src/step-abi.js";

const snapshot: StepSnapshot = {
  generation: 0,
  state: 1,
  config: {},
  reads: {},
  inbox: [],
};

let engine: QuickJsStepEngine;

beforeAll(async () => {
  engine = await createQuickJsStepEngine();
});

describe("QuickJS step runner", () => {
  it("returns a schema-valid step result and exposes only the snapshot", () => {
    const outcome = engine.execute(
      {
        source: `
          exports.step = function (snapshot) {
            return {
              state: snapshot.state + 1,
              publish: { out: snapshot.state + 10 },
              dispatch: [{ to: { blockie: "W2" }, port: "on_task", payload: {} }],
              effects: [{ name: "payment.authorize", request: "100", idempotencyKey: "pay-1" }],
              wait: { reason: "inbox" }
            };
          };
        `,
      },
      snapshot,
    );
    if (outcome.status !== "ok") throw new Error(`unexpected ${outcome.status}: ${JSON.stringify(outcome)}`);
    expect(outcome.result.state).toBe(2);
    expect(outcome.result.publish).toEqual({ out: 11 });
    expect(outcome.result.dispatch).toHaveLength(1);
    expect(outcome.result.effects).toHaveLength(1);
    expect(outcome.result.wait).toEqual({ reason: "inbox" });
  });

  it("supports globalThis export, outcome, and explicit wait reasons", () => {
    const outcome = engine.execute(
      {
        source: `globalThis.finish = (snapshot) => ({ state: { ok: true }, outcome: { status: "succeeded" } });`,
        exportName: "finish",
      },
      { ...snapshot, state: { ok: false } },
    );
    expect(outcome.status).toBe("ok");
    if (outcome.status === "ok") {
      expect(outcome.result.state).toEqual({ ok: true });
      expect(outcome.result.outcome).toEqual({ status: "succeeded" });
    }

    const waiting = engine.execute(
      {
        source: `module.exports.step = () => ({ state: 1, wait: { reason: "external_service", detail: "payment" } });`,
      },
      snapshot,
    );
    expect(waiting.status).toBe("ok");
    if (waiting.status === "ok") {
      expect(waiting.result.wait).toEqual({ reason: "external_service", detail: "payment" });
    }
  });

  it("blocks ambient time, randomness and host-like globals", () => {
    const cases = [
      `exports.step = () => ({ state: Date.now() });`,
      `exports.step = () => ({ state: Math.random() });`,
      `exports.step = () => ({ state: typeof performance === "undefined" && typeof fetch === "undefined" && typeof setTimeout === "undefined" ? 1 : 0 });`,
    ];
    const dateOutcome = engine.execute({ source: cases[0]! }, snapshot);
    expect(dateOutcome.status).toBe("failed");
    const randomOutcome = engine.execute({ source: cases[1]! }, snapshot);
    expect(randomOutcome.status).toBe("failed");
    const hostOutcome = engine.execute({ source: cases[2]! }, snapshot);
    expect(hostOutcome.status).toBe("ok");
    if (hostOutcome.status === "ok") expect(hostOutcome.result.state).toBe(1);
  });

  it("yields when deterministic fuel is exhausted, applying no result", () => {
    const outcome = engine.execute(
      {
        source: `exports.step = () => { let i = 0; while (i < 100000000) { i += 1; } return { state: i }; };`,
      },
      snapshot,
      { fuel: 2 },
    );
    expect(outcome.status).toBe("yielded");
    expect(outcome.fuelUsed).toBeGreaterThan(2);
  });

  it("reports traps and module errors as run-local failures", () => {
    const trap = engine.execute({ source: `exports.step = () => { throw new Error("boom"); };` }, snapshot);
    expect(trap).toMatchObject({ status: "failed", error: expect.stringContaining("boom") });
    const missing = engine.execute({ source: `exports.other = () => ({ state: 1 });` }, snapshot);
    expect(missing.status).toBe("failed");
    const syntax = engine.execute({ source: `exports.step = function( {` }, snapshot);
    expect(syntax.status).toBe("failed");
  });

  it("reports invalid results as contract violations, not failures", () => {
    const missingState = engine.execute({ source: `exports.step = () => ({ publish: {} });` }, snapshot);
    expect(missingState.status).toBe("invalid");
    const both = engine.execute(
      {
        source: `exports.step = () => ({ state: 1, wait: { reason: "inbox" }, outcome: { status: "succeeded" } });`,
      },
      snapshot,
    );
    expect(both.status).toBe("invalid");
    const undef = engine.execute({ source: `exports.step = () => undefined;` }, snapshot);
    expect(undef.status).toBe("invalid");
    const badWait = engine.execute(
      { source: `exports.step = () => ({ state: 1, wait: { reason: "forever" } });` },
      snapshot,
    );
    expect(badWait.status).toBe("invalid");
  });

  it("is deterministic across repeated executions with fresh contexts", () => {
    const process = {
      source: `exports.step = (snapshot) => ({ state: snapshot.state * 2, wait: { reason: "inbox" } });`,
    };
    const first = engine.execute(process, snapshot);
    const second = engine.execute(process, snapshot);
    expect(first).toEqual(second);
    expect(first.status).toBe("ok");
  });

  it("rejects an invalid snapshot before entering the VM", () => {
    const outcome = engine.execute(
      { source: `exports.step = () => ({ state: 1 });` },
      { generation: 0, state: 1, config: {}, reads: {}, inbox: [], extra: true },
    );
    expect(outcome).toMatchObject({ status: "invalid", fuelUsed: 0 });
  });
});
