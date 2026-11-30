import { describe, expect, it } from '@jest/globals';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { providerApiKeyHeaderValue } from './provider-api-key-header';

const INVALID_HEADER = /^Invalid provider credential header$/;

describe('providerApiKeyHeaderValue', () => {
  it('preserves the valid key exactly in both formats', () => {
    const key = 'MiXeD-case+/_=\tsecond-é';
    expect(providerApiKeyHeaderValue(key, 'raw')).toBe(key);
    expect(providerApiKeyHeaderValue(key, 'bearer')).toBe(`Bearer ${key}`);
  });

  it.each(['\r\n', '\n', '\0', '\x01', '\x7f', '\u0100', '🔑'])(
    'rejects a key containing %j with a fixed error',
    invalid => {
      const key = `fixture-prefix${invalid}fixture-suffix`;
      expect(() => providerApiKeyHeaderValue(key, 'raw')).toThrow(INVALID_HEADER);
      expect(() => providerApiKeyHeaderValue(key, 'bearer')).toThrow(INVALID_HEADER);
    }
  );
});

it('keeps provider-key Authorization construction inside the credential builder', () => {
  const root = join(__dirname, '..');
  const inlineBearer = /`Bearer[ \t]+\$\{|['"]Bearer[ \t]+['"]\s*\+/i;
  const rawAuthorization =
    /(?:\bauthorization['"]?\s*:|\.set\(\s*['"]authorization['"]\s*,)\s*[\w.]*(?:key|secret)\b(?!\s*\()/i;
  const bypasses: string[] = [];
  for (const dir of ['providers', 'openai-chatgpt']) {
    for (const entry of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) {
        continue;
      }
      const path = join(entry.parentPath, entry.name);
      const file = relative(root, path);
      if (file === join('providers', 'provider-api-key-header.ts')) continue;

      let source = readFileSync(path, 'utf8');
      if (file === join('providers', 'secure-proxy-sender.ts')) {
        // A minted service identity is not a provider key.
        source = source.replace('`Bearer ${read.token}`', '');
      }
      if (inlineBearer.test(source) || rawAuthorization.test(source)) bypasses.push(file);
    }
  }
  expect(bypasses).toEqual([]);
});
