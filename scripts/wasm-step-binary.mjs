/**
 * Bridge to the Rust binary WASM fuel instrumenter (`rust/wasm-step-tool`).
 *
 * The Rust tool is required for compiled Rust/C WASM modules where WAT text rewriting is not
 * possible. It validates the step ABI, appends `env.fuel` when missing, shifts function indices,
 * injects deterministic fuel calls at function entry and loop heads, and validates the output.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = join(repoRoot, "rust/wasm-step-tool/Cargo.toml");
const targetDir = join(repoRoot, "rust/wasm-step-tool/target");
const binaryPath = join(targetDir, "debug/blockies-wasm-step-tool");

let built = false;

function ensureBinary() {
  if (built && existsSync(binaryPath)) return binaryPath;
  execFileSync(
    "cargo",
    ["build", "--manifest-path", manifestPath, "--target-dir", targetDir],
    { stdio: "pipe" },
  );
  if (!existsSync(binaryPath)) {
    throw new Error(`cargo build did not produce ${binaryPath}`);
  }
  built = true;
  return binaryPath;
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "blockies-wasm-step-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Instrument compiled WASM bytes with deterministic `env.fuel(1)` calls. */
export function instrumentWasmBinary(bytes) {
  const binary = ensureBinary();
  return withTempDir((dir) => {
    const input = join(dir, "input.wasm");
    const output = join(dir, "output.wasm");
    writeFileSync(input, bytes);
    const stdout = execFileSync(binary, ["build", input, "-o", output], {
      encoding: "utf8",
    });
    const { output: _output, ...metadata } = JSON.parse(stdout);
    return { bytes: new Uint8Array(readFileSync(output)), metadata };
  });
}

/** Validate a compiled WASM step module's ABI and return deterministic metadata. */
export function inspectWasmBinary(bytes) {
  const binary = ensureBinary();
  return withTempDir((dir) => {
    const input = join(dir, "input.wasm");
    writeFileSync(input, bytes);
    const stdout = execFileSync(binary, ["inspect", input], { encoding: "utf8" });
    return JSON.parse(stdout);
  });
}
