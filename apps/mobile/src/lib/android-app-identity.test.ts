import { ANDROID_APP_PACKAGE_NAME } from '@kilocode/app-shared/universal-links';
import { describe, expect, it } from 'vitest';

import googleServices from '../../google-services.json';

import { ANDROID_APP_PACKAGE_NAME as MOBILE_ANDROID_APP_PACKAGE_NAME } from './android-app-identity.js';

describe('mobile Android app identity', () => {
  it('matches the canonical package name from app-shared', () => {
    expect(MOBILE_ANDROID_APP_PACKAGE_NAME).toBe(ANDROID_APP_PACKAGE_NAME);
  });

  it('matches the Android package configured in google-services.json', () => {
    expect(googleServices.client.length).toBeGreaterThan(0);
    for (const client of googleServices.client) {
      expect(client.client_info.android_client_info.package_name).toBe(ANDROID_APP_PACKAGE_NAME);
    }
  });
});
