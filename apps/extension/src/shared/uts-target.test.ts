import { KILO_EXTENSION_RELEASE_REDIRECT_URIS } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { UTS_TARGET_SELECTORS, isUtsTargetSelector } from './uts-target-selector';
import {
  UTS_TARGETS,
  acceptsCallback,
  extensionUtsTarget,
  isE2eBuild,
  isReleaseBuild,
  resolveUtsTarget,
} from './uts-target';

const devCallback = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/kilo-account';
const firefoxCallback =
  'https://0123456789abcdef0123456789abcdef01234567.extensions.allizom.org/kilo-account';
const release = KILO_EXTENSION_RELEASE_REDIRECT_URIS;

describe('build-time selector', () => {
  it('is the closed set of two targets', () => {
    expect(UTS_TARGET_SELECTORS).toStrictEqual(['dev', 'production']);
  });

  it('is off by default and for every value outside the set', () => {
    for (const value of [
      undefined,
      '',
      'uts',
      'development',
      'Development',
      'staging',
      'prod',
      'https://uts.example',
      'dev,production',
    ]) {
      expect(isUtsTargetSelector(value)).toBe(false);
      expect(resolveUtsTarget(value)).toBeNull();
    }
  });

  it('picks exactly the pinned issuer and resource for each selector', () => {
    expect(UTS_TARGETS.dev).toStrictEqual({
      environment: 'development',
      gatewayResource: 'http://localhost:3010',
      issuer: 'http://localhost:8800',
      resource: 'http://localhost:3000',
      selector: 'dev',
    });
    expect(UTS_TARGETS.production).toStrictEqual({
      environment: 'production',
      gatewayResource: 'https://ai-gateway.kilo.ai',
      issuer: 'https://uts.kiloapps.io',
      resource: 'https://app.kilo.ai',
      selector: 'production',
    });
    expect(resolveUtsTarget('dev')).toBe(UTS_TARGETS.dev);
    expect(resolveUtsTarget('production')).toBe(UTS_TARGETS.production);
  });

  it('reads the selector in a local build only', () => {
    vi.stubEnv('VITE_EXTENSION_UTS_TARGET', 'dev');
    expect(extensionUtsTarget()).toBe(UTS_TARGETS.dev);
    vi.stubEnv('VITE_EXTENSION_UTS_TARGET', 'production');
    expect(extensionUtsTarget()).toBe(UTS_TARGETS.production);
    vi.stubEnv('VITE_EXTENSION_UTS_TARGET', 'staging');
    expect(extensionUtsTarget()).toBeNull();
    vi.stubEnv('VITE_EXTENSION_UTS_TARGET', '');
    expect(extensionUtsTarget()).toBeNull();
    vi.unstubAllEnvs();
  });

  it('always signs in with production in a release build', () => {
    vi.stubEnv('MODE', 'production');
    for (const selector of ['', 'dev', 'staging', 'production']) {
      vi.stubEnv('VITE_EXTENSION_UTS_TARGET', selector);
      expect(isReleaseBuild()).toBe(true);
      expect(extensionUtsTarget()).toBe(UTS_TARGETS.production);
    }
    vi.unstubAllEnvs();
  });

  it('honours the selector in a local build', () => {
    vi.stubEnv('MODE', 'development');
    expect(isReleaseBuild()).toBe(false);
    vi.stubEnv('VITE_EXTENSION_UTS_TARGET', 'dev');
    expect(extensionUtsTarget()).toBe(UTS_TARGETS.dev);
    vi.stubEnv('VITE_EXTENSION_UTS_TARGET', '');
    expect(extensionUtsTarget()).toBeNull();
    vi.unstubAllEnvs();
  });

  it('keeps the e2e fixtures legacy whatever selector the shell exports', () => {
    vi.stubEnv('MODE', 'e2e');
    for (const selector of ['', 'dev', 'production']) {
      vi.stubEnv('VITE_EXTENSION_UTS_TARGET', selector);
      expect(isE2eBuild()).toBe(true);
      expect(extensionUtsTarget()).toBeNull();
    }
    vi.unstubAllEnvs();
  });
});

describe('callback identity', () => {
  it('lets a development build answer only its own local extension callbacks', () => {
    expect(acceptsCallback(UTS_TARGETS.dev, devCallback)).toBe(true);
    expect(acceptsCallback(UTS_TARGETS.dev, firefoxCallback)).toBe(true);
    expect(acceptsCallback(UTS_TARGETS.dev, `${devCallback}/`)).toBe(false);
    expect(acceptsCallback(UTS_TARGETS.dev, 'http://localhost:3000/kilo-account')).toBe(false);
    expect(acceptsCallback(UTS_TARGETS.dev, 'https://evil.example/kilo-account')).toBe(false);
  });

  it('lets a production build answer only the pinned release callbacks', () => {
    for (const uri of release) {
      expect(acceptsCallback(UTS_TARGETS.production, uri)).toBe(true);
    }
    expect(acceptsCallback(UTS_TARGETS.production, devCallback)).toBe(false);
    expect(acceptsCallback(UTS_TARGETS.production, firefoxCallback)).toBe(false);
  });

  it('never lets the development build answer a released callback', () => {
    for (const uri of release) {
      expect(acceptsCallback(UTS_TARGETS.dev, uri)).toBe(false);
    }
  });
});
