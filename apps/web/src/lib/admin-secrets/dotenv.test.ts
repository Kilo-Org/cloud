import { parse } from 'dotenv';
import { dotenvLine } from './dotenv';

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
