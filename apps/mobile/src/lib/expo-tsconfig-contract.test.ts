/* eslint-disable import/no-nodejs-modules -- vitest-only guard, reads the installed expo tsconfig under Node, never bundled into the app */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

// CI-enforced contract for `ALIAS_FREE_EXTERNAL_TSCONFIGS` in
// `scripts/affected-workspaces.mjs`: the CI `changes` job runs without
// `node_modules/`, so that script skips `expo/tsconfig.base.json` instead of
// failing closed to a workspace-wide mobile closure. The skip is only sound
// while the installed base config carries no path aliases, no `baseUrl`, and
// no further `extends`. This suite runs wherever `kilo-app` dependencies are
// installed, so an Expo upgrade that adds aliases fails here loudly.
type ExpoBaseTsconfig = {
  extends?: unknown;
  compilerOptions?: { baseUrl?: unknown; paths?: unknown };
};

describe('expo/tsconfig.base.json', () => {
  it('resolves from the installed expo package', () => {
    const basePath = createRequire(import.meta.url).resolve('expo/tsconfig.base');
    const parsed = JSON.parse(readFileSync(basePath, 'utf8')) as ExpoBaseTsconfig;
    expect(parsed.extends).toBeUndefined();
    expect(parsed.compilerOptions?.baseUrl).toBeUndefined();
    expect(parsed.compilerOptions?.paths).toBeUndefined();
  });
});
