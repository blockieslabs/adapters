import { describe, expect, it } from "vitest";
import { buildWasmStep, inspectWasmStep, instrumentWat } from "../scripts/build-wasm-step.mjs";
import { WasmStepEngine } from "../src/wasm-step-engine.js";
import type { StepSnapshot } from "../src/step-abi.js";

const snapshot: StepSnapshot = {
  generation: 0,
  state: 0,
  config: {},
  reads: {},
  inbox: [],
};

function loopingWat(resultJson: string, iterations = 1000): string {
  const length = new TextEncoder().encode(resultJson).length;
  return `(module
    (import "env" "memory" (memory 1))
    (data (i32.const 4) ${JSON.stringify(resultJson)})
    (func (export "step") (param $ptr i32) (param $len i32) (result i32)
      (local $i i32)
      (loop $l
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $l (i32.lt_u (local.get $i) (i32.const ${iterations}))))
      (i32.store (i32.const 0) (i32.const ${length}))
      (i32.const 0)))`;
}

describe("WASM step build tooling", () => {
  it("injects a fuel import and calls at function entry and loop heads", () => {
    const source = loopingWat(JSON.stringify({ state: 3 }));
    const instrumented = instrumentWat(source);
    expect(instrumented.wat).toContain('(import "env" "fuel" (func $__blockies_fuel (param i32)))');
    expect(instrumented.wat.match(/\$__blockies_fuel/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(instrumented.wat).toContain("(loop $l (call $__blockies_fuel (i32.const 1))");
    expect(instrumentWat(instrumented.wat).wat).toBe(instrumented.wat);
  });

  it("requires an imported env.memory and rejects malformed modules", () => {
    expect(() => instrumentWat("(module (func (export \"step\") (result i32) (i32.const 0)))")).toThrow(
      /env\.memory/,
    );
    expect(() => instrumentWat("(module")).toThrow();
  });

  it("builds an instrumented module that yields under low fuel and succeeds under enough fuel", async () => {
    const result = await buildWasmStep(loopingWat(JSON.stringify({ state: 7, wait: { reason: "inbox" } })));
    expect(result.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.imports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ module: "env", name: "memory", kind: "memory" }),
        expect.objectContaining({ module: "env", name: "fuel", kind: "function" }),
      ]),
    );
    expect(result.exports.some((entry) => entry.name === "step" && entry.kind === "function")).toBe(true);
    const inspected = inspectWasmStep(result.bytes);
    expect(inspected.digest).toBe(result.digest);

    const engine = new WasmStepEngine();
    const yielded = engine.execute({ bytes: result.bytes }, snapshot, { fuel: 50 });
    expect(yielded.status).toBe("yielded");
    expect(yielded.fuelUsed).toBeGreaterThan(50);

    const ok = engine.execute({ bytes: result.bytes }, snapshot, { fuel: 5000 });
    expect(ok.status).toBe("ok");
    if (ok.status === "ok") {
      expect(ok.result.state).toBe(7);
      expect(ok.result.wait).toEqual({ reason: "inbox" });
    }
    expect(engine.execute({ bytes: result.bytes }, snapshot, { fuel: 5000 })).toEqual(ok);
  });

  it("rejects modules with missing exports or forbidden imports", async () => {
    const noStep = `(module
      (import "env" "memory" (memory 1))
      (func (export "other") (result i32) (i32.const 0)))`;
    await expect(buildWasmStep(noStep)).rejects.toThrow(/step/);

    const forbidden = `(module
      (import "env" "memory" (memory 1))
      (import "env" "now" (func $now (result i32)))
      (func (export "step") (param i32 i32) (result i32) (i32.const 0)))`;
    await expect(buildWasmStep(forbidden)).rejects.toThrow(/forbidden/);
  });
});
