import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from '@jest/globals';

describe('vscode-marketplace server redirect', () => {
  it('serves the route from a server route handler instead of a client page', () => {
    expect(existsSync(resolve(__dirname, 'route.ts'))).toBe(true);
    expect(existsSync(resolve(__dirname, 'page.tsx'))).toBe(false);
    expect(existsSync(resolve(__dirname, 'page.ts'))).toBe(false);
  });
});
