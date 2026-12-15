import { describe, expect, it } from 'vitest';
import { parseJsonc, readWranglerVars, updateWranglerVars } from './wrangler';

const SAMPLE_WRANGLER = `{
  "$schema": "node_modules/wrangler/config-schema.json",
  // Leading Worker comment with http://example.com
  "name": "demo-worker",
  "main": "src/index.ts",
  "compatibility_date": "2026-06-10",
  "vars": {
    // Keep this comment intact
    "APP_URL": "https://app.kilo.ai",
    /* Block comment too */
    "REMOVED_FLAG": "legacy",
    "URL_WITH_SLASHES": "https://uts.kiloapps.io//v1",
  },
  "durable_objects": {
    "bindings": [{ "name": "DEMO_DO", "class_name": "DemoDO" }],
  },
}
`;

describe('wrangler JSONC adapter', () => {
  it('reads vars from JSONC containing comments, trailing commas, and URLs with slashes', () => {
    const vars = readWranglerVars(SAMPLE_WRANGLER);
    expect(vars).toEqual(
      new Map([
        ['APP_URL', 'https://app.kilo.ai'],
        ['REMOVED_FLAG', 'legacy'],
        ['URL_WITH_SLASHES', 'https://uts.kiloapps.io//v1'],
      ])
    );
  });

  it('updates, adds, and deletes vars while preserving all comments and non-vars bindings', () => {
    const desired = new Map([
      ['APP_URL', 'https://app.kilo.ai'],
      ['URL_WITH_SLASHES', 'https://uts.kiloapps.io/v2'],
      ['ADDED_VAR', 'enabled'],
    ]);

    const updated = updateWranglerVars(SAMPLE_WRANGLER, desired);

    expect(updated).toContain('// Leading Worker comment with http://example.com');
    expect(updated).toContain('// Keep this comment intact');
    expect(updated).toContain('/* Block comment too */');
    expect(updated).not.toContain('REMOVED_FLAG');
    expect(readWranglerVars(updated)).toEqual(desired);

    const parsed = parseJsonc(updated) as Record<string, unknown>;
    expect(parsed.durable_objects).toEqual({
      bindings: [{ name: 'DEMO_DO', class_name: 'DemoDO' }],
    });
  });

  it('returns the exact original string when vars are already in sync', () => {
    const current = readWranglerVars(SAMPLE_WRANGLER);
    expect(updateWranglerVars(SAMPLE_WRANGLER, current)).toBe(SAMPLE_WRANGLER);
  });

  it('inserts a vars block when absent and supports named env.<name>.vars', () => {
    const minimal = `{
  "name": "no-vars",
  "env": {
    "local": {
      "name": "no-vars-local"
    }
  }
}
`;
    const withTopVars = updateWranglerVars(minimal, new Map([['FOO', 'bar']]));
    expect(readWranglerVars(withTopVars)).toEqual(new Map([['FOO', 'bar']]));

    const withLocalVars = updateWranglerVars(withTopVars, new Map([['MODE', 'dev']]), 'local');
    expect(readWranglerVars(withLocalVars, 'local')).toEqual(new Map([['MODE', 'dev']]));
    expect(readWranglerVars(withLocalVars)).toEqual(new Map([['FOO', 'bar']]));
  });
});
