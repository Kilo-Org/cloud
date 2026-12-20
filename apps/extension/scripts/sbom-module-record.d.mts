export const SBOM_MODULES_DIR_ENV: 'KILO_EXTENSION_SBOM_MODULES_DIR';

export type ModuleRecord = {
  id: string;
  bytes: number;
};

export type AssetRecord = {
  file: string;
  bytes: number;
};

export type SbomModuleRecord = {
  modules: ModuleRecord[];
  assets: AssetRecord[];
};

export function decodeModuleRecord(file: string, parsed: unknown): SbomModuleRecord;

export function serializeModuleRecord(record: unknown): string;
