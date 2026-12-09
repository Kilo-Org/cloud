import { createRequire } from 'node:module';
import { parse } from 'dotenv';
import { afterEach, describe, expect, it } from '@jest/globals';
import { dotenvLine } from './dotenv';

/**
 * The `dotenv-expand` pass `@next/env` runs after dotenv. apps/web takes it through Next's own
 * installation, which is the copy a `next dev` server loads this export with.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Jest's sandboxed require keeps @next/env's process.env writes inside the test sandbox.
const nextEnv = require(
  createRequire(require.resolve('next')).resolve('@next/env')
) as {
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
