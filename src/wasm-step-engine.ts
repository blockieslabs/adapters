/**
 * Deterministic WASM step runner (A2 WASM script adapter).
 *
 * A WASM step module imports only `env.memory` and `env.fuel`:
 * - host creates a bounded WebAssembly.Memory and writes the snapshot JSON at offset 1024;
 * - host calls `step(ptr, len) -> i32`;
 * - module writes a result JSON string at offset 0 as a 4-byte little-endian length prefix
 *   followed by UTF-8 bytes; return 0 for success (other codes are treated as a trap);
 * - loops call `env.fuel(units)` so the host can deterministically interrupt execution when the
 *   fuel budget is exhausted (yield, BPS P-23/P-24). Modules cannot access time, randomness,
 *   filesystem, network or any other host import.
 */

import { type StepResult, parseStepSnapshot, validateStepResult } from "./step-abi.js";
import type { StepExecution } from "./quickjs-step-engine.js";

export const WASM_INPUT_OFFSET = 1024;
export const WASM_RESULT_OFFSET = 0;
export const WASM_PAGE_BYTES = 65536;

export interface WasmStepLimits {
  /** Deterministic fuel units consumed through `env.fuel(units)`. */
  readonly fuel?: number;
  /** Hard linear-memory limit in bytes (rounded up to whole 64 KiB pages). */
  readonly memoryBytes?: number;
}

export const DEFAULT_WASM_STEP_LIMITS: Required<WasmStepLimits> = {
  fuel: 10_000,
  memoryBytes: 16 * 1024 * 1024,
};

export interface WasmProcessModule {
  readonly bytes: Uint8Array;
  readonly exportName?: string;
}

class FuelExhausted extends Error {
  constructor() {
    super("fuel exhausted");
    this.name = "FuelExhausted";
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class WasmStepEngine {
  execute(
    process: WasmProcessModule,
    snapshotInput: unknown,
    limits: WasmStepLimits = {},
  ): StepExecution {
    let snapshot;
    try {
      snapshot = parseStepSnapshot(snapshotInput);
    } catch (error) {
      return { status: "invalid", error: messageOf(error), fuelUsed: 0 };
    }
    const effective = { ...DEFAULT_WASM_STEP_LIMITS, ...limits };
    const exportName = process.exportName ?? "step";

    let module: WebAssembly.Module;
    try {
      module = new WebAssembly.Module(process.bytes);
    } catch (error) {
      return { status: "failed", error: `wasm compile: ${messageOf(error)}`, fuelUsed: 0 };
    }

    let hasMemory = false;
    let hasFuel = false;
    for (const entry of WebAssembly.Module.imports(module)) {
      const valid =
        entry.module === "env" &&
        ((entry.name === "memory" && entry.kind === "memory") ||
          (entry.name === "fuel" && entry.kind === "function"));
      if (!valid) {
        return {
          status: "invalid",
          error: `WASM step module imports forbidden binding ${entry.module}.${entry.name}`,
          fuelUsed: 0,
        };
      }
      if (entry.name === "memory") hasMemory = true;
      if (entry.name === "fuel") hasFuel = true;
    }
    if (!hasMemory || !hasFuel) {
      return {
        status: "invalid",
        error: "WASM step module must import env.memory and env.fuel",
        fuelUsed: 0,
      };
    }
    const exports = WebAssembly.Module.exports(module);
    if (!exports.some((entry) => entry.name === exportName && entry.kind === "function")) {
      return {
        status: "invalid",
        error: `WASM step module does not export function ${exportName}`,
        fuelUsed: 0,
      };
    }

    const maxPages = Math.max(1, Math.ceil(effective.memoryBytes / WASM_PAGE_BYTES));
    let memory: WebAssembly.Memory;
    try {
      memory = new WebAssembly.Memory({ initial: 1, maximum: maxPages });
    } catch (error) {
      return { status: "failed", error: `wasm memory: ${messageOf(error)}`, fuelUsed: 0 };
    }

    let fuelUsed = 0;
    let fuelExhausted = false;
    const fuel = (units: number): void => {
      const amount = Math.max(1, Math.trunc(Number(units)) || 0);
      fuelUsed += amount;
      if (fuelUsed > effective.fuel) {
        fuelExhausted = true;
        throw new FuelExhausted();
      }
    };

    let instance: WebAssembly.Instance;
    try {
      instance = new WebAssembly.Instance(module, { env: { memory, fuel } });
    } catch (error) {
      return { status: "failed", error: `wasm instantiate: ${messageOf(error)}`, fuelUsed };
    }

    const input = new TextEncoder().encode(JSON.stringify(snapshot));
    if (WASM_INPUT_OFFSET + input.length > memory.buffer.byteLength) {
      return {
        status: "invalid",
        error: "step snapshot exceeds bounded WASM memory",
        fuelUsed,
      };
    }
    new Uint8Array(memory.buffer, WASM_INPUT_OFFSET, input.length).set(input);

    const stepFn = instance.exports[exportName];
    if (typeof stepFn !== "function") {
      return {
        status: "invalid",
        error: `WASM export ${exportName} is not callable`,
        fuelUsed,
      };
    }

    try {
      const status = (stepFn as (ptr: number, len: number) => number)(WASM_INPUT_OFFSET, input.length);
      if (fuelExhausted) return { status: "yielded", fuelUsed };
      if (status !== 0) {
        return { status: "failed", error: `WASM step returned status ${status}`, fuelUsed };
      }
    } catch (error) {
      if (fuelExhausted) return { status: "yielded", fuelUsed };
      return { status: "failed", error: `WASM step trap: ${messageOf(error)}`, fuelUsed };
    }

    const view = new DataView(memory.buffer);
    const resultLength = view.getUint32(WASM_RESULT_OFFSET, true);
    if (WASM_RESULT_OFFSET + 4 + resultLength > memory.buffer.byteLength) {
      return { status: "invalid", error: "WASM step result exceeds memory bounds", fuelUsed };
    }
    const resultBytes = new Uint8Array(
      memory.buffer,
      WASM_RESULT_OFFSET + 4,
      resultLength,
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(resultBytes));
    } catch (error) {
      return { status: "invalid", error: `WASM step result JSON: ${messageOf(error)}`, fuelUsed };
    }
    const validation = validateStepResult(parsed);
    if (!validation.ok) {
      return { status: "invalid", error: validation.error, fuelUsed };
    }
    return { status: "ok", result: validation.result as StepResult, fuelUsed };
  }
}

export function createWasmStepEngine(): WasmStepEngine {
  return new WasmStepEngine();
}
