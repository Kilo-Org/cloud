import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, test } from '@jest/globals';
import { GHOSTTY_WASM_URL } from './ghostty-wasm';
import { GHOSTTY_WEB_VERSION } from './ghostty-version.generated';

describe('GHOSTTY_WASM_URL', () => {
  test('uses the installed package version in the same-origin WASM URL', () => {
    const asset = require.resolve('ghostty-web/ghostty-vt.wasm');
    const manifest = JSON.parse(readFileSync(join(dirname(asset), 'package.json'), 'utf8'));
    expect(GHOSTTY_WASM_URL).toBe(`/cloud-agent/ghostty/${manifest.version}/ghostty-vt.wasm`);
  });

  test('matches the ghostty-web version declared in package.json', () => {
    const manifest = JSON.parse(readFileSync(join(__dirname, '../../../package.json'), 'utf8'));
    expect(GHOSTTY_WEB_VERSION).toBe(manifest.dependencies['ghostty-web']);
    expect(GHOSTTY_WASM_URL).toBe(
      `/cloud-agent/ghostty/${manifest.dependencies['ghostty-web']}/ghostty-vt.wasm`
    );
  });
});
