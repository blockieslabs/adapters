import { beforeAll, describe, expect, it } from "vitest";
import wabtFactory from "wabt";
import { WasmStepEngine, type WasmProcessModule } from "../src/wasm-step-engine.js";
import type { StepSnapshot } from "../src/step-abi.js";

const snapshot: StepSnapshot = {
  generation: 0,
  state: 0,
  config: {},
  reads: {},
  inbox: [],
};

let compile: (wat: string) => Uint8Array;

beforeAll(async () => {
  const wabt = await wabtFactory();
  compile = (wat: string): Uint8Array => {
    const module = wabt.parseWat("step.wat", wat);
    const binary = module.toBinary({});
    module.destroy();
    return Uint8Array.from(binary.buffer);
  };
});

function resultModule(resultJson: string, fuelUnits = 3): Uint8Array {
  const length = new TextEncoder().encode(resultJson).length;
  return compile(`(module
    (import "env" "memory" (memory 1))
    (import "env" "fuel" (func $fuel (param i32)))
    (data (i32.const 4) ${JSON.stringify(resultJson)})
    (func (export "step") (param $ptr i32) (param $len i32) (result i32)
      (call $fuel (i32.const ${fuelUnits}))
      (i32.store (i32.const 0) (i32.const ${length}))
      (i32.const 0)))`);
}

const engine = new WasmStepEngine();

describe("WASM step engine", () => {
  it("executes a bounded WASM step returning a schema-valid StepResult", () => {
    const bytes = resultModule(JSON.stringify({ state: 9, wait: { reason: "inbox" } }));
    const outcome = engine.execute({ bytes }, snapshot);
    expect(outcome.status).toBe("ok");
    if (outcome.status !== "ok") return;
    expect(outcome.result.state).toBe(9);
    expect(outcome.result.wait).toEqual({ reason: "inbox" });
    expect(outcome.fuelUsed).toBe(3);
  });

  it("returns the same result deterministically on repeated runs", () => {
    const process: WasmProcessModule = {
      bytes: resultModule(JSON.stringify({ state: 1, outcome: { status: "succeeded" } })),
    };
    expect(engine.execute(process, snapshot)).toEqual(engine.execute(process, snapshot));
  });

  it("yields deterministically when the fuel budget is exhausted", () => {
    const bytes = compile(`(module
      (import "env" "memory" (memory 1))
      (import "env" "fuel" (func $fuel (param i32)))
      (func (export "step") (param i32 i32) (result i32)
        (local $i i32)
        (loop $l
          (call $fuel (i32.const 1))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br_if $l (i32.lt_u (local.get $i) (i32.const 1000000))))
        (i32.const 0)))`);
    const outcome = engine.execute({ bytes }, snapshot, { fuel: 5 });
    expect(outcome.status).toBe("yielded");
    expect(outcome.fuelUsed).toBeGreaterThan(5);
    expect(engine.execute({ bytes }, snapshot, { fuel: 5 })).toEqual(outcome);
  });

  it("rejects forbidden imports, missing ABI imports/exports and invalid results", () => {
    const forbidden = compile(`(module
      (import "env" "memory" (memory 1))
      (import "env" "fuel" (func $fuel (param i32)))
      (import "env" "now" (func $now (result i32)))
      (func (export "step") (param i32 i32) (result i32) (i32.const 0)))`);
    expect(engine.execute({ bytes: forbidden }, snapshot).status).toBe("invalid");

    const missingFuel = compile(`(module
      (import "env" "memory" (memory 1))
      (func (export "step") (param i32 i32) (result i32) (i32.const 0)))`);
    expect(engine.execute({ bytes: missingFuel }, snapshot).status).toBe("invalid");

    const noStep = compile(`(module
      (import "env" "memory" (memory 1))
      (import "env" "fuel" (func $fuel (param i32)))
      (func (export "other") (result i32) (i32.const 0)))`);
    expect(engine.execute({ bytes: noStep }, snapshot).status).toBe("invalid");

    const badJson = resultModule("not-json");
    expect(engine.execute({ bytes: badJson }, snapshot).status).toBe("invalid");

    const badShape = resultModule(JSON.stringify({ publish: {}, wait: { reason: "inbox" } }));
    expect(engine.execute({ bytes: badShape }, snapshot).status).toBe("invalid");

    expect(engine.execute({ bytes: new Uint8Array([0, 1, 2]) }, snapshot).status).toBe("failed");
  });

  it("classifies traps as run-local failures", () => {
    const bytes = compile(`(module
      (import "env" "memory" (memory 1))
      (import "env" "fuel" (func $fuel (param i32)))
      (func (export "step") (param i32 i32) (result i32)
        (call $fuel (i32.const 1))
        (unreachable)))`);
    const outcome = engine.execute({ bytes }, snapshot);
    expect(outcome.status).toBe("failed");
    expect(outcome.fuelUsed).toBe(1);
  });

  it("rejects an invalid snapshot before instantiating the module", () => {
    const outcome = engine.execute(
      { bytes: new Uint8Array([0, 1, 2]) },
      { generation: 0, state: 0, config: {}, reads: {}, inbox: [], extra: true },
    );
    expect(outcome).toMatchObject({ status: "invalid", fuelUsed: 0 });
  });
});
