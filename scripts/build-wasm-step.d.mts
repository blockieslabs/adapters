export interface WasmImport {
  module: string;
  name: string;
  kind: string;
}
export interface WasmExport {
  name: string;
  kind: string;
}
export interface WasmStepBuildResult {
  bytes: Uint8Array;
  wat: string;
  digest: string;
  imports: WasmImport[];
  exports: WasmExport[];
}
export interface WasmStepMetadata {
  digest: string;
  imports: WasmImport[];
  exports: WasmExport[];
}
export function instrumentWat(wat: string): { wat: string; fuelName: string };
export function buildWasmStep(
  wat: string,
  options?: { exportName?: string; filename?: string; instrument?: boolean },
): Promise<WasmStepBuildResult>;
export function inspectWasmStep(bytes: Uint8Array, exportName?: string): WasmStepMetadata;
