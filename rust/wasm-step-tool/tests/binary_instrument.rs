use blockies_wasm_step_tool::{instrument_wasm, run};
use wasm_encoder::{
    BlockType, CodeSection, ExportKind, ExportSection, FuncType, Function, FunctionSection,
    ImportSection, Instruction, Module, TypeSection, ValType,
};

fn module_with_loop(with_fuel: bool) -> Vec<u8> {
    let mut module = Module::new();
    let mut types = TypeSection::new();
    types.ty().func_type(&FuncType::new(
        [ValType::I32, ValType::I32],
        [ValType::I32],
    ));
    types.ty().func_type(&FuncType::new([ValType::I32], []));
    module.section(&types);
    let mut imports = ImportSection::new();
    imports.import(
        "env",
        "memory",
        wasm_encoder::MemoryType {
            minimum: 1,
            maximum: Some(16),
            memory64: false,
            shared: false,
            page_size_log2: None,
        },
    );
    if with_fuel {
        imports.import("env", "fuel", wasm_encoder::EntityType::Function(1));
    }
    module.section(&imports);
    let mut funcs = FunctionSection::new();
    funcs.function(0);
    module.section(&funcs);
    let mut exports = ExportSection::new();
    exports.export("step", ExportKind::Func, if with_fuel { 1 } else { 0 });
    module.section(&exports);
    let mut code = CodeSection::new();
    let mut f = Function::new([(1, ValType::I32)]);
    f.instruction(&Instruction::Loop(BlockType::Empty));
    f.instruction(&Instruction::LocalGet(0));
    f.instruction(&Instruction::I32Const(1));
    f.instruction(&Instruction::I32Add);
    f.instruction(&Instruction::LocalSet(0));
    f.instruction(&Instruction::LocalGet(0));
    f.instruction(&Instruction::I32Const(100_000));
    f.instruction(&Instruction::I32LtU);
    f.instruction(&Instruction::BrIf(0));
    f.instruction(&Instruction::End);
    f.instruction(&Instruction::I32Const(0));
    f.instruction(&Instruction::End);
    code.function(&f);
    module.section(&code);
    module.finish()
}

#[test]
fn instruments_a_compiled_module_and_validates() {
    let original = module_with_loop(false);
    wasmparser::Validator::new().validate_all(&original).expect("original valid");
    let instrumented = instrument_wasm(&original).expect("instrument");
    assert!(instrumented.len() > original.len());
    wasmparser::Validator::new()
        .validate_all(&instrumented)
        .expect("valid wasm");
}

#[test]
fn instruments_module_that_already_imports_fuel() {
    let original = module_with_loop(true);
    let instrumented = instrument_wasm(&original).expect("instrument");
    wasmparser::Validator::new()
        .validate_all(&instrumented)
        .expect("valid wasm");
}

#[test]
fn inspect_reports_step_and_fuel() {
    let bytes = instrument_wasm(&module_with_loop(false)).unwrap();
    let tmp = std::env::temp_dir().join(format!("blockies-step-{}.wasm", std::process::id()));
    std::fs::write(&tmp, &bytes).unwrap();
    let metadata = run(&["inspect".into(), tmp.to_string_lossy().into()]).unwrap();
    assert!(metadata.contains("\"hasFuelImport\":true"));
    assert!(metadata.contains("\"hasStepExport\":true"));
    assert!(metadata.contains("sha256:"));
    let _ = std::fs::remove_file(tmp);
}

#[test]
fn rejects_missing_memory_forbidden_and_bad_fuel_imports() {
    // Forbidden function import.
    let mut module = Module::new();
    let mut types = TypeSection::new();
    types.ty().func_type(&FuncType::new([], []));
    module.section(&types);
    let mut imports = ImportSection::new();
    imports.import("env", "now", wasm_encoder::EntityType::Function(0));
    module.section(&imports);
    let bytes = module.finish();
    assert!(instrument_wasm(&bytes).unwrap_err().contains("forbidden"));

    // Missing env.memory import.
    let mut module = Module::new();
    let mut types = TypeSection::new();
    types.ty().func_type(&FuncType::new(
        [ValType::I32, ValType::I32],
        [ValType::I32],
    ));
    module.section(&types);
    let mut funcs = FunctionSection::new();
    funcs.function(0);
    module.section(&funcs);
    let mut exports = ExportSection::new();
    exports.export("step", ExportKind::Func, 0);
    module.section(&exports);
    let mut code = CodeSection::new();
    let mut f = Function::new([]);
    f.instruction(&Instruction::I32Const(0));
    f.instruction(&Instruction::End);
    code.function(&f);
    module.section(&code);
    let bytes = module.finish();
    assert!(instrument_wasm(&bytes).unwrap_err().contains("env.memory"));

    // env.fuel with the wrong signature is rejected.
    let mut module = Module::new();
    let mut types = TypeSection::new();
    types.ty().func_type(&FuncType::new([], []));
    types.ty().func_type(&FuncType::new(
        [ValType::I32, ValType::I32],
        [ValType::I32],
    ));
    module.section(&types);
    let mut imports = ImportSection::new();
    imports.import(
        "env",
        "memory",
        wasm_encoder::MemoryType {
            minimum: 1,
            maximum: Some(16),
            memory64: false,
            shared: false,
            page_size_log2: None,
        },
    );
    imports.import("env", "fuel", wasm_encoder::EntityType::Function(0));
    module.section(&imports);
    let mut funcs = FunctionSection::new();
    funcs.function(1);
    module.section(&funcs);
    let mut exports = ExportSection::new();
    exports.export("step", ExportKind::Func, 1);
    module.section(&exports);
    let mut code = CodeSection::new();
    let mut f = Function::new([]);
    f.instruction(&Instruction::I32Const(0));
    f.instruction(&Instruction::End);
    code.function(&f);
    module.section(&code);
    let bytes = module.finish();
    assert!(instrument_wasm(&bytes).unwrap_err().contains("env.fuel"));
}
