import assert from 'node:assert/strict';
import test from 'node:test';
import { formatValue, parseEnvFile } from './parse';

const SPECIAL_VALUES = [
  '',
  'simple-token_123',
  'https://example.test/path?a=1&b=2',
  'with spaces',
  'tab\tvalue',
  'hash # value',
  '#leading',
  "single'quote",
  'double"quote',
  'back\\slash',
  'line1\nline2',
  'line1\rline2',
  'line1\r\nline2',
  'literal \\n and \\\\ sequences',
];

test('formatValue round-trips special characters through parseEnvFile', () => {
  for (const value of SPECIAL_VALUES) {
    const formatted = formatValue(value);
    assert.equal(formatted.includes('\n'), false, `raw LF for ${JSON.stringify(value)}`);
    assert.equal(formatted.includes('\r'), false, `raw CR for ${JSON.stringify(value)}`);
    assert.equal(parseEnvFile(`KEY=${formatted}\n`).get('KEY'), value);
  }
});

test('formatValue leaves simple tokens and URLs unquoted', () => {
  assert.equal(formatValue('abc_123-xyz'), 'abc_123-xyz');
  assert.equal(formatValue('https://example.test/path?a=1'), 'https://example.test/path?a=1');
});

test('parseEnvFile keeps backward-compatible dotenv reading rules', () => {
  const parsed = parseEnvFile(
    [
      'DOUBLE="legacy \\"quote\\" and \\\\ backslash\\nnext\\rline"',
      "SINGLE='literal \\n unchanged'",
      'UNQUOTED=value # trailing comment',
      'LEADING_HASH=#only a comment',
      'UNKNOWN="path\\tthing"',
      'EMPTY=',
    ].join('\n')
  );

  assert.equal(parsed.get('DOUBLE'), 'legacy "quote" and \\ backslash\nnext\rline');
  assert.equal(parsed.get('SINGLE'), 'literal \\n unchanged');
  assert.equal(parsed.get('UNQUOTED'), 'value');
  assert.equal(parsed.get('LEADING_HASH'), '');
  assert.equal(parsed.get('UNKNOWN'), 'path\\tthing');
  assert.equal(parsed.get('EMPTY'), '');
});
