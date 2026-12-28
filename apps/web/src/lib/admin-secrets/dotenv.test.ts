import { createRequire } from 'node:module';
import { parse } from 'dotenv';
import { afterEach, describe, expect, it } from '@jest/globals';
import { buildDotenvExport, dotenvLine } from './dotenv';

/**
 * The `dotenv-expand` pass `@next/env` runs after dotenv. apps/web takes it through Next's own
 * installation, which is the copy a `next dev` server loads this export with.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Jest's sandboxed require keeps @next/env's process.env writes inside the test sandbox.
const nextEnv = require(createRequire(require.resolve('next')).resolve('@next/env')) as {
  processEnv(
    files: { path: string; contents: string; env: Record<string, string> }[],
    dir?: string,
    log?: { error(...args: unknown[]): void },
    forceReload?: boolean
  ): [Record<string, string | undefined>, Record<string, string | undefined>];
};

/** A fresh key per case, and every key plus Next's load marker removed afterwards. */
let caseNumber = 0;
const usedKeys: string[] = [];

function freshKey(): string {
  const key = `ADMIN_SECRETS_DOTENV_TEST_${++caseNumber}`;
  usedKeys.push(key);
  return key;
}

afterEach(() => {
  for (const key of usedKeys.splice(0)) delete process.env[key];
  delete process.env.__NEXT_PROCESSED_ENV;
});

/** The exported line as both `.env.local` readers see it. */
function readBack(
  key: string,
  value: string
): { plain: string | undefined; next: string | undefined } {
  const line = dotenvLine(key, value);
  expect(line).not.toBeNull();
  const [env] = nextEnv.processEnv(
    [{ path: '.env.local', contents: `${line ?? ''}\n`, env: {} }],
    undefined,
    { error: () => undefined },
    true
  );
  return { plain: parse(`${line ?? ''}\n`)[key], next: env[key] };
}

describe('dotenvLine', () => {
  // Every representable value must read back identically through plain `dotenv.parse` and
  // through `@next/env`'s dotenv + dotenv-expand pass.
  const representable: ReadonlyArray<readonly [string, string]> = [
    ['plain', 'abc_DEF-123'],
    ['empty', ''],
    ['json', '{"type":"service_account","private_key":"-----BEGIN-----\\nABC\\n-----END-----\\n"}'],
    ['double quotes only', 'say "hi"'],
    ['single quote only', "it's a value"],
    ['backslashes', 'C:\\path\\to\\secret'],
    ['backtick', 'password`tick`'],
    ['spaces', '  padded value  '],
    ['hash', 'value # not a comment'],
    ['multiline key block', '-----BEGIN EXAMPLE-----\nQUJDREVGRw==\n-----END EXAMPLE-----'],
    ['crlf', 'one\r\ntwo'],
  ];

  it.each(representable)('round-trips %s through dotenv.parse and @next/env', (_name, value) => {
    const { plain, next } = readBack(freshKey(), value);
    expect(plain).toBe(value);
    expect(next).toBe(value);
  });

  // A literal `$` is representable in neither: `@next/env` expands it even inside single quotes,
  // while the plain-dotenv readers keep `\$` literal. The export flags such a key instead.
  const dollarValues: ReadonlyArray<readonly [string, string]> = [
    ['$FOO', '$FOO'],
    ['${FOO}', '${FOO}'],
    ['prefix$FOO', 'prefix$FOO'],
    ['\\$FOO', '\\$FOO'],
    ['$$', '$$'],
    ['pa$$word', 'pa$$word'],
    ['both quotes and a dollar', `it's "$FOO" here`],
  ];

  it.each(dollarValues)('flags %s as unrepresentable', (_name, value) => {
    expect(dotenvLine(freshKey(), value)).toBeNull();
  });

  it('flags double-quoted values that cannot round-trip', () => {
    // An interior `"` truncates the quoted value at a following `#` under `@next/env`.
    expect(dotenvLine(freshKey(), 'it\'s " # keep')).toBeNull();
    expect(dotenvLine(freshKey(), 'it\'s "hi"\n')).toBeNull();
    expect(dotenvLine(freshKey(), `it's a "quoted" value`)).toBeNull();
    // dotenv expands `\n`/`\r` inside double quotes, so a backslash there is not literal.
    expect(dotenvLine(freshKey(), 'a\\b\nc')).toBeNull();
    expect(dotenvLine(freshKey(), "a'b\\c\nd")).toBeNull();
    // A bare carriage return has no line form at all.
    expect(dotenvLine(freshKey(), 'one\rtwo')).toBeNull();
  });

  it('refuses a trailing backslash and never swallows the next key', () => {
    // `A='end\'` escapes the closing quote under dotenv, so the following key line becomes part
    // of the value; the export must flag it instead of writing that line.
    expect(dotenvLine(freshKey(), 'end\\')).toBeNull();

    // A valid multi-line export keeps the key after it on its own line, under both readers.
    const blockKey = freshKey();
    const tagKey = freshKey();
    const blockValue = '-----BEGIN EXAMPLE-----\nQUJDREVGRw==\n-----END EXAMPLE-----';
    const block = dotenvLine(blockKey, blockValue);
    const tag = dotenvLine(tagKey, '#tag');
    expect(block).not.toBeNull();
    expect(tag).not.toBeNull();
    const [env] = nextEnv.processEnv(
      [{ path: '.env.local', contents: `${block ?? ''}\n${tag ?? ''}\n`, env: {} }],
      undefined,
      { error: () => undefined },
      true
    );
    expect(env[blockKey]).toBe(blockValue);
    expect(env[tagKey]).toBe('#tag');
  });
});

describe('buildDotenvExport', () => {
  it('flags invalid keys without including them in the generated file, even as comments', () => {
    const keys = ['BAD\nUNEXPECTED', 'ASSIGNMENT=BAD', 'TRAILING_NEWLINE\n', '9INVALID'];
    const entries = [
      { key: '_VALID2', value: 'kept' },
      ...keys.map(key => ({ key, value: 'omitted' })),
    ];

    const result = buildDotenvExport([{ folder: '/workloads/web', entries }], null);

    expect(result.text).toBe('_VALID2=kept');
    expect(result.skipped).toEqual(expect.arrayContaining(keys));
    expect(result.skipped).toHaveLength(keys.length);
  });

  it('lets a workload value win over /shared and notes the shadow without values', () => {
    const result = buildDotenvExport(
      [
        { folder: '/shared', entries: [{ key: 'API_URL', value: 'shared-value' }] },
        { folder: '/workloads/web', entries: [{ key: 'API_URL', value: 'web-value' }] },
      ],
      null
    );
    expect(result.count).toBe(1);
    expect(result.conflicts).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(result.text).toContain('API_URL=web-value');
    expect(result.text).toContain('# SHADOWED (using /workloads/web; also in /shared): API_URL');
    expect(result.text).not.toContain('shared-value');
  });

  it('exports one line when two workloads hold the exact same value', () => {
    const result = buildDotenvExport(
      [
        { folder: '/workloads/web', entries: [{ key: 'REGION', value: 'eu-west-1' }] },
        { folder: '/workloads/api', entries: [{ key: 'REGION', value: 'eu-west-1' }] },
      ],
      null
    );
    expect(result.count).toBe(1);
    expect(result.conflicts).toEqual([]);
    expect(result.text).toBe('REGION=eu-west-1');
  });

  it('lets the primary folder win over differing workloads and never leaks the losing value', () => {
    const result = buildDotenvExport(
      [
        { folder: '/workloads/web', entries: [{ key: 'TOKEN', value: 'web-secret' }] },
        { folder: '/workloads/api', entries: [{ key: 'TOKEN', value: 'api-secret' }] },
      ],
      '/workloads/api'
    );
    expect(result.count).toBe(1);
    expect(result.conflicts).toEqual([]);
    expect(result.text).toContain('TOKEN=api-secret');
    expect(result.text).toContain(
      '# SHADOWED (using /workloads/api; also in /workloads/web): TOKEN'
    );
    expect(result.text).not.toContain('web-secret');
  });

  it('omits differing values with no covering primary and reports the conflict', () => {
    const result = buildDotenvExport(
      [
        { folder: '/workloads/web', entries: [{ key: 'TOKEN', value: 'web-secret' }] },
        { folder: '/workloads/api', entries: [{ key: 'TOKEN', value: 'api-secret' }] },
        { folder: '/shared', entries: [{ key: 'TOKEN', value: 'shared-secret' }] },
      ],
      '/workloads/cli'
    );
    expect(result.count).toBe(0);
    expect(result.conflicts).toEqual([
      { key: 'TOKEN', folders: ['/workloads/api', '/workloads/web'] },
    ]);
    expect(result.text).toBe(
      '# CONFLICT (differs in /workloads/api, /workloads/web; not exported): TOKEN'
    );
    expect(result.text).not.toContain('web-secret');
    expect(result.text).not.toContain('api-secret');
    expect(result.text).not.toContain('shared-secret');
  });

  it('skips a value containing $ and flags the key', () => {
    const result = buildDotenvExport(
      [{ folder: '/workloads/web', entries: [{ key: 'PASSWORD', value: 'pa$$word' }] }],
      null
    );
    expect(result.count).toBe(0);
    expect(result.conflicts).toEqual([]);
    expect(result.skipped).toEqual(['PASSWORD']);
    expect(result.text).toBe('# SKIPPED (unrepresentable value): PASSWORD');
  });

  it('returns an empty export for empty groups', () => {
    expect(buildDotenvExport([], null)).toEqual({
      text: '',
      conflicts: [],
      skipped: [],
      count: 0,
    });
    expect(buildDotenvExport([{ folder: '/shared', entries: [] }], '/shared')).toEqual({
      text: '',
      conflicts: [],
      skipped: [],
      count: 0,
    });
  });

  it('sorts keys deterministically', () => {
    const result = buildDotenvExport(
      [
        {
          folder: '/shared',
          entries: [
            { key: 'ZEBRA', value: 'z' },
            { key: 'ALPHA', value: 'a' },
          ],
        },
      ],
      null
    );
    expect(result.text).toBe('ALPHA=a\nZEBRA=z');
    expect(result.count).toBe(2);
  });
});
