import { afterEach, describe, expect, it } from '@jest/globals';
import { IOS_BUNDLE_IDENTIFIER } from '@kilocode/app-shared/universal-links';
import { ORGANIZATION_TRIAL_DURATION_DAYS } from '@kilocode/organization-entitlement';
import type * as ConstantsModule from './constants';

const ENV_KEYS = [
  'APP_URL_OVERRIDE',
  'DEBUG_SHOW_DEV_UI',
  'NODE_ENV',
  'PORT',
  'VERCEL_ENV',
  'VERCEL_TARGET_ENV',
] as const;
function loadConstants(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  const nextEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ENV_KEYS) {
    delete nextEnv[key];
  }
  Object.assign(nextEnv, overrides);
  jest.replaceProperty(process, 'env', nextEnv);
  let loaded!: typeof ConstantsModule;
  jest.isolateModules(() => {
    loaded = jest.requireActual<typeof ConstantsModule>('./constants');
  });
  return loaded;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('TRIAL_DURATION_DAYS', () => {
  it('equals the organization entitlement trial duration', () => {
    expect(loadConstants({}).TRIAL_DURATION_DAYS).toBe(ORGANIZATION_TRIAL_DURATION_DAYS);
  });

  it('tracks the organization entitlement constant instead of hardcoding a copy', () => {
    let loaded!: typeof ConstantsModule;
    try {
      jest.isolateModules(() => {
        jest.doMock('@kilocode/organization-entitlement', () => ({
          ORGANIZATION_TRIAL_DURATION_DAYS: 99,
        }));
        loaded = jest.requireActual<typeof ConstantsModule>('./constants');
      });
    } finally {
      jest.dontMock('@kilocode/organization-entitlement');
    }
    expect(loaded.TRIAL_DURATION_DAYS).toBe(99);
  });
});

describe('allow_fake_login', () => {
  it('enables fake login only off Vercel in non-production with DEBUG_SHOW_DEV_UI set', () => {
    expect(
      loadConstants({ DEBUG_SHOW_DEV_UI: 'true', NODE_ENV: 'development' }).allow_fake_login
    ).toBe(true);
    expect(loadConstants({ NODE_ENV: 'development' }).allow_fake_login).toBe(false);
    expect(
      loadConstants({ DEBUG_SHOW_DEV_UI: 'true', NODE_ENV: 'production' }).allow_fake_login
    ).toBe(false);
    expect(
      loadConstants({
        DEBUG_SHOW_DEV_UI: 'true',
        NODE_ENV: 'development',
        VERCEL_ENV: 'preview',
        VERCEL_TARGET_ENV: 'staging',
      }).allow_fake_login
    ).toBe(false);
    expect(
      loadConstants({
        DEBUG_SHOW_DEV_UI: 'true',
        NODE_ENV: 'development',
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
      }).allow_fake_login
    ).toBe(false);
  });
});

describe('DEFAULT_APPLE_APP_BUNDLE_ID', () => {
  it('equals the canonical iOS bundle identifier', () => {
    expect(loadConstants({}).DEFAULT_APPLE_APP_BUNDLE_ID).toBe(IOS_BUNDLE_IDENTIFIER);
  });

  it('tracks the universal-links bundle identifier instead of hardcoding a copy', () => {
    let loaded!: typeof ConstantsModule;
    try {
      jest.isolateModules(() => {
        jest.doMock('@kilocode/app-shared/universal-links', () => ({
          IOS_BUNDLE_IDENTIFIER: 'com.example.tracked',
        }));
        loaded = jest.requireActual<typeof ConstantsModule>('./constants');
      });
    } finally {
      jest.dontMock('@kilocode/app-shared/universal-links');
    }
    expect(loaded.DEFAULT_APPLE_APP_BUNDLE_ID).toBe('com.example.tracked');
  });
});

describe('resolveAppleAppBundleId', () => {
  it('falls back to the shipped bundle ID when unset or empty and keeps configured values', () => {
    const { resolveAppleAppBundleId } = loadConstants({});
    expect(resolveAppleAppBundleId()).toBe('com.kilocode.kiloapp');
    expect(resolveAppleAppBundleId('')).toBe('com.kilocode.kiloapp');
    expect(resolveAppleAppBundleId('com.example.app')).toBe('com.example.app');
  });
});

describe('resolveAppUrl', () => {
  it('resolves production, override, and local origins without a staging default', () => {
    const { PRODUCTION_APP_URL, resolveAppUrl } = loadConstants({});
    expect(PRODUCTION_APP_URL).toBe('https://app.kilo.ai');
    expect(resolveAppUrl({ nodeEnv: 'production' })).toBe(PRODUCTION_APP_URL);
    expect(resolveAppUrl({ nodeEnv: 'development', port: '4100' })).toBe('http://localhost:4100');
    expect(resolveAppUrl({ appUrlOverride: 'https://preview.example.test/path' })).toBe(
      'https://preview.example.test'
    );
  });
});
