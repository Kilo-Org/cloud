import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  isAllowedArtifactUrl,
  parseHttpUrlAuthority,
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

describe('parseHttpUrlAuthority', () => {
  it('returns null when the authority contains a backslash', () => {
    expect(parseHttpUrlAuthority(`https://${R2_HOST}\\@example.test/path`)).toBeNull();
    expect(parseHttpUrlAuthority(`https://${R2_HOST}\\example.test/path`)).toBeNull();
  });

  it('keeps accepting backslashes in the path, query, or fragment', () => {
    expect(parseHttpUrlAuthority(`https://${R2_HOST}/a\\b`)).toMatchObject({
      protocol: 'https',
      hostname: R2_HOST,
    });
    expect(parseHttpUrlAuthority(`https://${R2_HOST}/a?x=\\`)).toMatchObject({
      hostname: R2_HOST,
    });
    expect(parseHttpUrlAuthority(`https://${R2_HOST}/a#\\`)).toMatchObject({ hostname: R2_HOST });
  });
});

describe('isAllowedArtifactUrl backslash authorities', () => {
  it('rejects a backslash in the authority', () => {
    expect(isAllowedArtifactUrl(`https://${R2_HOST}\\@example.test/path`)).toBe(false);
    expect(isAllowedArtifactUrl(`https://example.test\\@${R2_HOST}/path`)).toBe(false);
  });

  it('accepts a backslash only in the path, query, or fragment', () => {
    expect(isAllowedArtifactUrl(`https://${R2_HOST}/a\\b`)).toBe(true);
    expect(isAllowedArtifactUrl(`https://${R2_HOST}/a?x=\\`)).toBe(true);
    expect(isAllowedArtifactUrl(`https://${R2_HOST}/a#\\`)).toBe(true);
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

  it('returns null for a target whose authority contains a backslash', () => {
    expect(
      resolveAllowedRedirectTarget(
        `${R2_URL}/attachments/a.bin`,
        `https://${R2_HOST}\\@example.test/a.bin`
      )
    ).toBeNull();
    expect(
      resolveAllowedRedirectTarget(
        `${R2_URL}/attachments/a.bin`,
        `//${R2_HOST}\\@example.test/a.bin`
      )
    ).toBeNull();
    expect(
      resolveAllowedRedirectTarget(`https://${R2_HOST}\\@example.test/a.bin`, 'b.bin')
    ).toBeNull();
  });

  it('returns null for a scheme-relative target with a backslash in its authority and a URL in its query', () => {
    expect(
      resolveAllowedRedirectTarget(
        `${R2_URL}/attachments/a.bin`,
        `//${R2_HOST}\\@example.test/a.bin?u=https://example.test`
      )
    ).toBeNull();
  });

  it('still follows a relative redirect whose query carries a URL and a backslash', () => {
    expect(
      resolveAllowedRedirectTarget(
        `${R2_URL}/attachments/a.bin`,
        String.raw`/next?u=https://example.test\x`
      )
    ).toBe(`${R2_URL}/next?u=https://example.test/x`);
  });

  it('still follows a relative redirect with a backslash in the path', () => {
    expect(resolveAllowedRedirectTarget(`${R2_URL}/attachments/a.bin`, String.raw`dir\b.bin`)).toBe(
      `${R2_URL}/attachments/dir/b.bin`
    );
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
