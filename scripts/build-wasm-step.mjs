#!/usr/bin/env node
/**
 * Build tool for Blockies WASM step modules.
 *
 * Usage:
 *   blockies-wasm-step build <input.wat|input.wasm> [-o output.wasm]
 *   blockies-wasm-step inspect <module.wasm>
 *
 * WAT inputs are instrumented with deterministic `env.fuel(1)` calls at function entry and loop
 * heads, compiled with wabt, and validated against the WASM step ABI. Compiled `.wasm` inputs go
 * through the Rust binary instrumentation pass (`rust/wasm-step-tool`), which performs the same
 * ABI validation and fuel injection without recompiling from text. Both paths print deterministic
 * metadata (sha256 digest, imports, exports).
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import wabtFactory from "wabt";
import { instrumentWasmBinary } from "./wasm-step-binary.mjs";

const FUEL_IMPORT_NAME = "$__blockies_fuel";

function tokenizeWat(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === ";" && text[i + 1] === ";") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "(" && text[i + 1] === ";") {
      let depth = 1;
      i += 2;
      while (i < text.length && depth > 0) {
        if (text[i] === "(" && text[i + 1] === ";") {
          depth += 1;
          i += 2;
        } else if (text[i] === ";" && text[i + 1] === ")") {
          depth -= 1;
          i += 2;
        } else i += 1;
      }
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push(ch);
      i += 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === "\\") j += 2;
        else if (text[j] === '"') {
          j += 1;
          break;
        } else j += 1;
      }
      tokens.push(text.slice(i, j));
      i = j;
      continue;
    }
    let j = i;
    while (j < text.length && !/[\s()]/.test(text[j]) && !(text[j] === ";" && text[j + 1] === ";")) {
      j += 1;
    }
    tokens.push(text.slice(i, j));
    i = j;
  }
  return tokens;
}

function parseWat(text) {
  const tokens = tokenizeWat(text);
  let index = 0;
  function parse() {
    const token = tokens[index++];
    if (token === undefined) throw new Error("unexpected end of WAT input");
    if (token !== "(") return token;
    const list = [];
    while (index < tokens.length && tokens[index] !== ")") {
      list.push(parse());
    }
    if (tokens[index] !== ")") throw new Error("unbalanced WAT parentheses");
    index += 1;
    return list;
  }
  const top = parse();
  while (index < tokens.length) {
    // Multiple top-level forms are not valid WAT; reject trailing input.
    throw new Error("unexpected trailing WAT tokens");
  }
  return top;
}

function printWat(node) {
  if (!Array.isArray(node)) return node;
  return "(" + node.map(printWat).join(" ") + ")";
}

function head(node) {
  return Array.isArray(node) ? node[0] : undefined;
}

function isImportFrom(node, moduleName, name) {
  return (
    Array.isArray(node) &&
    node[0] === "import" &&
    node[1] === JSON.stringify(moduleName) &&
    node[2] === JSON.stringify(name)
  );
}

function isInlineImport(node, moduleName, name) {
  return (
    Array.isArray(node) &&
    node.some(
      (child) =>
        Array.isArray(child) &&
        child[0] === "import" &&
        child[1] === JSON.stringify(moduleName) &&
        child[2] === JSON.stringify(name),
    )
  );
}

function isFuelCall(node, fuelName) {
  return Array.isArray(node) && node[0] === "call" && node[1] === fuelName;
}

function instrumentInstructions(instructions, fuelName) {
  const fuelCall = ["call", fuelName, ["i32.const", "1"]];
  return instructions.map((node) => {
    if (!Array.isArray(node)) return node;
    if (node[0] === "loop") {
      let bodyStart = 1;
      if (typeof node[bodyStart] === "string" && node[bodyStart].startsWith("$")) bodyStart += 1;
      while (
        bodyStart < node.length &&
        (Array.isArray(node[bodyStart]) && ["param", "result", "type"].includes(node[bodyStart][0]))
      ) {
        bodyStart += 1;
      }
      if (
        bodyStart < node.length &&
        typeof node[bodyStart] === "string" &&
        ["i32", "i64", "f32", "f64", "v128", "funcref", "externref"].includes(node[bodyStart])
      ) {
        bodyStart += 1;
      }
      const body = node.slice(bodyStart);
      return [
        ...node.slice(0, bodyStart),
        ...(isFuelCall(body[0], fuelName) ? [] : [fuelCall]),
        ...instrumentInstructions(body, fuelName),
      ];
    }
    return node.map((child) =>
      Array.isArray(child) ? instrumentInstructions([child], fuelName)[0] : child,
    );
  });
}

/** Inject fuel import and entry/loop calls into WAT text; requires an imported env.memory. */
export function instrumentWat(wat) {
  const module = parseWat(wat);
  if (!Array.isArray(module) || module[0] !== "module") {
    throw new Error("input must be a single (module ...) form");
  }
  const items = module.slice(1);
  const hasMemory = items.some(
    (item) =>
      isImportFrom(item, "env", "memory") ||
      (Array.isArray(item) && item[0] === "memory" && isInlineImport(item, "env", "memory")),
  );
  if (!hasMemory) {
    throw new Error("WASM step module must import memory from env (env.memory)");
  }
  let fuelName = FUEL_IMPORT_NAME;
  const existingFuel = items.find((item) => isImportFrom(item, "env", "fuel"));
  let fuelImport;
  if (existingFuel) {
    const fn = existingFuel[3];
    fuelName = Array.isArray(fn) && typeof fn[1] === "string" ? fn[1] : FUEL_IMPORT_NAME;
    fuelImport = existingFuel;
  } else {
    fuelImport = ["import", JSON.stringify("env"), JSON.stringify("fuel"), ["func", fuelName, ["param", "i32"]]];
  }

  const instrumented = [];
  for (const item of items) {
    if (isImportFrom(item, "env", "fuel")) continue;
    if (Array.isArray(item) && item[0] === "func") {
      let bodyStart = 1;
      if (typeof item[bodyStart] === "string" && item[bodyStart].startsWith("$")) bodyStart += 1;
      while (
        bodyStart < item.length &&
        Array.isArray(item[bodyStart]) &&
        ["type", "param", "result", "local", "export", "import"].includes(item[bodyStart][0])
      ) {
        bodyStart += 1;
      }
      const body = item.slice(bodyStart);
      instrumented.push([
        ...item.slice(0, bodyStart),
        ...(isFuelCall(body[0], fuelName) ? [] : [["call", fuelName, ["i32.const", "1"]]]),
        ...instrumentInstructions(body, fuelName),
      ]);
    } else {
      instrumented.push(item);
    }
  }
  const out = ["module", fuelImport, ...instrumented];
  return { wat: printWat(out), fuelName };
}

function validateAbi(module, expectedExport) {
  const imports = WebAssembly.Module.imports(module).map((entry) => ({
    module: entry.module,
    name: entry.name,
    kind: entry.kind,
  }));
  const exports = WebAssembly.Module.exports(module).map((entry) => ({
    name: entry.name,
    kind: entry.kind,
  }));
  let hasMemory = false;
  let hasFuel = false;
  for (const entry of imports) {
    if (entry.module === "env" && entry.name === "memory" && entry.kind === "memory") hasMemory = true;
    else if (entry.module === "env" && entry.name === "fuel" && entry.kind === "function") hasFuel = true;
    else throw new Error(`forbidden WASM import ${entry.module}.${entry.name} (${entry.kind})`);
  }
  if (!hasMemory) throw new Error("missing env.memory import");
  if (!hasFuel) throw new Error("missing env.fuel import");
  if (!exports.some((entry) => entry.name === expectedExport && entry.kind === "function")) {
    throw new Error(`missing exported function ${expectedExport}`);
  }
  return { imports, exports };
}

/** Compile (and optionally instrument) a WAT step module to WASM bytes with metadata. */
export async function buildWasmStep(wat, options = {}) {
  const exportName = options.exportName ?? "step";
  const compiledWat = options.instrument === false ? wat : instrumentWat(wat).wat;
  const wabt = await wabtFactory();
  const parsed = wabt.parseWat(options.filename ?? "step.wat", compiledWat);
  let binary;
  try {
    binary = parsed.toBinary({});
  } finally {
    parsed.destroy();
  }
  const bytes = Uint8Array.from(binary.buffer);
  const module = new WebAssembly.Module(bytes);
  const metadata = validateAbi(module, exportName);
  const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  return { bytes, wat: compiledWat, digest, ...metadata };
}

/** Inspect an existing WASM step module without rewriting it. */
export function inspectWasmStep(bytes, exportName = "step") {
  const module = new WebAssembly.Module(bytes);
  const metadata = validateAbi(module, exportName);
  return {
    digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    ...metadata,
  };
}

async function main(argv) {
  const [command, input, ...rest] = argv;
  if (!command || !input || command === "--help" || command === "-h") {
    console.log(
      "usage: blockies-wasm-step build <input.wat|input.wasm> [-o output.wasm] | inspect <module.wasm>",
    );
    return command ? 1 : 0;
  }
  if (command === "build") {
    const outIndex = rest.indexOf("-o");
    const isBinary = input.endsWith(".wasm");
    const defaultOut = isBinary
      ? input.replace(/\.wasm$/, ".instrumented.wasm")
      : input.replace(/\.wat$/, ".wasm");
    const outPath = outIndex >= 0 ? rest[outIndex + 1] : defaultOut;
    if (!outPath) throw new Error("missing output path");
    if (isBinary) {
      const result = instrumentWasmBinary(new Uint8Array(readFileSync(resolve(input))));
      writeFileSync(resolve(outPath), result.bytes);
      const module = new WebAssembly.Module(result.bytes);
      const abi = validateAbi(module, "step");
      console.log(
        JSON.stringify(
          {
            output: resolve(outPath),
            digest: result.metadata.digest,
            ...abi,
          },
          null,
          2,
        ),
      );
      return 0;
    }
    const result = await buildWasmStep(readFileSync(resolve(input), "utf8"), { filename: input });
    writeFileSync(resolve(outPath), result.bytes);
    const { bytes: _bytes, wat: _wat, ...metadata } = result;
    console.log(JSON.stringify({ output: resolve(outPath), ...metadata }, null, 2));
    return 0;
  }
  if (command === "inspect") {
    const metadata = inspectWasmStep(readFileSync(resolve(input)));
    console.log(JSON.stringify(metadata, null, 2));
    return 0;
  }
  throw new Error(`unknown command ${command}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
