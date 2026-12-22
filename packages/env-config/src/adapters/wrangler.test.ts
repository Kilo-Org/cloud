import { describe, expect, it } from 'vitest';
import {
  parseJsonc,
  readWranglerRawVars,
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
    "PAGES_ACCOUNT_LINKS": [{ "label": "Profile", "href": "https://app.kilo.ai/profile" }],
    "STRAY_BOOL": true,
    "STRAY_OBJ": {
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
    expect(entries.get('PAGES_ACCOUNT_LINKS')).toEqual({
      value: '[{"label":"Profile","href":"https://app.kilo.ai/profile"}]',
      isStringLiteral: false,
    });
    expect(entries.get('STRAY_BOOL')).toEqual({ value: 'true', isStringLiteral: false });
  });

  it('updates managed vars while preserving comments, json deep-equality, and bindings', () => {
    const desired = new Map([
      ['APP_URL', 'https://app.kilo.ai'],
      ['URL_WITH_SLASHES', 'https://uts.kiloapps.io/v2'],
      ['PAGES_ACCOUNT_LINKS', '[{"label":"Profile","href":"https://app.kilo.ai/profile"}]'],
      ['ADDED_VAR', 'enabled'],
    ]);
    const jsonKeys = new Set(['PAGES_ACCOUNT_LINKS']);

    const updated = updateWranglerVars(SAMPLE_WRANGLER, desired, undefined, jsonKeys);

    expect(updated).toContain('// Leading Worker comment with http://example.com');
    expect(updated).toContain('// Keep this comment intact');
    expect(updated).not.toContain('REMOVED_FLAG');
    expect(updated).not.toContain('STRAY_BOOL');
    expect(updated).not.toContain('STRAY_OBJ');
    expect(updated).toContain(
      '"PAGES_ACCOUNT_LINKS": [{ "label": "Profile", "href": "https://app.kilo.ai/profile" }]'
    );

    const parsed = parseJsonc(updated) as {
      vars: Record<string, unknown>;
      durable_objects: unknown;
    };
    expect(parsed.vars.PAGES_ACCOUNT_LINKS).toEqual([
      { label: 'Profile', href: 'https://app.kilo.ai/profile' },
    ]);
    expect(parsed.vars.URL_WITH_SLASHES).toBe('https://uts.kiloapps.io/v2');
    expect(parsed.vars.ADDED_VAR).toBe('enabled');
    expect(parsed.durable_objects).toEqual({
      bindings: [{ name: 'DEMO_DO', class_name: 'DemoDO' }],
    });

    // Reordering object keys/whitespace preserves deep-equal JSON spans untouched.
    const semanticallyEqual = updateWranglerVars(
      updated,
      new Map([
        ...desired,
        ['PAGES_ACCOUNT_LINKS', '[{"href":"https://app.kilo.ai/profile","label":"Profile"}]'],
      ]),
      undefined,
      jsonKeys
    );
    expect(semanticallyEqual).toBe(updated);
  });

  it('writes a new json: true worker var as a native JSON literal and reads it back', () => {
    const source = `{\n  "name": "demo",\n  "vars": {\n    "APP_URL": "https://app.kilo.ai",\n  },\n}\n`;
    const value = '[{"label":"Profile","href":"https://app.kilo.ai/profile"}]';
    const updated = updateWranglerVars(
      source,
      new Map([
        ['APP_URL', 'https://app.kilo.ai'],
        ['PAGES_ACCOUNT_LINKS', value],
      ]),
      undefined,
      new Set(['PAGES_ACCOUNT_LINKS'])
    );
    expect(updated).toContain(`"PAGES_ACCOUNT_LINKS": ${value}`);
    const entries = readWranglerVarEntries(updated);
    expect(entries.get('PAGES_ACCOUNT_LINKS')).toEqual({ value, isStringLiteral: false });
    const parsed = parseJsonc(updated) as { vars: Record<string, unknown> };
    expect(Array.isArray(parsed.vars.PAGES_ACCOUNT_LINKS)).toBe(true);
    expect(parsed.vars.PAGES_ACCOUNT_LINKS).toEqual(JSON.parse(value));

    // A legacy quoted JSON string is normalized back to a native JSON literal.
    const quoted = updateWranglerVars(
      `{\n  "name": "demo",\n  "vars": {\n    "PAGES_ACCOUNT_LINKS": ${JSON.stringify(value)},\n  },\n}\n`,
      new Map([['PAGES_ACCOUNT_LINKS', value]]),
      undefined,
      new Set(['PAGES_ACCOUNT_LINKS'])
    );
    expect(quoted).toContain(`"PAGES_ACCOUNT_LINKS": ${value}`);
    expect(readWranglerVarEntries(quoted).get('PAGES_ACCOUNT_LINKS')).toEqual({
      value,
      isStringLiteral: false,
    });
  });

  it('treats converged JSON string literals as deep-equal', () => {
    const source = `{\n  "name": "demo",\n  "vars": {\n    "GREETING": "hello",\n  },\n}\n`;
    const updated = updateWranglerVars(
      source,
      new Map([['GREETING', '"hello"']]),
      undefined,
      new Set(['GREETING'])
    );
    expect(updated).toBe(source);
    expect(readWranglerRawVars(source).get('GREETING')).toBe('hello');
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

  it('terminates // comments on bare CR so hidden vars are parsed and reconciled', () => {
    const source = [
      '{',
      '  "name": "demo",',
      '  "vars": {',
      '    "KEEP": "keep",',
      '    // hidden stray start\r"STRAY": "injected",\r',
      '    "OVERRIDE": "old",',
      '    // hidden override start\r"OVERRIDE": "injected",\r',
      '    "DUP": "first",',
      '    // hidden duplicate start\r"DUP": "second"\r',
      '  },',
      '  // crlf comment\r',
      '  "main": "src/index.ts"',
      '}',
    ].join('\n');

    const parsed = parseJsonc(source) as { vars: Record<string, unknown>; main: string };
    expect(parsed.main).toBe('src/index.ts');
    expect(parsed.vars.STRAY).toBe('injected');
    expect(parsed.vars.OVERRIDE).toBe('injected');
    expect(parsed.vars.DUP).toBe('second');

    expect(readWranglerVarEntries(source).get('STRAY')).toEqual({
      value: 'injected',
      isStringLiteral: true,
    });
    expect(readWranglerRawVars(source).get('DUP')).toBe('second');
    expect(readWranglerVars(source).get('OVERRIDE')).toBe('injected');

    const desired = new Map([
      ['KEEP', 'keep'],
      ['OVERRIDE', 'managed'],
      ['DUP', 'managed-dup'],
    ]);
    const updated = updateWranglerVars(source, desired);
    expect(updated).toContain('// hidden stray start');
    expect(updated).toContain('// hidden override start');
    expect(updated).toContain('// crlf comment');
    expect(readWranglerVars(updated)).toEqual(desired);
    expect(parseJsonc(updated)).toEqual({
      name: 'demo',
      vars: { KEEP: 'keep', OVERRIDE: 'managed', DUP: 'managed-dup' },
      main: 'src/index.ts',
    });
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

  it('fails closed when duplicate JSONC blocks drift from the manifest without needing an edit', () => {
    const duplicateVars = `{
  "name": "demo",
  "vars": { "APP_URL": "https://app.kilo.ai" },
  "vars": { "APP_URL": "https://drifted.example" },
}
`;
    expect(() =>
      updateWranglerVars(duplicateVars, new Map([['APP_URL', 'https://app.kilo.ai']]))
    ).toThrow(/does not match manifest/);

    const duplicateEnv = `{
  "name": "demo",
  "env": { "local": { "vars": { "MODE": "local" } } },
  "env": { "local": { "vars": { "MODE": "drifted" } } },
}
`;
    expect(() => updateWranglerVars(duplicateEnv, new Map([['MODE', 'local']]), 'local')).toThrow(
      /does not match manifest/
    );
  });
});
