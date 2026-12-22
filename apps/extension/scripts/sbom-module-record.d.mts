// eslint-disable-next-line init-declarations -- Ambient declaration cannot carry an initializer.
export const SBOM_MODULES_DIR_ENV: 'KILO_EXTENSION_SBOM_MODULES_DIR';

// eslint-disable-next-line typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type
export type ModuleRecord = {
  id: string;
  bytes: number;
};

// eslint-disable-next-line typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type
export type AssetRecord = {
  file: string;
  bytes: number;
};

// eslint-disable-next-line typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type
export type SbomModuleRecord = {
  modules: ModuleRecord[];
  assets: AssetRecord[];
};

export function decodeModuleRecord(file: string, parsed: unknown): SbomModuleRecord;

export function serializeModuleRecord(record: unknown): string;
