import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  isAllowedArtifactUrl,
  isPublicHttpsUrl,
  resolveAllowedRedirectTarget,
} from './url-authority';

const R2_HOST = 'abcdef0123456789abcdef0123456789.r2.cloudflarestorage.com';
const R2_URL = `https://${R2_HOST}`;
const ARTIFACT_DEV_ORIGIN_ENV = 'EXPO_PUBLIC_ARTIFACT_DEV_ORIGIN';
const DEV_ORIGIN = 'http://example.test:8099';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('isPublicHttpsUrl', () => {
  it.each([
    'https://example.com/a.pdf',
    'https://files.example.com:8443/a.pdf',
    'https://смр.example/a',
    'https://1.1.1.1/a',
    'https://172.32.0.1/a',
    'https://[2606:4700:4700::1111]/a',
  ])('accepts the public host in %s', url => {
    expect(isPublicHttpsUrl(url)).toBe(true);
  });

  it.each([
    'http://example.com/a',
    'https://user@example.com/a',
    'https://localhost/a',
    'https://intranet/a',
    'https://nas.local/a',
    'https://metadata.google.internal/a',
    'https://metadata.google.internal./a',
    'https://127.0.0.1/a',
    'https://10.1.2.3/a',
    'https://172.31.255.255/a',
    'https://192.168.0.1/a',
    'https://169.254.169.254/latest',
    'https://100.64.0.1/a',
    'https://255.255.255.255/a',
    'https://2130706433/a',
    'https://0x7f.1/a',
    'https://0177.0.0.1/a',
    'https://１２７.0.0.1/a',
    'https://127。0。0。1/a',
    'https://[::1]/a',
    'https://[::ffff:127.0.0.1]/a',
    'https://[64:ff9b::7f00:1]/a',
    'https://[2002:7f00:1::]/a',
    'https://[2001:db8::1]/a',
    'https://[fd00::1]/a',
    'https://[fe80::1]/a',
    'https://127.0.0.\u00AD1/a',
    'https://127.0.0.1\u00AD/a',
    'https://127.0.0.\u200B1/a',
    'https://nas.local\u2060/a',
    'https://nas.local\u1806/a',
    'https://169.254.169.254\u1806/a',
    'https://nas.lo\uFE0Fcal/a',
    'https://nas.lo\u{E0001}cal/a',
  ])('refuses %j', url => {
    expect(isPublicHttpsUrl(url)).toBe(false);
  });
});

describe('resolveAllowedRedirectTarget', () => {
  it('resolves a relative redirect on an allowed origin', () => {
    expect(resolveAllowedRedirectTarget(`${R2_URL}/attachments/a.bin`, 'b.bin')).toBe(
      `${R2_URL}/attachments/b.bin`
    );
    expect(resolveAllowedRedirectTarget(`${R2_URL}/attachments/a.bin`, '/next.bin')).toBe(
      `${R2_URL}/next.bin`
    );
  });

  it('returns null for a relative redirect whose source origin is not accepted', () => {
    expect(
      resolveAllowedRedirectTarget('https://example.test/attachments/a.bin', 'b.bin')
    ).toBeNull();
    expect(
      resolveAllowedRedirectTarget('https://example.test/attachments/a.bin', '/next.bin')
    ).toBeNull();
    expect(
      resolveAllowedRedirectTarget('https://example.test/attachments/a.bin', '?v=2')
    ).toBeNull();
  });

  it('returns null for a relative redirect from a URL carrying userinfo', () => {
    expect(resolveAllowedRedirectTarget(`https://user:pw@${R2_HOST}/a.bin`, 'b.bin')).toBeNull();
  });

  it('passes the resolved URL through the caller predicate', () => {
    const isAllowed = (url: string) => url.startsWith('https://example.test/allowed/');
    expect(
      resolveAllowedRedirectTarget('https://example.test/allowed/a.bin', 'b.bin', isAllowed)
    ).toBe('https://example.test/allowed/b.bin');
    expect(
      resolveAllowedRedirectTarget('https://example.test/other/a.bin', 'b.bin', isAllowed)
    ).toBeNull();
    expect(
      resolveAllowedRedirectTarget('https://example.test/allowed/a.bin', '/other/b.bin', isAllowed)
    ).toBeNull();
    expect(
      resolveAllowedRedirectTarget(
        'https://example.test/allowed/a.bin',
        '../other/b.bin',
        isAllowed
      )
    ).toBeNull();
  });
});

describe('isAllowedArtifactUrl development origin', () => {
  it('accepts only the configured origin while development allows it', () => {
    vi.stubEnv(ARTIFACT_DEV_ORIGIN_ENV, DEV_ORIGIN);

    expect(isAllowedArtifactUrl(`${DEV_ORIGIN}/ok`)).toBe(true);
    expect(isAllowedArtifactUrl(`${DEV_ORIGIN}/a/b?c=1`)).toBe(true);
    expect(isAllowedArtifactUrl('http://example.test:8100/ok')).toBe(false);
    expect(isAllowedArtifactUrl('https://example.test/ok')).toBe(false);
    expect(isAllowedArtifactUrl('http://user:pw@example.test:8099/ok')).toBe(false);
  });

  it('ignores the configured origin in release mode', () => {
    vi.stubEnv(ARTIFACT_DEV_ORIGIN_ENV, DEV_ORIGIN);
    vi.stubGlobal('__DEV__', false);

    expect(isAllowedArtifactUrl(`${DEV_ORIGIN}/ok`)).toBe(false);
  });

  it('keeps accepting the storage origin when no development origin is configured', () => {
    vi.stubEnv(ARTIFACT_DEV_ORIGIN_ENV, '');

    expect(isAllowedArtifactUrl(`${R2_URL}/a.png`)).toBe(true);
    expect(isAllowedArtifactUrl(`${DEV_ORIGIN}/ok`)).toBe(false);
  });
});
