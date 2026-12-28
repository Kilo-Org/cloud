import { readdirSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The CI migration gate (test/migration-gate.sh) runs only when one of its
// inputs under migrations/, drizzle/ or scripts/ changes (the
// `uts_migration_gate` path filter in scripts/ci/ci-path-filters.json). A new
// top-level directory here could hold files the gate must read without any
// covered path changing, so adding one must fail until that filter is
// reviewed. This suite runs in the uts-postgres identity-store rows, which
// the `uts` path filter selects for every change under services/uts — the
// guard runs on the change it guards, not on a later unrelated one.
describe('services/uts top-level directories', () => {
  it('matches the set the migration gate filter was reviewed against', () => {
    const root = new URL('../../', import.meta.url);
    const dirs = readdirSync(root)
      // Generated trees (installed dependencies, tool state) are not sources.
      .filter(name => name !== 'node_modules' && !name.startsWith('.'))
      .filter(name => statSync(new URL(name, root)).isDirectory())
      .sort();
    expect(dirs).toEqual(['drizzle', 'migrations', 'scripts', 'src', 'test']);
  });
});
