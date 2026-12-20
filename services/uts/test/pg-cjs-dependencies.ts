import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/**
 * Load the CommonJS builds of `pg-protocol`, `pg-pool` and `pg-cloudflare`, which the
 * Worker code reaches through `pg`.
 *
 * - `pg-protocol` and `pg-pool`: their ESM entry points are `.js` files in packages without
 *   `"type": "module"`, which the Workers pool parses as CommonJS.
 * - `pg-cloudflare`: `pg` requires it when it opens a socket. The pool resolves that require to
 *   the package's `workerd` import entry, an ES module without a default export, and a CommonJS
 *   require of it gives `undefined`, so no `pg` client could connect. The package's `exports`
 *   hides its CommonJS build, so the path comes from the package directory.
 *
 * Resolve from the importing module so pnpm's virtual store is honored under filtered installs.
 */
export function fixPgCjsDependencies() {
  return {
    name: 'fix-pg-cjs-dependencies',
    enforce: 'pre' as const,
    resolveId(source: string, importer?: string) {
      if (importer === undefined) return undefined;
      if (source === 'pg-protocol') {
        return createRequire(importer).resolve('pg-protocol/dist/index.js');
      }
      if (source === 'pg-pool') return createRequire(importer).resolve(source);
      if (source === 'pg-cloudflare') {
        const manifest = createRequire(importer).resolve('pg-cloudflare/package.json');
        return join(dirname(manifest), 'dist/index.js');
      }
      return undefined;
    },
  };
}
