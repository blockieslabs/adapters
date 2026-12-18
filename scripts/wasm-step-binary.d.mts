export interface BinaryInstrumentMetadata {
  digest: string;
  abi: number;
  hasFuelImport: boolean;
  hasMemoryImport: boolean;
  hasStepExport: boolean;
}
export function instrumentWasmBinary(bytes: Uint8Array): {
  bytes: Uint8Array;
  metadata: BinaryInstrumentMetadata;
};
export function inspectWasmBinary(bytes: Uint8Array): BinaryInstrumentMetadata;
