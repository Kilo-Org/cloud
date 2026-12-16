import { describe, expect, it } from 'vitest';
import {
  parseJsonc,
  readWranglerVarEntries,
  readWranglerVars,
  updateWranglerVars,
} from './wrangler';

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
    // Manual JSON boolean & object must keep exact types during unrelated syncs
    "MANUAL_BOOL": true,
    "MANUAL_OBJ": {
      // nested comment
      "enabled": true,
    },
  },
  "durable_objects": {
    "bindings": [{ "name": "DEMO_DO", "class_name": "DemoDO" }],
  },
}
`;

describe('wrangler JSONC adapter', () => {
  it('reads vars and detects non-string binding types', () => {
    const entries = readWranglerVarEntries(SAMPLE_WRANGLER);
    expect(entries.get('APP_URL')).toEqual({ value: 'https://app.kilo.ai', isStringLiteral: true });
    expect(entries.get('MANUAL_BOOL')).toEqual({ value: 'true', isStringLiteral: false });
  });

  it('updates managed vars while preserving comments, manual non-string JSON types, and bindings', () => {
    const desired = new Map([
      ['APP_URL', 'https://app.kilo.ai'],
      ['URL_WITH_SLASHES', 'https://uts.kiloapps.io/v2'],
      ['ADDED_VAR', 'enabled'],
    ]);
    const manual = new Set(['MANUAL_BOOL', 'MANUAL_OBJ']);

    const updated = updateWranglerVars(SAMPLE_WRANGLER, desired, undefined, manual);

    expect(updated).toContain('// Leading Worker comment with http://example.com');
    expect(updated).toContain('// Keep this comment intact');
    expect(updated).toContain('// nested comment');
    expect(updated).not.toContain('REMOVED_FLAG');

    const parsed = parseJsonc(updated) as {
      vars: Record<string, unknown>;
      durable_objects: unknown;
    };
    expect(parsed.vars.MANUAL_BOOL).toBe(true);
    expect(parsed.vars.MANUAL_OBJ).toEqual({ enabled: true });
    expect(parsed.vars.URL_WITH_SLASHES).toBe('https://uts.kiloapps.io/v2');
    expect(parsed.vars.ADDED_VAR).toBe('enabled');
    expect(parsed.durable_objects).toEqual({
      bindings: [{ name: 'DEMO_DO', class_name: 'DemoDO' }],
    });
  });

  it('supports UTF-8 BOM and compact single-line JSONC objects (both missing and existing vars blocks)', () => {
    const compact = '\uFEFF{"name":"compact-worker","env":{"local":{"name":"compact-local"}}}';
    const withTop = updateWranglerVars(compact, new Map([['FOO', 'bar']]));
    expect(readWranglerVars(withTop)).toEqual(new Map([['FOO', 'bar']]));

    // Adding a second key to an existing compact vars block without trailing comma must stay valid JSONC.
    const withAdded = updateWranglerVars(
      withTop,
      new Map([
        ['FOO', 'bar'],
        ['SECOND', 'baz'],
      ])
    );
    expect(readWranglerVars(withAdded)).toEqual(
      new Map([
        ['FOO', 'bar'],
        ['SECOND', 'baz'],
      ])
    );

    const withLocal = updateWranglerVars(withAdded, new Map([['MODE', 'dev']]), 'local');
    expect(readWranglerVars(withLocal, 'local')).toEqual(new Map([['MODE', 'dev']]));
  });

  it('rejects malformed JSONC with leading/stray commas like {,}', () => {
    expect(() => parseJsonc('{"name":"bad","vars":{,}}')).toThrow();
    expect(() => parseJsonc('{"name":"bad","arr":[,]}')).toThrow();
  });

  it('rejects reading a missing named Wrangler environment while allowing an existing env without vars', () => {
    const src = '{"name":"demo","env":{"local":{"name":"demo-local"}}}';
    expect(readWranglerVars(src, 'local')).toEqual(new Map());
    expect(() => readWranglerVars(src, 'missing')).toThrow(/does not define env\.missing/);
    expect(() => readWranglerVars(src, '__proto__')).toThrow(/does not define env\.__proto__/);
  });
});
