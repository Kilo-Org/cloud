import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fixPgCjsDependencies } from '../pg-cjs-dependencies';

// Resolve through the `pg` entry so the importer sees pg's dependencies under pnpm's store.
const importer = createRequire(import.meta.url).resolve('pg');
const plugin = fixPgCjsDependencies();

describe('fixPgCjsDependencies', () => {
  it('is a pre plugin named fix-pg-cjs-dependencies', () => {
    expect(plugin.name).toBe('fix-pg-cjs-dependencies');
    expect(plugin.enforce).toBe('pre');
  });

  it('resolves each pg dependency to an existing CommonJS build', () => {
    const pgRequire = createRequire(importer);

    const protocol = plugin.resolveId('pg-protocol', importer);
    expect(protocol).toBe(pgRequire.resolve('pg-protocol/dist/index.js'));
    expect(existsSync(protocol!)).toBe(true);

    const pool = plugin.resolveId('pg-pool', importer);
    expect(pool).toBe(pgRequire.resolve('pg-pool'));
    expect(existsSync(pool!)).toBe(true);

    const cloudflare = plugin.resolveId('pg-cloudflare', importer);
    const expectedCloudflare = join(
      dirname(pgRequire.resolve('pg-cloudflare/package.json')),
      'dist/index.js'
    );
    expect(cloudflare).toBe(expectedCloudflare);
    expect(existsSync(cloudflare!)).toBe(true);
    expect(cloudflare).not.toContain(`${sep}workerd${sep}`);
  });

  it('ignores unrelated specifiers and missing importers', () => {
    expect(plugin.resolveId('pg', importer)).toBeUndefined();
    expect(plugin.resolveId('some-other-package', importer)).toBeUndefined();
    expect(plugin.resolveId('pg-protocol', undefined)).toBeUndefined();
    expect(plugin.resolveId('pg-pool', undefined)).toBeUndefined();
    expect(plugin.resolveId('pg-cloudflare', undefined)).toBeUndefined();
  });
});
