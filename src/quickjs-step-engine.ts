/**
 * Deterministic QuickJS step runner (A2 script adapter).
 *
 * Each step runs in a fresh QuickJS context with no host bindings, ambient time or randomness.
 * Fuel is enforced through QuickJS's deterministic interrupt handler; exhausting it yields with
 * no result applied (BPS P-23/P-24), while traps and memory failures are run-local failures.
 */

import {
  getQuickJS,
  isFail,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from "quickjs-emscripten";
import { type StepResult, parseStepSnapshot, validateStepResult } from "./step-abi.js";

export interface StepLimits {
  /** Deterministic fuel units: QuickJS interrupt-handler quanta. */
  readonly fuel?: number;
  /** Memory limit in bytes. */
  readonly memoryBytes?: number;
  /** QuickJS stack limit in bytes. */
  readonly maxStackSize?: number;
  /** Maximum microtask jobs drained after the call. */
  readonly maxJobs?: number;
}

export const DEFAULT_STEP_LIMITS: Required<StepLimits> = {
  fuel: 10_000,
  memoryBytes: 16 * 1024 * 1024,
  maxStackSize: 512 * 1024,
  maxJobs: 100,
};

export interface ProcessModule {
  /** Module source evaluated in the sandbox. It may populate `module.exports`, `exports`, or `globalThis`. */
  readonly source: string;
  /** Export name, default `step`. */
  readonly exportName?: string;
}

export type StepExecution =
  | { readonly status: "ok"; readonly result: StepResult; readonly fuelUsed: number }
  | { readonly status: "yielded"; readonly fuelUsed: number }
  | { readonly status: "failed"; readonly error: string; readonly fuelUsed: number }
  | { readonly status: "invalid"; readonly error: string; readonly fuelUsed: number };

const LOCKDOWN_SCRIPT = `
(function () {
  "use strict";
  const deny = (what) => function () { throw new Error("ambient " + what + " is disabled"); };
  for (const name of ["setTimeout", "setInterval", "setImmediate", "queueMicrotask", "fetch", "XMLHttpRequest", "performance"]) {
    try {
      Object.defineProperty(globalThis, name, { value: undefined, configurable: false, writable: false });
    } catch (_) {}
  }
  try {
    Object.defineProperty(globalThis, "Date", { value: undefined, configurable: false, writable: false });
  } catch (_) {}
  try {
    Object.defineProperty(Math, "random", { value: deny("randomness"), configurable: false, writable: false });
  } catch (_) {}
  try { Object.freeze(Math); } catch (_) {}
})();
`;

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function dumpError(ctx: QuickJSContext, handle: QuickJSHandle): string {
  try {
    const dumped = ctx.dump(handle);
    if (dumped instanceof Error) return `${dumped.name}: ${dumped.message}`;
    if (dumped && typeof dumped === "object" && "message" in dumped) {
      const message = (dumped as { message?: unknown }).message;
      return typeof message === "string" ? message : JSON.stringify(dumped);
    }
    return String(dumped);
  } catch (error) {
    return messageOf(error);
  } finally {
    handle.dispose();
  }
}

export class QuickJsStepEngine {
  private constructor(private readonly wasm: QuickJSWASMModule) {}

  static async create(): Promise<QuickJsStepEngine> {
    return new QuickJsStepEngine(await getQuickJS());
  }

  execute(process: ProcessModule, snapshotInput: unknown, limits: StepLimits = {}): StepExecution {
    let snapshot;
    try {
      snapshot = parseStepSnapshot(snapshotInput);
    } catch (error) {
      return { status: "invalid", error: messageOf(error), fuelUsed: 0 };
    }
    const effective = { ...DEFAULT_STEP_LIMITS, ...limits };
    const runtime = this.wasm.newRuntime();
    let fuelUsed = 0;
    let interrupted = false;
    runtime.setMemoryLimit(effective.memoryBytes);
    runtime.setMaxStackSize(effective.maxStackSize);
    runtime.setInterruptHandler(() => {
      fuelUsed += 1;
      if (fuelUsed > effective.fuel) {
        interrupted = true;
        return true;
      }
      return false;
    });
    const ctx = runtime.newContext();
    const finish = (result: StepExecution): StepExecution => result;
    try {
      const lockdown = ctx.evalCode(LOCKDOWN_SCRIPT, "lockdown.js");
      if (lockdown.error) {
        return finish({ status: "failed", error: dumpError(ctx, lockdown.error), fuelUsed });
      }
      lockdown.value.dispose();

      const moduleHandle = ctx.newObject();
      const exportsHandle = ctx.newObject();
      ctx.setProp(moduleHandle, "exports", exportsHandle);
      ctx.setProp(ctx.global, "module", moduleHandle);
      ctx.setProp(ctx.global, "exports", exportsHandle);
      moduleHandle.dispose();
      exportsHandle.dispose();

      const loaded = ctx.evalCode(process.source, "process-module.js");
      if (loaded.error) {
        const message = dumpError(ctx, loaded.error);
        if (interrupted) return finish({ status: "yielded", fuelUsed });
        return finish({ status: "failed", error: message, fuelUsed });
      }
      loaded.value.dispose();

      const jobsError = this.drainJobs(runtime, effective.maxJobs);
      if (jobsError !== null) {
        if (interrupted) return finish({ status: "yielded", fuelUsed });
        return finish({ status: "failed", error: jobsError, fuelUsed });
      }

      const exportName = process.exportName ?? "step";
      const snapshotHandle = ctx.newString(JSON.stringify(snapshot));
      ctx.setProp(ctx.global, "__blockies_snapshot_json", snapshotHandle);
      snapshotHandle.dispose();
      const callCode = `(function () {
        "use strict";
        const m = globalThis.module;
        const name = ${JSON.stringify(exportName)};
        const ex = (m && m.exports && m.exports[name]) || (globalThis.exports && globalThis.exports[name]) || globalThis[name];
        if (typeof ex !== "function") throw new Error("step export " + name + " is not a function");
        const value = ex(JSON.parse(globalThis.__blockies_snapshot_json));
        globalThis.__blockies_result_json = JSON.stringify(value);
      })()`;
      const called = ctx.evalCode(callCode, "step-call.js");
      if (called.error) {
        const message = dumpError(ctx, called.error);
        if (interrupted) return finish({ status: "yielded", fuelUsed });
        return finish({ status: "failed", error: message, fuelUsed });
      }
      called.value.dispose();
      if (interrupted) return finish({ status: "yielded", fuelUsed });

      const jobsAfterError = this.drainJobs(runtime, effective.maxJobs);
      if (jobsAfterError !== null) {
        if (interrupted) return finish({ status: "yielded", fuelUsed });
        return finish({ status: "failed", error: jobsAfterError, fuelUsed });
      }
      if (interrupted) return finish({ status: "yielded", fuelUsed });

      const resultHandle = ctx.getProp(ctx.global, "__blockies_result_json");
      try {
        if (ctx.typeof(resultHandle) !== "string") {
          return finish({
            status: "invalid",
            error: "step result is not JSON-serialisable",
            fuelUsed,
          });
        }
        const resultText = ctx.getString(resultHandle);
        let parsed: unknown;
        try {
          parsed = JSON.parse(resultText);
        } catch (error) {
          return finish({ status: "invalid", error: `step result JSON: ${messageOf(error)}`, fuelUsed });
        }
        const validation = validateStepResult(parsed);
        if (!validation.ok) {
          return finish({ status: "invalid", error: validation.error, fuelUsed });
        }
        return finish({ status: "ok", result: validation.result, fuelUsed });
      } finally {
        resultHandle.dispose();
      }
    } catch (error) {
      if (interrupted) return finish({ status: "yielded", fuelUsed });
      return finish({ status: "failed", error: messageOf(error), fuelUsed });
    } finally {
      ctx.dispose();
      runtime.dispose();
    }
  }

  private drainJobs(
    runtime: ReturnType<QuickJSWASMModule["newRuntime"]>,
    maxJobs: number,
  ): string | null {
    let executed = 0;
    while (runtime.hasPendingJob() && executed < maxJobs) {
      const step = runtime.executePendingJobs(1);
      if (isFail(step)) {
        const context = step.error.context;
        const message = dumpError(context, step.error);
        step.dispose();
        return message;
      }
      step.dispose();
      executed += 1;
    }
    return null;
  }
}

export async function createQuickJsStepEngine(): Promise<QuickJsStepEngine> {
  return QuickJsStepEngine.create();
}
