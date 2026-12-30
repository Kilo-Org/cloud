import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, test } from '@jest/globals';
import { GHOSTTY_WASM_URL } from './ghostty-wasm';

describe('GHOSTTY_WASM_URL', () => {
  test('uses the installed package version in the same-origin WASM URL', () => {
    const asset = require.resolve('ghostty-web/ghostty-vt.wasm');
    const manifest = JSON.parse(readFileSync(join(dirname(asset), 'package.json'), 'utf8'));
    expect(GHOSTTY_WASM_URL).toBe(`/cloud-agent/ghostty/${manifest.version}/ghostty-vt.wasm`);
  });

  test('derives the WASM URL from the ghostty-web version declared in package.json', async () => {
    const derivedVersion = '9.8.7-test';
    let url = '';

    await jest.isolateModulesAsync(async () => {
      try {
        jest.doMock('../../../package.json', () => ({
          __esModule: true,
          default: { dependencies: { 'ghostty-web': derivedVersion } },
        }));
        const isolated = await import('./ghostty-wasm');
        url = isolated.GHOSTTY_WASM_URL;
      } finally {
        jest.dontMock('../../../package.json');
      }
    });

    expect(url).toBe(`/cloud-agent/ghostty/${derivedVersion}/ghostty-vt.wasm`);
    expect(url).not.toBe(GHOSTTY_WASM_URL);
  });
});
