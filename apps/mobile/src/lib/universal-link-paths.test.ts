// eslint-disable-next-line import/no-nodejs-modules -- contract test spawns Node without type stripping
import { spawnSync } from 'node:child_process';
// eslint-disable-next-line import/no-nodejs-modules -- contract test resolves the mobile app directory
import { fileURLToPath } from 'node:url';

import {
  ANDROID_PACKAGE_NAME,
  androidPathPatterns,
  KILO_WEB_HOST,
} from '@kilocode/app-shared/universal-links';
import { describe, expect, it } from 'vitest';

import googleServices from '../../google-services.json';
import { ANDROID_PACKAGE_NAME as MOBILE_ANDROID_PACKAGE_NAME } from './android-app-identity.js';
import { UNIVERSAL_LINK_PATH_PATTERNS } from './universal-link-paths.js';
import { APP_HOST } from './url-contract.js';

describe('UNIVERSAL_LINK_PATH_PATTERNS', () => {
  it('deep-equals androidPathPatterns() from @kilocode/app-shared/universal-links', () => {
    expect(UNIVERSAL_LINK_PATH_PATTERNS).toEqual(androidPathPatterns());
  });
});

describe('Production web host', () => {
  it('keeps the mobile APP_HOST in sync with KILO_WEB_HOST', () => {
    expect(APP_HOST).toBe('app.kilo.ai');
    expect(APP_HOST).toBe(KILO_WEB_HOST);
  });
});

describe('Plain-JS config boundary', () => {
  it('loads the mobile config modules without TypeScript type-stripping', () => {
    const result = spawnSync(
      process.execPath,
      [
        '--no-experimental-strip-types',
        '--input-type=module',
        '-e',
        "const identity = await import('./src/lib/android-app-identity.js'); const contract = await import('./src/lib/url-contract.js'); process.stdout.write(JSON.stringify([identity.ANDROID_PACKAGE_NAME, contract.APP_HOST]));",
      ],
      { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' }
    );
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(['com.kilocode.kiloapp', 'app.kilo.ai']);
  });
});

describe('Android app identity', () => {
  it('keeps the mobile mirror, google-services.json, and app-shared package name in sync', () => {
    expect(MOBILE_ANDROID_PACKAGE_NAME).toBe(ANDROID_PACKAGE_NAME);
    expect(MOBILE_ANDROID_PACKAGE_NAME).toBe('com.kilocode.kiloapp');
    expect(
      googleServices.client.map(client => client.client_info.android_client_info.package_name)
    ).toEqual([ANDROID_PACKAGE_NAME]);
  });
});
