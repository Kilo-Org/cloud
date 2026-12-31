import {
  ANDROID_PACKAGE_NAME,
  androidPathPatterns,
  IOS_APP_ID,
  IOS_BUNDLE_ID,
  IOS_TEAM_ID,
} from '@kilocode/app-shared/universal-links';
import { describe, expect, it } from 'vitest';

import googleServices from '../../google-services.json';
import { ANDROID_PACKAGE_NAME as MOBILE_ANDROID_PACKAGE_NAME } from './android-app-identity.js';
import {
  IOS_APP_ID as MOBILE_IOS_APP_ID,
  IOS_BUNDLE_ID as MOBILE_IOS_BUNDLE_ID,
  IOS_TEAM_ID as MOBILE_IOS_TEAM_ID,
} from './ios-app-identity.js';
import { UNIVERSAL_LINK_PATH_PATTERNS } from './universal-link-paths.js';

describe('UNIVERSAL_LINK_PATH_PATTERNS', () => {
  it('deep-equals androidPathPatterns() from @kilocode/app-shared/universal-links', () => {
    expect(UNIVERSAL_LINK_PATH_PATTERNS).toEqual(androidPathPatterns());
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

describe('iOS app identity', () => {
  it('keeps the mobile mirror and app-shared iOS identity in sync', () => {
    expect(MOBILE_IOS_TEAM_ID).toBe(IOS_TEAM_ID);
    expect(MOBILE_IOS_BUNDLE_ID).toBe(IOS_BUNDLE_ID);
    expect(MOBILE_IOS_APP_ID).toBe(IOS_APP_ID);
    expect(MOBILE_IOS_TEAM_ID).toBe('X96D76J65Z');
    expect(MOBILE_IOS_BUNDLE_ID).toBe('com.kilocode.kiloapp');
  });
});
