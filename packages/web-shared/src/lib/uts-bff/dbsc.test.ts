import { describe, expect, test } from '@jest/globals';
import { createHash, createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import {
  DBSC_CHALLENGE_TTL_SECONDS,
  isSafeRsaExponent,
  DBSC_COOKIE_MAX_AGE_SECONDS,
  dbscChallengeHeader,
  dbscCookie,
  dbscOriginSupported,
  dbscRefreshScope,
  dbscRegistrationCookie,
  dbscRegistrationHeader,
  dbscRegistrationScope,
  dbscSessionInstructions,
  dbscTermination,
  expiredDbscCookies,
  mintDbscChallenge,
  mintDbscSessionIdentifier,
  openDbscSessionIdentifier,
  pendingDbscRegistration,
  readDbscHeaderString,
  verifyDbscChallenge,
  verifyDbscRefreshProof,
  verifyDbscRegistrationProof,
} from './dbsc';

const SECRET = 'test-only-dbsc-secret';
const APP = 'https://app.example.test';
const REGISTER_URL = `${APP}/api/auth/uts/dbsc/register`;
const REFRESH_URL = `${APP}/api/auth/uts/dbsc/refresh`;
const GENERATION = '0f6d0a6e-1c1d-4a3b-9b6e-8f0e4c2a1b11';
const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);

const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const otherEc = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const weakRsa = generateKeyPairSync('rsa', { modulusLength: 1024 });

function segment(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** A compact JWS as Chrome builds it; `header` overrides or adds header members. */
function signProof(
  privateKey: KeyObject,
  alg: 'ES256' | 'RS256',
  header: Record<string, unknown>,
  payload: Record<string, unknown>
): string {
  const input = `${segment({ alg, typ: 'dbsc+jwt', ...header })}.${segment(payload)}`;
  const signature = sign(
    'sha256',
    Buffer.from(input),
    alg === 'ES256' ? { key: privateKey, dsaEncoding: 'ieee-p1363' } : privateKey
  );
  return `${input}.${signature.toString('base64url')}`;
}

function jwkOf(publicKey: KeyObject) {
  return publicKey.export({ format: 'jwk' });
}

describe('registration header and challenges', () => {
  test('the registration header names both algorithms, the endpoint and an sf-string challenge', () => {
    const challenge = mintDbscChallenge(SECRET, dbscRegistrationScope(APP, GENERATION), NOW);
    expect(challenge).toMatch(/^[A-Za-z0-9_.-]+$/);
    expect(dbscRegistrationHeader(challenge)).toBe(
      `(ES256 RS256);path="/api/auth/uts/dbsc/register";challenge="${challenge}"`
    );
  });

  test('only an unexpired, unambiguous callback challenge can prompt registration', () => {
    const challenge = mintDbscChallenge(SECRET, dbscRegistrationScope(APP, GENERATION), NOW);
    const pending = `__Host-kilo-web-dbsc-pending=${challenge}`;
    const offer = (cookies: string, now = NOW) =>
      pendingDbscRegistration(SECRET, APP, GENERATION, cookies, now);
    const bound = dbscCookie(SECRET, APP, GENERATION, NOW).split(';')[0];
    const previous = dbscCookie(SECRET, APP, 'previous', NOW).split(';')[0];

    expect(offer(pending)).toBe(dbscRegistrationHeader(challenge));
    expect(offer(`${pending}; ${bound}`)).toBeNull();
    expect(offer(`${pending}; ${previous}`)).toBe(dbscRegistrationHeader(challenge));
    expect(offer(`${pending}; ${pending}`)).toBeNull();
    expect(offer('theme=dark')).toBeNull();
    expect(offer(`${pending}x`)).toBeNull();
    expect(offer(pending, NOW + DBSC_CHALLENGE_TTL_SECONDS * 1000)).toBeNull();
    expect(pendingDbscRegistration(SECRET, APP, 'next', pending, NOW)).toBeNull();
  });

  test('a challenge verifies for its own endpoint and generation until it expires', () => {
    const scope = dbscRegistrationScope(APP, GENERATION);
    const challenge = mintDbscChallenge(SECRET, scope, NOW);
    const ttl = DBSC_CHALLENGE_TTL_SECONDS * 1000;
    expect(verifyDbscChallenge(SECRET, challenge, scope, NOW)).toBe(true);
    expect(verifyDbscChallenge(SECRET, challenge, scope, NOW + ttl - 1000)).toBe(true);
    expect(verifyDbscChallenge(SECRET, challenge, scope, NOW + ttl)).toBe(false);
  });

  test('every challenge is unique', () => {
    const scope = dbscRegistrationScope(APP, GENERATION);
    expect(mintDbscChallenge(SECRET, scope, NOW)).not.toBe(mintDbscChallenge(SECRET, scope, NOW));
  });

  test('a tampered challenge is refused', () => {
    const scope = dbscRegistrationScope(APP, GENERATION);
    const challenge = mintDbscChallenge(SECRET, scope, NOW);
    const [expires, nonce, tag] = challenge.split('.');
    const flipped = `${tag.slice(0, -1)}${tag.endsWith('A') ? 'B' : 'A'}`;
    expect(verifyDbscChallenge(SECRET, `${expires}.${nonce}.${flipped}`, scope, NOW)).toBe(false);
    const extended = String(Number(expires) + 3600);
    expect(verifyDbscChallenge(SECRET, `${extended}.${nonce}.${tag}`, scope, NOW)).toBe(false);
    expect(verifyDbscChallenge(SECRET, `${expires}.${nonce}`, scope, NOW)).toBe(false);
  });

  test('a challenge is refused for another endpoint URL, generation or key', () => {
    const challenge = mintDbscChallenge(SECRET, dbscRegistrationScope(APP, GENERATION), NOW);
    expect(
      verifyDbscChallenge(SECRET, challenge, { audience: REFRESH_URL, binding: GENERATION }, NOW)
    ).toBe(false);
    expect(
      verifyDbscChallenge(
        SECRET,
        challenge,
        dbscRegistrationScope('https://evil.test', GENERATION),
        NOW
      )
    ).toBe(false);
    expect(
      verifyDbscChallenge(SECRET, challenge, dbscRegistrationScope(APP, 'user-other'), NOW)
    ).toBe(false);
    expect(
      verifyDbscChallenge('another-secret', challenge, dbscRegistrationScope(APP, GENERATION), NOW)
    ).toBe(false);
  });

  test('the refresh challenge header names the challenge and the session', () => {
    expect(dbscChallengeHeader('c.1', 'ES256.key.mac')).toBe('"c.1";id="ES256.key.mac"');
  });
});

describe('registration proofs', () => {
  const challenge = mintDbscChallenge(SECRET, dbscRegistrationScope(APP, GENERATION), NOW);

  test('an ES256 proof returns its key and the signed challenge', () => {
    const proof = signProof(
      ec.privateKey,
      'ES256',
      { jwk: jwkOf(ec.publicKey) },
      { aud: REGISTER_URL, jti: challenge }
    );
    const verified = verifyDbscRegistrationProof(proof, REGISTER_URL);
    expect(verified?.challenge).toBe(challenge);
    expect(verified?.publicKey.alg).toBe('ES256');
    expect(verified?.publicKey.key.export({ format: 'jwk' })).toEqual(jwkOf(ec.publicKey));
  });

  test('an RS256 proof returns its key and the signed challenge', () => {
    const proof = signProof(
      rsa.privateKey,
      'RS256',
      { jwk: jwkOf(rsa.publicKey) },
      { aud: REGISTER_URL, jti: challenge }
    );
    const verified = verifyDbscRegistrationProof(proof, REGISTER_URL);
    expect(verified?.challenge).toBe(challenge);
    expect(verified?.publicKey.alg).toBe('RS256');
  });

  test('a proof without `aud` (Chrome without the audience feature) is accepted', () => {
    const proof = signProof(
      ec.privateKey,
      'ES256',
      { jwk: jwkOf(ec.publicKey) },
      { jti: challenge }
    );
    expect(verifyDbscRegistrationProof(proof, REGISTER_URL)?.challenge).toBe(challenge);
  });

  test('`alg: none` is refused', () => {
    const input = `${segment({ alg: 'none', typ: 'dbsc+jwt', jwk: jwkOf(ec.publicKey) })}.${segment({ jti: challenge })}`;
    expect(verifyDbscRegistrationProof(`${input}.`, REGISTER_URL)).toBeNull();
    expect(verifyDbscRegistrationProof(`${input}.AAAA`, REGISTER_URL)).toBeNull();
  });

  test('HS256 is refused, even keyed with the server secret', () => {
    const input = `${segment({ alg: 'HS256', typ: 'dbsc+jwt', jwk: jwkOf(ec.publicKey) })}.${segment({ jti: challenge })}`;
    const tag = createHmac('sha256', SECRET).update(input).digest('base64url');
    expect(verifyDbscRegistrationProof(`${input}.${tag}`, REGISTER_URL)).toBeNull();
  });

  test('a proof signed by another key than its `jwk` is refused', () => {
    const proof = signProof(
      otherEc.privateKey,
      'ES256',
      { jwk: jwkOf(ec.publicKey) },
      { jti: challenge }
    );
    expect(verifyDbscRegistrationProof(proof, REGISTER_URL)).toBeNull();
  });

  test('an algorithm that does not match the key type is refused', () => {
    const proof = signProof(
      rsa.privateKey,
      'RS256',
      { jwk: jwkOf(ec.publicKey) },
      { jti: challenge }
    );
    expect(verifyDbscRegistrationProof(proof, REGISTER_URL)).toBeNull();
  });

  test.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['a wrong `typ`', { typ: 'JWT', jwk: jwkOf(ec.publicKey) }, { jti: challenge }],
    ['no `jwk`', {}, { jti: challenge }],
    ['a critical extension', { jwk: jwkOf(ec.publicKey), crit: ['exp'] }, { jti: challenge }],
    ['another audience', { jwk: jwkOf(ec.publicKey) }, { aud: REFRESH_URL, jti: challenge }],
    ['no `jti`', { jwk: jwkOf(ec.publicKey) }, { aud: REGISTER_URL }],
    ['a private `jwk`', { jwk: ec.privateKey.export({ format: 'jwk' }) }, { jti: challenge }],
  ])('a proof with %s is refused', (_case, header, payload) => {
    expect(
      verifyDbscRegistrationProof(signProof(ec.privateKey, 'ES256', header, payload), REGISTER_URL)
    ).toBeNull();
  });

  test('an RSA key under 2048 bits is refused', () => {
    const proof = signProof(
      weakRsa.privateKey,
      'RS256',
      { jwk: jwkOf(weakRsa.publicKey) },
      { jti: challenge }
    );
    expect(verifyDbscRegistrationProof(proof, REGISTER_URL)).toBeNull();
  });

  test('a forged e = 1 RSA registration proof (without the private key) is refused', () => {
    // With e = 1, sig^1 mod n == sig, so the raw PKCS#1 v1.5 padded SHA-256 DigestInfo would
    // verify in OpenSSL without any private key if isSafeRsaExponent did not reject e = 1.
    const forgedJwk = { ...jwkOf(rsa.publicKey), e: 'AQ' };
    const header = segment({ alg: 'RS256', typ: 'dbsc+jwt', jwk: forgedJwk });
    const body = segment({ jti: challenge });
    const signingInput = `${header}.${body}`;
    const digest = createHash('sha256').update(signingInput).digest();
    const sha256DigestInfoPrefix = Buffer.from('3031300d060960864801650304020105000420', 'hex');
    const digestInfo = Buffer.concat([sha256DigestInfoPrefix, digest]);
    const modulusBytes = Buffer.from(forgedJwk.n as string, 'base64url').length;
    const psLength = modulusBytes - digestInfo.length - 3;
    const forgedSig = Buffer.concat([
      Buffer.from([0x00, 0x01]),
      Buffer.alloc(psLength, 0xff),
      Buffer.from([0x00]),
      digestInfo,
    ]).toString('base64url');
    expect(verifyDbscRegistrationProof(`${signingInput}.${forgedSig}`, REGISTER_URL)).toBeNull();
  });

  test('a validly signed e = 3 RSA registration proof is refused', () => {
    const rsaE3 = generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 3 });
    const proof = signProof(
      rsaE3.privateKey,
      'RS256',
      { jwk: jwkOf(rsaE3.publicKey) },
      { jti: challenge }
    );
    expect(verifyDbscRegistrationProof(proof, REGISTER_URL)).toBeNull();
  });

  test('an RSA JWK whose exponent carries a non-canonical leading zero byte is refused', () => {
    // 0x00010001 equals 65537 so OpenSSL would verify the real signature if leading zeros passed.
    const paddedJwk = {
      ...jwkOf(rsa.publicKey),
      e: Buffer.from([0x00, 0x01, 0x00, 0x01]).toString('base64url'),
    };
    const proof = signProof(rsa.privateKey, 'RS256', { jwk: paddedJwk }, { jti: challenge });
    expect(verifyDbscRegistrationProof(proof, REGISTER_URL)).toBeNull();
  });

  test('isSafeRsaExponent enforces odd canonical exponents in [65537, 2^31 - 1]', () => {
    expect(isSafeRsaExponent('AQAB')).toBe(true); // 65537
    expect(isSafeRsaExponent('f____w')).toBe(true); // 2^31 - 1
    expect(isSafeRsaExponent('AQ')).toBe(false); // 1
    expect(isSafeRsaExponent('Aw')).toBe(false); // 3
    expect(isSafeRsaExponent('AQAA')).toBe(false); // 65536 (even)
    expect(isSafeRsaExponent('gAAAAA')).toBe(false); // 2^31 (above max)
    expect(isSafeRsaExponent('AAEAAQ')).toBe(false); // leading zero byte
    expect(isSafeRsaExponent('AQAB=')).toBe(false); // non-canonical padding
    expect(isSafeRsaExponent('')).toBe(false);
  });

  test('a validly signed proof over another challenge fails the challenge check', () => {
    const foreign = mintDbscChallenge(SECRET, dbscRegistrationScope(APP, 'user-other'), NOW);
    const proof = signProof(ec.privateKey, 'ES256', { jwk: jwkOf(ec.publicKey) }, { jti: foreign });
    const verified = verifyDbscRegistrationProof(proof, REGISTER_URL);
    expect(verified).not.toBeNull();
    expect(
      verifyDbscChallenge(
        SECRET,
        verified?.challenge ?? '',
        dbscRegistrationScope(APP, GENERATION),
        NOW
      )
    ).toBe(false);
  });

  test('a malformed proof is refused', () => {
    expect(verifyDbscRegistrationProof('not-a-jws', REGISTER_URL)).toBeNull();
    expect(verifyDbscRegistrationProof('a.b.c', REGISTER_URL)).toBeNull();
  });
});

describe('session identifiers and refresh proofs', () => {
  const ecIdentifier = mintDbscSessionIdentifier(
    SECRET,
    APP,
    { alg: 'ES256', key: ec.publicKey },
    GENERATION
  );
  const refreshChallenge = mintDbscChallenge(SECRET, dbscRefreshScope(APP, ecIdentifier), NOW);

  test('an identifier recovers the bound key and generation only on its issuing origin', () => {
    const decoded = openDbscSessionIdentifier(SECRET, APP, ecIdentifier);
    expect(decoded?.generation).toBe(GENERATION);
    expect(decoded?.publicKey.alg).toBe('ES256');
    expect(decoded?.publicKey.key.export({ format: 'jwk' })).toEqual(jwkOf(ec.publicKey));
    expect(
      openDbscSessionIdentifier(SECRET, 'https://other.example.test', ecIdentifier)
    ).toBeNull();
    expect(openDbscSessionIdentifier('another-secret', APP, ecIdentifier)).toBeNull();
  });

  test('an RS256 identifier round-trips its key', () => {
    const identifier = mintDbscSessionIdentifier(
      SECRET,
      APP,
      { alg: 'RS256', key: rsa.publicKey },
      GENERATION
    );
    const decoded = openDbscSessionIdentifier(SECRET, APP, identifier);
    expect(decoded?.generation).toBe(GENERATION);
    expect(decoded?.publicKey.key.export({ format: 'jwk' })).toEqual(jwkOf(rsa.publicKey));
  });

  test('a tampered or malformed identifier cannot name a bound key', () => {
    const replacement = ecIdentifier.startsWith('A') ? 'B' : 'A';
    expect(openDbscSessionIdentifier(SECRET, APP, replacement + ecIdentifier.slice(1))).toBeNull();
    expect(openDbscSessionIdentifier(SECRET, APP, 'session-id')).toBeNull();
  });

  test('a refresh proof signed by the bound key returns the signed challenge', () => {
    const binding = openDbscSessionIdentifier(SECRET, APP, ecIdentifier);
    if (binding === null) throw new Error('identifier did not open');
    const { publicKey } = binding;
    const proof = signProof(
      ec.privateKey,
      'ES256',
      {},
      { aud: REFRESH_URL, jti: refreshChallenge }
    );
    expect(verifyDbscRefreshProof(proof, publicKey, REFRESH_URL)?.challenge).toBe(refreshChallenge);
  });

  test('a refresh proof from another key, naming a key, or for another audience is refused', () => {
    const binding = openDbscSessionIdentifier(SECRET, APP, ecIdentifier);
    if (binding === null) throw new Error('identifier did not open');
    const { publicKey } = binding;
    const payload = { jti: refreshChallenge };
    expect(
      verifyDbscRefreshProof(
        signProof(otherEc.privateKey, 'ES256', {}, payload),
        publicKey,
        REFRESH_URL
      )
    ).toBeNull();
    expect(
      verifyDbscRefreshProof(
        signProof(ec.privateKey, 'ES256', { jwk: jwkOf(ec.publicKey) }, payload),
        publicKey,
        REFRESH_URL
      )
    ).toBeNull();
    expect(
      verifyDbscRefreshProof(
        signProof(ec.privateKey, 'ES256', {}, { ...payload, aud: REGISTER_URL }),
        publicKey,
        REFRESH_URL
      )
    ).toBeNull();
  });

  test('a registration challenge does not pass as a refresh challenge', () => {
    const registration = mintDbscChallenge(SECRET, dbscRegistrationScope(APP, GENERATION), NOW);
    expect(
      verifyDbscChallenge(SECRET, registration, dbscRefreshScope(APP, ecIdentifier), NOW)
    ).toBe(false);
  });
});

describe('bound cookie and session instructions', () => {
  test('the production cookie is a __Host- cookie the instructions describe exactly', () => {
    const setCookie = dbscCookie(SECRET, APP, GENERATION, NOW);
    const [pair, maxAge, ...attributes] = setCookie.split('; ');
    expect(pair).toMatch(/^__Host-kilo-web-dbsc=\d+\.[A-Za-z0-9_-]{43}$/);
    expect(maxAge).toBe(`Max-Age=${DBSC_COOKIE_MAX_AGE_SECONDS}`);
    const instructions = dbscSessionInstructions(APP, 'ES256.key.mac');
    expect(instructions).toEqual({
      session_identifier: 'ES256.key.mac',
      refresh_url: '/api/auth/uts/dbsc/refresh',
      scope: {
        origin: APP,
        include_site: false,
        scope_specification: [
          { type: 'exclude', path: '/_next' },
          { type: 'exclude', path: '/api/auth' },
        ],
      },
      credentials: [
        {
          type: 'cookie',
          name: '__Host-kilo-web-dbsc',
          attributes: 'Path=/; HttpOnly; Secure; SameSite=Lax',
        },
      ],
    });
    expect(attributes.join('; ')).toBe(instructions.credentials[0].attributes);
  });

  test('termination echoes the identifier with `continue: false`', () => {
    expect(dbscTermination('ES256.key.mac')).toEqual({
      session_identifier: 'ES256.key.mac',
      continue: false,
    });
  });

  test('sign-out expires only the DBSC cookies the request presented', () => {
    expect(expiredDbscCookies('theme=dark')).toEqual([]);
    expect(expiredDbscCookies(null)).toEqual([]);
    expect(expiredDbscCookies('__Host-kilo-web-dbsc=v')).toEqual([
      '__Host-kilo-web-dbsc=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax',
    ]);
    const pending = dbscRegistrationCookie(SECRET, APP, GENERATION).split(';')[0];
    expect(expiredDbscCookies(pending)).toEqual([
      '__Host-kilo-web-dbsc-pending=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict',
    ]);
  });
});

describe('request headers and origins', () => {
  test.each<[string | null, string | null]>([
    ['eyJh.eyJq.c2ln', 'eyJh.eyJq.c2ln'],
    ['"eyJh.eyJq.c2ln"', 'eyJh.eyJq.c2ln'],
    ['"session-id";p=1', 'session-id'],
    [' session-id ', 'session-id'],
    ['', null],
    ['""', null],
    ['"a\\"b"', null],
    ['a b', null],
    ['a;b', null],
    [null, null],
  ])('reads %j as %j', (value, expected) => {
    expect(readDbscHeaderString(value)).toBe(expected);
  });

  test.each<[string, boolean]>([
    ['https://app.kilo.ai', true],
    ['http://localhost:3000', true],
    ['http://127.0.0.1:3000', true],
    ['http://[::1]:3000', true],
    ['http://app.example.test', false],
  ])('DBSC applies to %s: %s', (origin, supported) => {
    expect(dbscOriginSupported(origin)).toBe(supported);
  });
});
