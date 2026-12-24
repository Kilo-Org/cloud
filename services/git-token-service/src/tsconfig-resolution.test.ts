import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

type PackageManifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

type TsConfig = {
  compilerOptions?: {
    paths?: Record<string, string[]>;
  };
};

function matchesPathAlias(packageName: string, pattern: string): boolean {
  const star = pattern.indexOf('*');
  if (star < 0) return pattern === packageName || pattern.startsWith(`${packageName}/`);
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  return (
    (packageName.startsWith(prefix) && packageName.endsWith(suffix)) ||
    prefix.startsWith(`${packageName}/`)
  );
}

describe('workspace tsconfig resolution', () => {
  it('relies on workspace package exports instead of tsconfig paths overrides for workspace dependencies', () => {
    const serviceDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const manifest = JSON.parse(
      readFileSync(resolve(serviceDir, 'package.json'), 'utf8')
    ) as PackageManifest;
    const tsconfig = JSON.parse(
      readFileSync(resolve(serviceDir, 'tsconfig.json'), 'utf8')
    ) as TsConfig;

    const workspaceDeps = Object.entries({
      ...manifest.dependencies,
      ...manifest.devDependencies,
    })
      .filter(([, version]) => version.startsWith('workspace:'))
      .map(([name]) => name);

    const pathKeys = Object.keys(tsconfig.compilerOptions?.paths ?? {});
    const shadowedDeps = workspaceDeps.filter(dep =>
      pathKeys.some(pattern => matchesPathAlias(dep, pattern))
    );

    expect(workspaceDeps).toContain('@kilocode/sts-contracts');
    expect(shadowedDeps).toEqual([]);
  });
});
