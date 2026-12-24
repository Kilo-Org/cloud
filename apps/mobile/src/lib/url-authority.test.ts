import { afterEach, describe, expect, it, vi } from 'vitest';

import { isAllowedArtifactUrl, resolveAllowedRedirectTarget } from './url-authority';

const R2_HOST = `${['e115', 'e769', 'bcdd', '4c3d', '66af', '59d3', '332c', 'b394'].join(
  ''
)}.r2.cloudflarestorage.com`;
const R2_URL = `https://${R2_HOST}`;
const ARTIFACT_DEV_ORIGIN_ENV = 'EXPO_PUBLIC_ARTIFACT_DEV_ORIGIN';
const DEV_ORIGIN = 'http://example.test:8099';

const THIRD_PARTY_R2_HOST = `${'0123'.repeat(8)}.r2.cloudflarestorage.com`;
const THIRD_PARTY_R2_URL = `https://${THIRD_PARTY_R2_HOST}`;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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

describe('isAllowedArtifactUrl storage origin', () => {
  it('accepts only Kilo\u2019s pinned R2 origin over https', () => {
    expect(isAllowedArtifactUrl(`${R2_URL}/a.png`)).toBe(true);
    expect(isAllowedArtifactUrl(`${R2_URL}:443/a.png`)).toBe(true);
    expect(isAllowedArtifactUrl(`https://${R2_HOST.toUpperCase()}/a.png`)).toBe(true);
  });

  it.each<[string, string]>([
    ['a third-party R2 account', `${THIRD_PARTY_R2_URL}/a.png`],
    ['a subdomain of the pinned origin', `https://sub.${R2_HOST}/a.png`],
    ['a lookalike suffix', `https://${R2_HOST}.outside.example/a.png`],
    ['cleartext http', `http://${R2_HOST}/a.png`],
    ['a non-default port', `https://${R2_HOST}:8443/a.png`],
    ['userinfo', `https://user@${R2_HOST}/a.png`],
  ])('rejects %s', (_label, url) => {
    expect(isAllowedArtifactUrl(url)).toBe(false);
  });

  it('rejects redirects to third-party R2 accounts but allows relative redirects', () => {
    expect(resolveAllowedRedirectTarget(`${R2_URL}/a.bin`, 'b.bin')).toBe(`${R2_URL}/b.bin`);
    expect(
      resolveAllowedRedirectTarget(`${R2_URL}/a.bin`, `${THIRD_PARTY_R2_URL}/b.bin`)
    ).toBeNull();
    expect(
      resolveAllowedRedirectTarget(`${R2_URL}/a.bin`, `//${THIRD_PARTY_R2_HOST}/b.bin`)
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
