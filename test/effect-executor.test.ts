import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { EffectExecutor, type EffectRequestRecord } from "../src/effect-executor.js";

const request = (
  id: string,
  name: string,
  idempotencyKey = `key-${id}`,
): EffectRequestRecord => ({
  id,
  run: "R1",
  host: "host",
  name,
  request: "100",
  idempotencyKey,
  completionPort: "payment_result",
  status: "pending",
});

describe("EffectExecutor", () => {
  it("executes post-commit requests in order and forwards idempotency keys", async () => {
    const seen: Array<{ id: string; key: string }> = [];
    const executor = new EffectExecutor({
      "payment.authorize": (req) =>
        Effect.sync(() => {
          seen.push({ id: req.id, key: req.idempotencyKey });
          return { status: "ok" as const, value: req.request === "100" ? true : false };
        }),
      "audit.write": (req) =>
        Effect.sync(() => {
          seen.push({ id: req.id, key: req.idempotencyKey });
          return { status: "ok" as const, value: null };
        }),
    });
    const records = await Effect.runPromise(
      executor.runOutbox([
        request("eff-1", "payment.authorize", "pay-1"),
        request("eff-2", "audit.write", "audit-1"),
      ]),
    );
    expect(seen).toEqual([
      { id: "eff-1", key: "pay-1" },
      { id: "eff-2", key: "audit-1" },
    ]);
    expect(records).toEqual([
      {
        requestId: "eff-1",
        name: "payment.authorize",
        idempotencyKey: "pay-1",
        completion: { status: "ok", value: true },
      },
      {
        requestId: "eff-2",
        name: "audit.write",
        idempotencyKey: "audit-1",
        completion: { status: "ok", value: null },
      },
    ]);
  });

  it("returns a classified error completion for missing handlers", async () => {
    const executor = new EffectExecutor({});
    const record = await Effect.runPromise(executor.execute(request("eff-9", "unknown.effect")));
    expect(record.status).toBe("error");
    expect(record.error).toContain("no effect handler");
  });

  it("preserves explicit error completions and optional values", async () => {
    const executor = new EffectExecutor({
      "payment.authorize": () => Effect.succeed({ status: "error", error: "declined" }),
      "audit.write": () => Effect.succeed({ status: "ok" }),
    });
    const failed = await Effect.runPromise(executor.execute(request("eff-1", "payment.authorize")));
    expect(failed).toEqual({ status: "error", error: "declined" });
    const silent = await Effect.runPromise(executor.execute(request("eff-2", "audit.write")));
    expect(silent).toEqual({ status: "ok" });
  });
});
