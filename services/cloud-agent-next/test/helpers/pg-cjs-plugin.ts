import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Plugin } from 'vitest/config';

/**
 * Resolve PostgreSQL dependencies to their CommonJS builds for the Workers
 * Vitest graphs. Shared by every Worker test config so their resolution cannot
 * drift apart.
 */
export function resolvePgCjsDependency(source: string, importer?: string): string | undefined {
  if (source !== 'pg-protocol' && source !== 'pg-pool' && source !== 'pg-cloudflare') {
    return undefined;
  }
  if (importer === undefined) return undefined;
  const require = createRequire(importer);
  if (source === 'pg-protocol') return require.resolve('pg-protocol/dist/index.js');
  if (source === 'pg-pool') return require.resolve(source);
  // The package's workerd export condition maps `require` to a CJS file that
  // the CJS shim cannot resolve through `exports`. Resolve the package root
  // (its ./package.json is exported) and hand the shim the real CJS file.
  const packageJson = require.resolve('pg-cloudflare/package.json');
  return join(dirname(packageJson), 'dist/index.js');
}

export function pgCjsDependenciesPlugin(): Plugin {
  return {
    name: 'fix-pg-cjs-dependencies',
    enforce: 'pre',
    resolveId(source: string, importer?: string) {
      return resolvePgCjsDependency(source, importer);
    },
  };
}
