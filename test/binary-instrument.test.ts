import { describe, expect, it } from "vitest";
import wabtFactory from "wabt";
import { instrumentWasmBinary, inspectWasmBinary } from "../scripts/wasm-step-binary.mjs";
import { WasmStepEngine } from "../src/wasm-step-engine.js";
import type { StepSnapshot } from "../src/step-abi.js";

const snapshot: StepSnapshot = {
  generation: 0,
  state: 0,
  config: {},
  reads: {},
  inbox: [],
};

const resultJson = JSON.stringify({ state: 9 });

async function compileWat(wat: string): Promise<Uint8Array> {
  const wabt = await wabtFactory();
  const parsed = wabt.parseWat("binary-step.wat", wat);
  try {
    const binary = parsed.toBinary({});
    return Uint8Array.from(binary.buffer);
  } finally {
    parsed.destroy();
  }
}

function multiFunctionWat(): string {
  return `(module
    (import "env" "memory" (memory 1))
    (type $bin (func (param i32 i32) (result i32)))
    (table 1 funcref)
    (elem (i32.const 0) $add)
    (data (i32.const 4) ${JSON.stringify(resultJson)})
    (func $add (type $bin) (param i32 i32) (result i32)
      (i32.add (local.get 0) (local.get 1)))
    (func $loopSum (param $n i32) (result i32)
      (local $i i32) (local $total i32)
      (loop $l
        (local.set $total (i32.add (local.get $total) (local.get $i)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $l (i32.lt_u (local.get $i) (local.get $n))))
      (local.get $total))
    (func (export "step") (param $ptr i32) (param $len i32) (result i32)
      (local $sum i32)
      (local.set $sum (call $loopSum (i32.const 100)))
      (drop (call $add (local.get $sum) (i32.const 1)))
      (drop (call_indirect (type $bin) (i32.const 2) (i32.const 3) (i32.const 0)))
      (i32.store (i32.const 0) (i32.const ${new TextEncoder().encode(resultJson).length}))
      (i32.const 0))
    (export "helper" (func $add))
    (export "loopSum" (func $loopSum)))`;
}

describe("binary WASM fuel instrumentation", () => {
  it("instruments a multi-function module without breaking indices or tables", async () => {
    const compiled = await compileWat(multiFunctionWat());
    expect(() => new WebAssembly.Module(compiled)).not.toThrow();

    const { bytes, metadata } = instrumentWasmBinary(compiled);
    expect(metadata.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(metadata).toMatchObject({
      abi: 1,
      hasFuelImport: true,
      hasMemoryImport: true,
      hasStepExport: true,
    });
    expect(inspectWasmBinary(bytes)).toEqual(metadata);

    const module = new WebAssembly.Module(bytes);
    expect(WebAssembly.Module.imports(module)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ module: "env", name: "memory", kind: "memory" }),
        expect.objectContaining({ module: "env", name: "fuel", kind: "function" }),
      ]),
    );
    const fuelCalls: number[] = [];
    const instance = new WebAssembly.Instance(module, {
      env: {
        memory: new WebAssembly.Memory({ initial: 1, maximum: 16 }),
        fuel: (units: number) => {
          fuelCalls.push(units);
        },
      },
    });
    expect((instance.exports.helper as (a: number, b: number) => number)(2, 3)).toBe(5);
    expect((instance.exports.loopSum as (n: number) => number)(4)).toBe(6);
    expect(fuelCalls.every((units) => units === 1)).toBe(true);
    expect(fuelCalls.length).toBeGreaterThan(0);
    expect((instance.exports.step as (ptr: number, len: number) => number)(1024, 0)).toBe(0);
  });

  it("yields deterministically under low fuel and succeeds under enough fuel", async () => {
    const { bytes } = instrumentWasmBinary(await compileWat(multiFunctionWat()));
    const engine = new WasmStepEngine();

    const yielded = engine.execute({ bytes }, snapshot, { fuel: 20 });
    expect(yielded.status).toBe("yielded");
    expect(yielded.fuelUsed).toBeGreaterThan(20);

    const ok = engine.execute({ bytes }, snapshot, { fuel: 5_000 });
    expect(ok.status).toBe("ok");
    if (ok.status === "ok") {
      expect(ok.result.state).toBe(9);
      expect(ok.result.wait).toBeUndefined();
    }
    expect(engine.execute({ bytes }, snapshot, { fuel: 5_000 })).toEqual(ok);
  });

  it("keeps already fuel-importing modules valid and rejects forbidden imports", async () => {
    const withFuel = await compileWat(`(module
      (import "env" "memory" (memory 1))
      (import "env" "fuel" (func $fuel (param i32)))
      (data (i32.const 4) ${JSON.stringify(resultJson)})
      (func (export "step") (param i32 i32) (result i32)
        (call $fuel (i32.const 1))
        (i32.store (i32.const 0) (i32.const ${new TextEncoder().encode(resultJson).length}))
        (i32.const 0)))`);
    const { bytes } = instrumentWasmBinary(withFuel);
    const engine = new WasmStepEngine();
    const ok = engine.execute({ bytes }, snapshot, { fuel: 100 });
    expect(ok.status).toBe("ok");

    const forbidden = await compileWat(`(module
      (import "env" "memory" (memory 1))
      (import "env" "now" (func $now (result i32)))
      (func (export "step") (param i32 i32) (result i32) (i32.const 0)))`);
    expect(() => instrumentWasmBinary(forbidden)).toThrow(/forbidden/);
  });
});
