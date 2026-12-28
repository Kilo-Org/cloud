import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';
import {
  COMPATIBILITY_DATE,
  COMPATIBILITY_FLAGS,
  DURABLE_OBJECT_BINDINGS,
  DURABLE_OBJECT_MIGRATIONS,
  MODULE_RULES,
} from '../../src/wrangler-topology';

// Resolves the effective config Wrangler deploys rather than the raw file.
const config = fileURLToPath(new URL('../../wrangler.jsonc', import.meta.url).href);
const testConfig = fileURLToPath(new URL('../../wrangler.test.jsonc', import.meta.url).href);

describe('scim-sync wrangler.jsonc', () => {
  it('gives the unauthenticated status route no HTTP ingress', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('cloudflare-scim-sync');
    expect(production.workers_dev).toBe(false);
    expect(production.preview_urls).toBe(false);
    expect(production.route).toBeUndefined();
    expect(production.routes ?? []).toEqual([]);
  });
});

describe('scim-sync wrangler topology parity', () => {
  const production = unstable_readConfig({ config });
  const test = unstable_readConfig({ config: testConfig });

  it('matches the canonical topology in both configs', () => {
    for (const resolved of [production, test]) {
      expect(resolved.durable_objects?.bindings).toEqual(DURABLE_OBJECT_BINDINGS);
      expect(resolved.migrations).toEqual(DURABLE_OBJECT_MIGRATIONS);
      expect(resolved.compatibility_date).toBe(COMPATIBILITY_DATE);
      expect(resolved.compatibility_flags).toEqual(COMPATIBILITY_FLAGS);
      expect(resolved.rules).toEqual(MODULE_RULES);
    }
  });

  it('keeps production and test configs in parity', () => {
    expect(test.durable_objects?.bindings).toEqual(production.durable_objects?.bindings);
    expect(test.migrations).toEqual(production.migrations);
    expect(test.compatibility_date).toBe(production.compatibility_date);
    expect(test.compatibility_flags).toEqual(production.compatibility_flags);
    expect(test.rules).toEqual(production.rules);
    expect(test.main).toBe(production.main);
    expect(test.name).toBe('cloudflare-scim-sync-test');
  });

  it('migrates exactly the classes exposed through bindings', () => {
    const migrated = DURABLE_OBJECT_MIGRATIONS.flatMap(
      migration => migration.new_sqlite_classes ?? []
    );
    const bound = DURABLE_OBJECT_BINDINGS.map(binding => binding.class_name);

    expect([...migrated].sort()).toEqual([...bound].sort());
  });
});
