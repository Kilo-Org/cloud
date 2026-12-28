import { ANDROID_PACKAGE_NAME } from '@kilocode/app-shared/universal-links';
import { describe, expect, it } from 'vitest';

import {
  APP_STORE_URL,
  PLAY_STORE_URL,
  reviewUrlForPlatform,
  storeUrlForPlatform,
} from './store-links';

describe('store-links', () => {
  it('resolves iOS to the App Store and every other platform to the Play Store', () => {
    expect(storeUrlForPlatform('ios')).toBe(APP_STORE_URL);
    expect(storeUrlForPlatform('android')).toBe(PLAY_STORE_URL);
    expect(storeUrlForPlatform('web')).toBe(PLAY_STORE_URL);
  });

  it('derives the Play Store URL from the shared Android package name', () => {
    expect(PLAY_STORE_URL).toBe(
      `https://play.google.com/store/apps/details?id=${ANDROID_PACKAGE_NAME}`
    );
  });

  it('adds the write-review suffix only for iOS', () => {
    expect(reviewUrlForPlatform('ios')).toBe(`${APP_STORE_URL}?action=write-review`);
    expect(reviewUrlForPlatform('android')).toBe(PLAY_STORE_URL);
  });
});
