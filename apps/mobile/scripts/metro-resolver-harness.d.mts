export type MetroPlatform = 'ios' | 'android';

export type Resolution = { type: 'sourceFile'; filePath: string } | { type: 'empty' };

export type MetroConfig = {
  resolver: Record<string, unknown>;
  projectRoot: string;
};

export const appDir: string;
export const appRequire: NodeJS.Require;
export const config: MetroConfig;

export function readPackageJson(packageJsonPath: string): Record<string, unknown> | null;

export function resolveFrom(
  originModulePath: string,
  specifier: string,
  platform: MetroPlatform
): Resolution;
