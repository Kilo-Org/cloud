import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolvePgCjsDependency } from '../helpers/pg-cjs-plugin.js';

// Resolve through `@kilocode/db`, which declares `pg` directly. Under pnpm's
// isolated linker the pg dependencies only link inside pg's own graph, not
// beside this test file.
const importer = createRequire(import.meta.resolve('@kilocode/db/client')).resolve('pg');

describe('resolvePgCjsDependency', () => {
  it('resolves pg-protocol to its CJS entry', () => {
    const resolved = resolvePgCjsDependency('pg-protocol', importer);
    expect(resolved).toBeDefined();
    expect(resolved!.endsWith(join('pg-protocol', 'dist', 'index.js'))).toBe(true);
    expect(existsSync(resolved!)).toBe(true);
  });

  it('resolves pg-pool through the importer require graph', () => {
    const resolved = resolvePgCjsDependency('pg-pool', importer);
    expect(resolved).toBeDefined();
    expect(existsSync(resolved!)).toBe(true);
  });

  it('resolves pg-cloudflare to its CJS dist entry beside package.json', () => {
    const resolved = resolvePgCjsDependency('pg-cloudflare', importer);
    expect(resolved).toBeDefined();
    const expected = join(
      dirname(createRequire(importer).resolve('pg-cloudflare/package.json')),
      'dist/index.js'
    );
    expect(resolved).toBe(expected);
    expect(existsSync(resolved!)).toBe(true);
  });

  it('returns undefined without an importer', () => {
    expect(resolvePgCjsDependency('pg-protocol')).toBeUndefined();
    expect(resolvePgCjsDependency('pg-cloudflare')).toBeUndefined();
  });

  it('returns undefined for unrelated specifiers', () => {
    expect(resolvePgCjsDependency('pg', importer)).toBeUndefined();
    expect(resolvePgCjsDependency('./local.js', importer)).toBeUndefined();
  });

  it('ignores unrelated specifiers even when the importer is virtual', () => {
    expect(resolvePgCjsDependency('pg', '\0virtual:entry')).toBeUndefined();
    expect(resolvePgCjsDependency('cloudflare:workers', '\0virtual:entry')).toBeUndefined();
  });
});
