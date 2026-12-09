import { createRequire } from 'node:module';
import { parse } from 'dotenv';
import { afterEach, describe, expect, it } from '@jest/globals';
import { dotenvLine } from './dotenv';

/**
 * The `dotenv-expand` pass `@next/env` runs after dotenv. apps/web takes it through Next's own
 * installation, which is the copy a `next dev` server loads this export with.
 */
const nextEnv = createRequire(require.resolve('next'))('@next/env') as {
  processEnv(
    files: { path: string; contents: string; env: Record<string, string> }[],
    dir?: string,
    log?: { error(...args: unknown[]): void },
    forceReload?: boolean
  ): [Record<string, string | undefined>, Record<string, string | undefined>];
};

describe('dotenvLine', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['plain', 'abc_DEF-123'],
    ['empty', ''],
    ['json', '{"type":"service_account","private_key":"-----BEGIN-----\\nABC\\n-----END-----\\n"}'],
    ['quotes', `it's a "quoted" value`],
    ['backslashes', 'C:\\path\\to\\secret'],
    ['dollar and backtick', 'pa$$word`tick`'],
    ['spaces', '  padded value  '],
    ['hash', 'value # not a comment'],
    ['multiline key block', '-----BEGIN EXAMPLE-----\nQUJDREVGRw==\n-----END EXAMPLE-----'],
    ['crlf', 'one\r\ntwo'],
  ];

  it.each(cases)('round-trips %s through dotenv.parse', (_name, value) => {
    const line = dotenvLine('MY_KEY', value);
    expect(line).not.toBeNull();
    expect(parse(`${line}\n`).MY_KEY).toBe(value);
  });

  it('flags backslash values that would need double quotes as unrepresentable', () => {
    expect(dotenvLine('MY_KEY', 'a\\b\nc')).toBeNull();
    expect(dotenvLine('MY_KEY', "a'b\\c\nd")).toBeNull();
    // The same backslash without a line break stays literal inside single quotes.
    const line = dotenvLine('MY_KEY', 'a\\b');
    expect(parse(`${line}\n`).MY_KEY).toBe('a\\b');
  });

  it('flags a bare carriage return as unrepresentable', () => {
    expect(dotenvLine('MY_KEY', 'one\rtwo')).toBeNull();
  });
});

describe('dotenvLine through @next/env expansion', () => {
  const KEY = 'ADMIN_SECRETS_DOTENV_EXPAND_TEST';
  afterEach(() => {
    delete process.env[KEY];
  });

  // A literal `$` must survive Next's dotenv-expand pass byte-for-byte: variable references,
  // `$$`, a newline, and both quote characters.
  const values: ReadonlyArray<readonly [string, string]> = [
    ['$FOO', '$FOO'],
    ['${FOO}', '${FOO}'],
    ['prefix$FOO', 'prefix$FOO'],
    ['\\$FOO', '\\$FOO'],
    ['$$', '$$'],
    ['newline', 'one\ntwo'],
    ['single quote', "it's a value"],
    ['double quote', 'say "hi"'],
    ['both quotes and a dollar', `it's "$FOO" here`],
  ];

  it.each(values)('keeps %s literal', (_name, value) => {
    const line = dotenvLine(KEY, value);
    expect(line).not.toBeNull();
    const [env] = nextEnv.processEnv(
      [{ path: '.env.local', contents: `${line}\n`, env: {} }],
      undefined,
      { error: () => undefined },
      true
    );
    expect(env[KEY]).toBe(value);
  });
});
