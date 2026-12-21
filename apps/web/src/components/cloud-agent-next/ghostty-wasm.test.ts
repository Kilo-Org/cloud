import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GHOSTTY_WASM_URL } from './ghostty-wasm';

it('uses the installed package version in the same-origin WASM URL', () => {
  const asset = require.resolve('ghostty-web/ghostty-vt.wasm');
  const manifest = JSON.parse(readFileSync(join(dirname(asset), 'package.json'), 'utf8'));
  expect(GHOSTTY_WASM_URL).toBe(`/cloud-agent/ghostty/${manifest.version}/ghostty-vt.wasm`);
});
