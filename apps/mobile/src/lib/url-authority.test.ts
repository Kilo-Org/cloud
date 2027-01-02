import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  formatHttpUrlHost,
  isAllowedArtifactUrl,
  isPublicHttpsUrl,
  isSameOriginPathUrl,
  parseHttpUrlAuthority,
  resolveAllowedRedirectTarget,
} from './url-authority';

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

describe('parseHttpUrlAuthority', () => {
  it('rejects backslashes in the authority', () => {
    const backslash = String.fromCodePoint(92);
    expect(parseHttpUrlAuthority(`https://example.com${backslash}@example.org/a.png`)).toBeNull();
    expect(parseHttpUrlAuthority(`https://example.com${backslash}x@example.org/a.png`)).toBeNull();
    expect(parseHttpUrlAuthority(`https://${R2_HOST}${backslash}@example.org/a.png`)).toBeNull();
  });

  it('keeps the authority when a backslash appears only after /, ?, or #', () => {
    const backslash = String.fromCodePoint(92);
    expect(parseHttpUrlAuthority(`https://example.com/a${backslash}b.png`)?.hostname).toBe(
      'example.com'
    );
    expect(parseHttpUrlAuthority(`https://example.com?a=${backslash}`)?.hostname).toBe(
      'example.com'
    );
    expect(parseHttpUrlAuthority(`https://example.com#a${backslash}`)?.hostname).toBe(
      'example.com'
    );
  });
});

describe('formatHttpUrlHost', () => {
  const base = { hasUserInfo: false };

  it('drops protocol default ports and keeps non-default ports', () => {
    expect(
      formatHttpUrlHost({ ...base, protocol: 'https', hostname: 'example.com', port: '443' })
    ).toBe('example.com');
    expect(
      formatHttpUrlHost({ ...base, protocol: 'http', hostname: 'example.com', port: '80' })
    ).toBe('example.com');
    expect(
      formatHttpUrlHost({ ...base, protocol: 'https', hostname: 'example.com', port: '8443' })
    ).toBe('example.com:8443');
    expect(
      formatHttpUrlHost({ ...base, protocol: 'http', hostname: 'example.com', port: '443' })
    ).toBe('example.com:443');
  });

  it('keeps a bracketed IPv6 host and its non-default port', () => {
    const hostname = `[${['2001', 'db8', '', '1'].join(':')}]`;
    expect(
      formatHttpUrlHost({
        ...base,
        protocol: 'https',
        hostname,
        port: '8443',
      })
    ).toBe(`${hostname}:8443`);
  });

  it('returns the hostname when the authority carries no port', () => {
    expect(
      formatHttpUrlHost({ ...base, protocol: 'https', hostname: 'example.com', port: '' })
    ).toBe('example.com');
  });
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
    'https://[2001:10::1]/a',
    'https://[2001:20::1]/a',
    'https://[2001:40::1]/a',
    'https://[2001:100::1]/a',
    'https://[2001:1ff::1]/a',
    'https://[3fff::1]/a',
    'https://[4000::1]/a',
    `https://${[192, 31, 196, 1].join('.')}/a`,
    `https://${[192, 52, 193, 1].join('.')}/a`,
    `https://${[192, 175, 48, 1].join('.')}/a`,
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
    `https://example.com${String.fromCodePoint(92)}@example.org/a`,
    `https://example.com${String.fromCodePoint(92)}x@example.org/a`,
  ])('refuses %j', url => {
    expect(isPublicHttpsUrl(url)).toBe(false);
  });
});

describe('resolveAllowedRedirectTarget', () => {
  it('refuses redirects whose authority carries a backslash', () => {
    const backslash = String.fromCodePoint(92);
    expect(
      resolveAllowedRedirectTarget(
        `${R2_URL}/a.bin`,
        `https://${R2_HOST}${backslash}@example.org/b.bin`
      )
    ).toBeNull();
  });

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

describe('isSameOriginPathUrl', () => {
  const ORIGIN_HOST = 'app.kilo.ai';
  const ORIGIN = `https://${ORIGIN_HOST}`;
  const PATH = '/passkey-approval';

  it('accepts the configured origin and exact path with query or fragment', () => {
    expect(isSameOriginPathUrl(`${ORIGIN}${PATH}?request=1`, ORIGIN, PATH)).toBe(true);
    expect(isSameOriginPathUrl(`${ORIGIN}${PATH}#done`, ORIGIN, PATH)).toBe(true);
    expect(isSameOriginPathUrl('https://APP.KILO.AI:443/passkey-approval', ORIGIN, PATH)).toBe(
      true
    );
    expect(isSameOriginPathUrl(`${ORIGIN}?x=1`, ORIGIN, '/')).toBe(true);
    expect(isSameOriginPathUrl(`${ORIGIN}#done`, ORIGIN, '/')).toBe(true);
    expect(
      isSameOriginPathUrl(
        'http://app.example.test:3000/passkey-approval?request=1',
        'http://app.example.test:3000',
        PATH
      )
    ).toBe(true);
  });

  it.each([
    ['a different origin', 'https://evil.example/passkey-approval?request=1'],
    ['a downgraded scheme', 'http://app.kilo.ai/passkey-approval?request=1'],
    ['a different port', 'https://app.kilo.ai:8443/passkey-approval?request=1'],
    [
      'an authority backslash',
      `https://app.kilo.ai${String.fromCodePoint(92)}@evil.example/passkey-approval`,
    ],
    [
      'an ideographic full stop host separator',
      'https://app\u3002kilo\u3002ai/passkey-approval?request=1',
    ],
    [
      'a fullwidth full stop host separator',
      'https://app\uFF0Ekilo\uFF0Eai/passkey-approval?request=1',
    ],
    [
      'a halfwidth ideographic full stop host separator',
      'https://app\uFF61kilo\uFF61ai/passkey-approval?request=1',
    ],
    ['an unrelated path', 'https://app.kilo.ai/other'],
    ['a subpath', 'https://app.kilo.ai/passkey-approval/extra'],
    ['a trailing slash', 'https://app.kilo.ai/passkey-approval/'],
    ['a parent segment', 'https://app.kilo.ai/passkey-approval/../other'],
    ['an encoded slash', 'https://app.kilo.ai/passkey-approval%2Fextra'],
  ])('refuses %s', (_label, url) => {
    expect(isSameOriginPathUrl(url, ORIGIN, PATH)).toBe(false);
  });

  it('refuses userinfo on the request URL', () => {
    expect(
      isSameOriginPathUrl(`https://user@${ORIGIN_HOST}/passkey-approval?request=1`, ORIGIN, PATH)
    ).toBe(false);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['malformed', 'not-a-url'],
    ['unsupported scheme', 'ftp://app.kilo.ai'],
  ])('fails closed for a %s expected origin', (_label, expectedOrigin) => {
    expect(isSameOriginPathUrl(`${ORIGIN}${PATH}`, expectedOrigin as unknown as string, PATH)).toBe(
      false
    );
  });

  it('fails closed for an expected origin carrying userinfo', () => {
    expect(isSameOriginPathUrl(`${ORIGIN}${PATH}`, `https://user@${ORIGIN_HOST}`, PATH)).toBe(
      false
    );
  });

  it.each([
    ['an ideographic full stop', 'https://app\u3002kilo\u3002ai'],
    ['a fullwidth full stop', 'https://app\uFF0Ekilo\uFF0Eai'],
    ['a halfwidth ideographic full stop', 'https://app\uFF61kilo\uFF61ai'],
  ])('refuses an expected origin using %s against an ASCII URL', (_label, expectedOrigin) => {
    expect(isSameOriginPathUrl(`${ORIGIN}${PATH}`, expectedOrigin, PATH)).toBe(false);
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
    [
      'a backslash before userinfo',
      `https://${R2_HOST}${String.fromCodePoint(92)}@example.org/a.png`,
    ],
    [
      'a backslash after a lookalike host',
      `https://example.com${String.fromCodePoint(92)}x@${R2_HOST}/a.png`,
    ],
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
