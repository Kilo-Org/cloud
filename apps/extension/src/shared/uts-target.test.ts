import { KILO_EXTENSION_RELEASE_REDIRECT_URIS } from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UTS_TARGETS, acceptsCallback, extensionUtsTarget } from './uts-target';

const devCallback = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/kilo-account';
const release = KILO_EXTENSION_RELEASE_REDIRECT_URIS;

describe('build target', () => {
  // eslint-disable-next-line vitest/no-hooks -- every test stubs env, so one reset protects the next
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('pins exactly the issuer and resources of each environment', () => {
    expect(UTS_TARGETS.dev).toStrictEqual({
      apiBaseUrl: 'http://localhost:3000',
      environment: 'development',
      gatewayResource: 'http://localhost:3010',
      issuer: 'http://localhost:8800',
      resource: 'http://localhost:3000',
    });
    expect(UTS_TARGETS.production).toStrictEqual({
      apiBaseUrl: 'https://app.kilo.ai',
      environment: 'production',
      gatewayResource: 'https://ai-gateway.kilo.ai',
      issuer: 'https://uts.kiloapps.io',
      resource: 'https://app.kilo.ai',
    });
  });

  it('signs in with production UTS in a release build', () => {
    vi.stubEnv('MODE', 'production');
    expect(extensionUtsTarget()).toBe(UTS_TARGETS.production);
  });

  it('signs in with production UTS in the e2e build, whose requests are intercepted', () => {
    vi.stubEnv('MODE', 'e2e');
    expect(extensionUtsTarget()).toBe(UTS_TARGETS.production);
  });

  it('signs in with the local UTS in the local-backend E2E build', () => {
    vi.stubEnv('MODE', 'e2e');
    vi.stubEnv('VITE_EXTENSION_LOCAL_E2E', '1');
    expect(extensionUtsTarget()).toBe(UTS_TARGETS.dev);
  });

  it('signs in with the local UTS in a local build, whatever the shell exports', () => {
    for (const mode of ['development', 'serve', '']) {
      vi.stubEnv('MODE', mode);
      expect(extensionUtsTarget()).toBe(UTS_TARGETS.dev);
    }
  });

  it('accepts only its own callback family', () => {
    for (const callback of release) {
      expect(acceptsCallback(UTS_TARGETS.production, callback)).toBe(true);
      expect(acceptsCallback(UTS_TARGETS.dev, callback)).toBe(false);
    }
    expect(acceptsCallback(UTS_TARGETS.dev, devCallback)).toBe(true);
    expect(acceptsCallback(UTS_TARGETS.production, devCallback)).toBe(false);
  });

  it('uses a loopback API transport override only in the local E2E build', async () => {
    vi.resetModules();
    vi.stubEnv('MODE', 'e2e');
    vi.stubEnv('VITE_EXTENSION_LOCAL_E2E', '1');
    vi.stubEnv('VITE_UTS_ISSUER', 'http://localhost:8800');
    vi.stubEnv('VITE_KILO_API_BASE_URL', 'http://localhost:3100');
    const fresh = await import('./uts-target');
    expect(fresh.UTS_TARGETS.dev.apiBaseUrl).toBe('http://localhost:3100');
  });

  it('refuses a non-loopback API transport override', async () => {
    vi.resetModules();
    vi.stubEnv('MODE', 'e2e');
    vi.stubEnv('VITE_EXTENSION_LOCAL_E2E', '1');
    vi.stubEnv('VITE_UTS_ISSUER', 'http://localhost:8800');
    vi.stubEnv('VITE_KILO_API_BASE_URL', 'https://gateway.example.test');
    await expect(import('./uts-target')).rejects.toThrow(/loopback/);
  });

  it('ignores a configured API URL in a release build', async () => {
    vi.resetModules();
    vi.stubEnv('MODE', 'production');
    vi.stubEnv('VITE_KILO_API_BASE_URL', 'http://localhost:3100');
    const fresh = await import('./uts-target');
    expect(fresh.UTS_TARGETS.production.apiBaseUrl).toBe('https://app.kilo.ai');
  });

  it('never reads the local override in a production build that inherits it', async () => {
    vi.resetModules();
    vi.stubEnv('MODE', 'production');
    vi.stubEnv('VITE_EXTENSION_LOCAL_E2E', '1');
    vi.stubEnv('VITE_UTS_ISSUER', 'http://localhost:8800');
    vi.stubEnv('VITE_KILO_API_BASE_URL', 'https://gateway.example.test');
    const fresh = await import('./uts-target');
    expect(fresh.UTS_TARGETS.dev.apiBaseUrl).toBe('http://localhost:3000');
    expect(fresh.UTS_TARGETS.production.apiBaseUrl).toBe('https://app.kilo.ai');
  });
});
