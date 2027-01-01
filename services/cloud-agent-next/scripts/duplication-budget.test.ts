import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { compare, parseAllowlist, scan } from './check-duplication.js';

const scriptsDirectory = dirname(fileURLToPath(import.meta.url));
const serviceRoot = resolve(scriptsDirectory, '..');
const allowlistPath = resolve(scriptsDirectory, 'duplication-allowlist.json');

describe('production duplication budget', () => {
  it('keeps the service production tree within its bounded duplication allowlist', async () => {
    const allowlist = parseAllowlist(JSON.parse(await readFile(allowlistPath, 'utf8')));
    const result = await scan(serviceRoot);
    expect(compare(result.findings, allowlist)).toEqual([]);
  }, 90_000);
});
