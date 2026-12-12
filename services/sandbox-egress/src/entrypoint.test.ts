import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isEntrypoint } from './entrypoint.js';

describe('proxy launcher entrypoint', () => {
  it('resolves a release launched through the current symlink', () => {
    const root = mkdtempSync(join(tmpdir(), 'kilo-proxy-entrypoint-'));
    try {
      const release = join(root, 'releases', 'abc123');
      mkdirSync(release, { recursive: true });
      writeFileSync(join(release, 'stack-proxy.mjs'), '');
      symlinkSync('releases/abc123', join(root, 'current'));
      // Node resolves the module's own real path, as it does for a staged release.
      const moduleUrl = pathToFileURL(realpathSync(join(release, 'stack-proxy.mjs'))).href;

      expect(isEntrypoint(join(root, 'current', 'stack-proxy.mjs'), moduleUrl)).toBe(true);
      expect(isEntrypoint(join(release, 'stack-proxy.mjs'), moduleUrl)).toBe(true);
      expect(isEntrypoint(join(root, 'other.mjs'), moduleUrl)).toBe(false);
      expect(isEntrypoint(undefined, moduleUrl)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
