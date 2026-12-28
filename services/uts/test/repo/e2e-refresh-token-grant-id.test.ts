import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The end-to-end scripts derive the grant id of a first-party refresh token through the shared
 * helper, so they inherit its token-shape validation and never duplicate the token layout.
 */

const scriptsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');

describe('end-to-end scripts refresh-token grant id', () => {
  it.each(['notices-e2e.ts', 'feed-e2e.ts'])(
    '%s imports and calls grantIdOfFirstPartyRefreshToken',
    file => {
      const source = readFileSync(join(scriptsDir, file), 'utf8');
      expect(source).toContain("from '../src/token/credentials'");
      expect(source).toContain('grantIdOfFirstPartyRefreshToken(refreshToken)');
      expect(source).not.toMatch(/refreshToken\.slice\(\s*8\s*,\s*30\s*\)/);
    }
  );

  it('no e2e script slices a refresh-token grant id at hardcoded offsets', () => {
    for (const file of readdirSync(scriptsDir)) {
      if (!file.endsWith('.ts')) continue;
      const source = readFileSync(join(scriptsDir, file), 'utf8');
      expect(source, file).not.toMatch(/refreshToken\.slice\(\s*8\s*,\s*30\s*\)/);
    }
  });
});
