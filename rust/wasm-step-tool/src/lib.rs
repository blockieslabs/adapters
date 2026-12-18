//! Binary fuel instrumentation for Blockies WASM step modules.
//!
//! Adds an imported `env.fuel(i32)` function when missing, shifts defined function indices,
//! injects `call $fuel(1)` at every function entry and loop head, and validates the ABI
//! (only `env.memory` and `env.fuel` imports; exported `step` function).

use std::convert::Infallible;

use wasm_encoder::reencode::{utils, Error as ReencodeError, Reencode};
use wasm_encoder::{
    CodeSection, EntityType, FuncType, ImportSection, Instruction, Module, TypeSection,
    ValType,
};
use wasmparser::{
    FuncType as ParserFuncType, FunctionBody, ImportSectionReader, Operator, Parser, Payload,
    TypeRef, TypeSectionReader, ValType as ParserValType,
};

struct FuelReencoder {
    fuel_index: u32,
    fuel_type_index: u32,
    insert_at: Option<u32>,
    append_fuel_type: bool,
}

impl Reencode for FuelReencoder {
    type Error = Infallible;

    fn function_index(&mut self, func: u32) -> Result<u32, ReencodeError<Infallible>> {
        Ok(match self.insert_at {
            Some(at) if func >= at => func + 1,
            _ => func,
        })
    }

    fn parse_type_section(
        &mut self,
        types: &mut TypeSection,
        section: TypeSectionReader<'_>,
    ) -> Result<(), ReencodeError<Infallible>> {
        utils::parse_type_section(self, types, section)?;
        if self.append_fuel_type {
            self.fuel_type_index = types.len();
            let fuel_ty = FuncType::new([ValType::I32], []);
            types.ty().func_type(&fuel_ty);
        }
        Ok(())
    }

    fn parse_import_section(
        &mut self,
        imports: &mut ImportSection,
        section: ImportSectionReader<'_>,
    ) -> Result<(), ReencodeError<Infallible>> {
        utils::parse_import_section(self, imports, section)?;
        if self.append_fuel_type {
            imports.import(
                "env",
                "fuel",
                EntityType::Function(self.fuel_type_index),
            );
        }
        Ok(())
    }

    fn parse_function_body(
        &mut self,
        code: &mut CodeSection,
        body: FunctionBody<'_>,
    ) -> Result<(), ReencodeError<Infallible>> {
        let mut function = self.new_function_with_parsed_locals(&body)?;
        function.instruction(&Instruction::I32Const(1));
        function.instruction(&Instruction::Call(self.fuel_index));
        let mut reader = body.get_operators_reader()?;
        while !reader.eof() {
            let op = reader.read()?;
            let is_loop = matches!(op, Operator::Loop { .. });
            let instruction = <Self as Reencode>::instruction(self, op)?;
            function.instruction(&instruction);
            if is_loop {
                function.instruction(&Instruction::I32Const(1));
                function.instruction(&Instruction::Call(self.fuel_index));
            }
        }
        code.function(&function);
        Ok(())
    }
}

#[derive(Debug)]
struct Scan {
    imported_functions: u32,
    fuel_index: Option<u32>,
    fuel_import_type: Option<u32>,
    func_types: Vec<ParserFuncType>,
    type_count: u32,
    has_memory: bool,
    has_step_export: bool,
}

fn scan(data: &[u8]) -> Result<Scan, String> {
    let mut out = Scan {
        imported_functions: 0,
        fuel_index: None,
        fuel_import_type: None,
        func_types: Vec::new(),
        type_count: 0,
        has_memory: false,
        has_step_export: false,
    };
    let mut saw_memory = false;
    for payload in Parser::new(0).parse_all(data) {
        match payload.map_err(|e| format!("invalid wasm: {e}"))? {
            Payload::TypeSection(reader) => {
                for ty in reader.into_iter_err_on_gc_types() {
                    out.func_types
                        .push(ty.map_err(|e| format!("invalid type: {e}"))?);
                }
                out.type_count = out.func_types.len() as u32;
            }
            Payload::ImportSection(reader) => {
                for item in reader.into_imports() {
                    let import = item.map_err(|e| format!("invalid import: {e}"))?;
                    match import.ty {
                        TypeRef::Func(type_index) => {
                            if import.module != "env" || import.name != "fuel" {
                                return Err(format!(
                                    "forbidden WASM import {}.{} (function)",
                                    import.module, import.name
                                ));
                            }
                            if out.fuel_index.is_some() {
                                return Err("duplicate env.fuel import".into());
                            }
                            out.fuel_index = Some(out.imported_functions);
                            out.fuel_import_type = Some(type_index);
                            out.imported_functions += 1;
                        }
                        TypeRef::Memory(_) => {
                            if import.module != "env" || import.name != "memory" {
                                return Err(format!(
                                    "forbidden WASM import {}.{} (memory)",
                                    import.module, import.name
                                ));
                            }
                            if saw_memory {
                                return Err("duplicate env.memory import".into());
                            }
                            saw_memory = true;
                            out.has_memory = true;
                        }
                        other => {
                            return Err(format!(
                                "forbidden WASM import {}.{} ({other:?})",
                                import.module, import.name
                            ));
                        }
                    }
                }
            }
            Payload::ExportSection(reader) => {
                for export in reader {
                    let export = export.map_err(|e| format!("invalid export: {e}"))?;
                    if export.name == "step" && matches!(export.kind, wasmparser::ExternalKind::Func) {
                        out.has_step_export = true;
                    }
                }
            }
            _ => {}
        }
    }
    if let Some(type_index) = out.fuel_import_type {
        let ty = out
            .func_types
            .get(type_index as usize)
            .ok_or_else(|| format!("env.fuel references unknown type {type_index}"))?;
        let params_ok = ty.params() == [ParserValType::I32];
        let results_ok = ty.results().is_empty();
        if !params_ok || !results_ok {
            return Err("env.fuel import must have type (i32) -> ()".into());
        }
    }
    Ok(out)
}

/// Instrument a compiled WASM step module with deterministic fuel calls.
pub fn instrument_wasm(data: &[u8]) -> Result<Vec<u8>, String> {
    let info = scan(data)?;
    if !info.has_memory {
        return Err("WASM step module must import memory from env (env.memory)".into());
    }
    if !info.has_step_export {
        return Err("WASM step module must export function step".into());
    }
    let (fuel_index, insert_at, append_fuel_type) = match info.fuel_index {
        Some(index) => (index, None, false),
        None => (
            info.imported_functions,
            Some(info.imported_functions),
            true,
        ),
    };
    let mut module = Module::new();
    let reencoder = FuelReencoder {
        fuel_index,
        fuel_type_index: info.type_count,
        insert_at,
        append_fuel_type,
    };
    let mut reencoder = reencoder;
    reencoder
        .parse_core_module(&mut module, Parser::new(0), data)
        .map_err(|error| format!("wasm reencode failed: {error}"))?;
    let bytes = module.finish();
    wasmparser::Validator::new()
        .validate_all(&bytes)
        .map_err(|error| format!("instrumented wasm invalid: {error}"))?;
    Ok(bytes)
}

/// Validate a module without rewriting it and return deterministic metadata.
pub fn inspect_wasm(data: &[u8]) -> Result<String, String> {
    let info = scan(data)?;
    if !info.has_memory {
        return Err("missing env.memory import".into());
    }
    if !info.has_step_export {
        return Err("missing exported function step".into());
    }
    wasmparser::Validator::new()
        .validate_all(data)
        .map_err(|error| format!("invalid wasm: {error}"))?;
    obj_to_json(&info, data)
}

fn sha256_hex(data: &[u8]) -> String {
    // Minimal SHA-256 so the tool has no extra dependency for metadata output.
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut message = data.to_vec();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in message.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in w.iter_mut().take(16).enumerate() {
            let b = &chunk[i * 4..i * 4 + 4];
            *word = u32::from_be_bytes([b[0], b[1], b[2], b[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let mut a = h[0];
        let mut b = h[1];
        let mut c = h[2];
        let mut d = h[3];
        let mut e = h[4];
        let mut f = h[5];
        let mut g = h[6];
        let mut hh = h[7];
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    let mut out = String::new();
    for word in h {
        out.push_str(&format!("{word:08x}"));
    }
    out
}

fn obj_to_json(info: &Scan, data: &[u8]) -> Result<String, String> {
    let digest = format!("sha256:{}", sha256_hex(data));
    Ok(format!(
        "{{\"digest\":\"{digest}\",\"abi\":1,\"hasFuelImport\":{},\"hasMemoryImport\":{},\"hasStepExport\":{}}}",
        info.fuel_index.is_some(),
        info.has_memory,
        info.has_step_export
    ))
}

/// CLI entry point shared by main and tests.
pub fn run(args: &[String]) -> Result<String, String> {
    match args {
        [command, input, rest @ ..] if command == "build" => {
            let output = if rest.len() >= 2 && rest[0] == "-o" {
                rest[1].clone()
            } else {
                input.trim_end_matches(".wasm").to_owned() + ".instrumented.wasm"
            };
            let data = std::fs::read(input).map_err(|e| format!("read {input}: {e}"))?;
            let out = instrument_wasm(&data)?;
            std::fs::write(&output, &out).map_err(|e| format!("write {output}: {e}"))?;
            let info = scan(&out)?;
            let metadata = obj_to_json(&info, &out)?;
            Ok(format!(
                "{{\"output\":\"{output}\",{}}}",
                metadata.trim_start_matches('{').trim_end_matches('}')
            ))
        }
        [command, input] if command == "inspect" => {
            let data = std::fs::read(input).map_err(|e| format!("read {input}: {e}"))?;
            inspect_wasm(&data)
        }
        _ => Err("usage: blockies-wasm-step-rs build <input.wasm> [-o output.wasm] | inspect <module.wasm>".into()),
    }
}
