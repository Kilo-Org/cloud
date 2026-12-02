import { describe, test, expect } from '@jest/globals';
import jwt from 'jsonwebtoken';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import {
  readKiloBearerSecret,
  validateAuthorizationHeader,
  isRejectedCredentialReason,
} from './tokens';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

test('uses the selected bearer key only for signed callers', async () => {
  const secret = 'fixture-selected-bearer-key';
  const token = jwt.sign(
    { env: process.env.NODE_ENV, kiloUserId: 'signed-test-user', version: KILO_TOKEN_VERSION },
    secret,
    { algorithm: 'HS256' }
  );
  const headers = new Headers({ authorization: `Bearer ${token}` });
  const previousRead = globalThis.__kilocodeServerSecretRead;
  const read = jest.fn<Promise<string>, [string, string]>().mockResolvedValue(secret);
  installServerSecretRead(
    Object.assign(read, { fromSts: (name: string) => name === 'NEXTAUTH_SECRET' })
  );
  try {
    await readKiloBearerSecret(null);
    await readKiloBearerSecret('anonymous');
    await expect(validateAuthorizationHeader(new Headers())).resolves.toMatchObject({
      reason: 'missing_credentials',
    });
    await expect(
      validateAuthorizationHeader(new Headers({ authorization: 'Bearer anonymous' }))
    ).resolves.toMatchObject({ reason: 'missing_credentials' });
    expect(read).not.toHaveBeenCalled();
    const selected = await readKiloBearerSecret(token);
    expect(read).toHaveBeenCalledWith('NEXTAUTH_SECRET', '');
    await expect(validateAuthorizationHeader(headers, { secret: selected })).resolves.toMatchObject(
      {
        kiloUserId: 'signed-test-user',
      }
    );
    expect(read).toHaveBeenCalledTimes(1);
    await expect(validateAuthorizationHeader(headers)).resolves.toMatchObject({
      kiloUserId: 'signed-test-user',
    });
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    globalThis.__kilocodeServerSecretRead = previousRead;
  }
});

test.each(['blank', 'denied'])(
  'never falls back to env after a %s selected read',
  async failure => {
    const token = jwt.sign(
      { env: process.env.NODE_ENV, kiloUserId: 'env-test-user', version: KILO_TOKEN_VERSION },
      getEnvVariable('NEXTAUTH_SECRET'),
      { algorithm: 'HS256' }
    );
    const headers = new Headers({ authorization: `Bearer ${token}` });
    const previousRead = globalThis.__kilocodeServerSecretRead;
    const read = jest.fn<Promise<string>, [string, string]>();
    if (failure === 'blank') read.mockResolvedValue(' \t ');
    else read.mockRejectedValue(new Error('private provider diagnostics'));
    installServerSecretRead(
      Object.assign(read, { fromSts: (name: string) => name === 'NEXTAUTH_SECRET' })
    );
    try {
      await expect(validateAuthorizationHeader(headers)).resolves.toMatchObject({
        reason: 'invalid_token',
        error: expect.stringMatching(/^Invalid token \(.*\)$/),
      });
      expect(read).toHaveBeenCalledWith('NEXTAUTH_SECRET', '');
    } finally {
      globalThis.__kilocodeServerSecretRead = previousRead;
    }
  }
);

describe('validateAuthorizationHeader (C15 device-session compatibility)', () => {
  test('accepts a signed Bearer JWT carrying deviceSessionId', async () => {
    const token = jwt.sign(
      {
        env: process.env.NODE_ENV,
        kiloUserId: 'test-user-c15',
        apiTokenPepper: 'test-pepper',
        version: KILO_TOKEN_VERSION,
        deviceSessionId: 'device-session-c15-test',
      },
      getEnvVariable('NEXTAUTH_SECRET'),
      { algorithm: 'HS256', expiresIn: '5y' }
    );

    const headers = new Headers();
    headers.set('authorization', `Bearer ${token}`);

    const result = await validateAuthorizationHeader(headers);

    expect(result.error).toBeUndefined();
    expect(result.kiloUserId).toBe('test-user-c15');
    expect(result.apiTokenPepper).toBe('test-pepper');
    expect(result.deviceSessionId).toBe('device-session-c15-test');
  });

  test('preserves the deviceSessionId claim on the validated payload', async () => {
    const deviceSessionId = 'device-session-preserved';
    const token = jwt.sign(
      {
        env: process.env.NODE_ENV,
        kiloUserId: 'test-user-c15',
        apiTokenPepper: 'test-pepper',
        version: KILO_TOKEN_VERSION,
        deviceSessionId,
      },
      getEnvVariable('NEXTAUTH_SECRET'),
      { algorithm: 'HS256', expiresIn: '5y' }
    );

    const headers = new Headers();
    headers.set('authorization', `Bearer ${token}`);

    const result = await validateAuthorizationHeader(headers);

    expect(result.error).toBeUndefined();
    expect(result.deviceSessionId).toBe(deviceSessionId);
  });

  test('leaves deviceSessionId undefined when the token has no claim', async () => {
    const token = jwt.sign(
      {
        env: process.env.NODE_ENV,
        kiloUserId: 'test-user-c15',
        apiTokenPepper: 'test-pepper',
        version: KILO_TOKEN_VERSION,
      },
      getEnvVariable('NEXTAUTH_SECRET'),
      { algorithm: 'HS256', expiresIn: '5y' }
    );

    const headers = new Headers();
    headers.set('authorization', `Bearer ${token}`);

    const result = await validateAuthorizationHeader(headers);

    expect(result.error).toBeUndefined();
    expect(result.deviceSessionId).toBeUndefined();
  });
});

describe('the anonymous bearer sentinel', () => {
  test('means no credential, not a refused one', async () => {
    // The Kilo clients send `apiKey: "anonymous"` when nobody is signed in.
    // Failing that request closed would take the free tier down with it.
    const result = await validateAuthorizationHeader(
      new Headers({ authorization: 'Bearer anonymous' })
    );

    expect(result.reason).toBe('missing_credentials');
    expect(isRejectedCredentialReason(result.reason)).toBe(false);
  });

  test('does not swallow a real token that merely starts the same way', async () => {
    const result = await validateAuthorizationHeader(
      new Headers({ authorization: 'Bearer anonymous-ish-token' })
    );

    expect(result.reason).toBe('invalid_token');
    expect(isRejectedCredentialReason(result.reason)).toBe(true);
  });
});

describe('isRejectedCredentialReason', () => {
  test.each([
    ['missing_credentials', false],
    ['invalid_token', true],
    ['token_version_outdated', true],
    ['runtime_attestation_required', true],
    ['audience_not_allowed', true],
    ['a_reason_added_later', true],
    [undefined, true],
  ])('%s -> %s', (reason, expected) => {
    // Only the absence of a credential may continue anonymously. Every other
    // reason, including one this version does not know, fails the request.
    expect(isRejectedCredentialReason(reason)).toBe(expected);
  });
});

describe('the verified payload schema', () => {
  const validClaims = {
    env: process.env.NODE_ENV,
    kiloUserId: 'test-user-schema',
    apiTokenPepper: 'test-pepper',
    version: KILO_TOKEN_VERSION,
  };

  const validate = (claims: Record<string, unknown>) => {
    const token = jwt.sign(claims, getEnvVariable('NEXTAUTH_SECRET'), {
      algorithm: 'HS256',
      expiresIn: '5y',
    });
    return validateAuthorizationHeader(new Headers({ authorization: `Bearer ${token}` }));
  };

  test('accepts a token whose claims match the schema', async () => {
    const result = await validate(validClaims);

    expect(result.error).toBeUndefined();
    expect(result.kiloUserId).toBe('test-user-schema');
  });

  test('refuses a token whose kiloUserId is not a string', async () => {
    expect((await validate({ ...validClaims, kiloUserId: 42 })).reason).toBe('invalid_token');
  });

  test('refuses a token with no version claim', async () => {
    expect(
      (await validate({ env: process.env.NODE_ENV, kiloUserId: 'test-user-schema' })).reason
    ).toBe('invalid_token');
  });

  test('refuses a token whose organizationId is not a string', async () => {
    expect((await validate({ ...validClaims, organizationId: 7 })).reason).toBe('invalid_token');
  });

  test('refuses a token whose internalApiUse is not a boolean', async () => {
    expect((await validate({ ...validClaims, internalApiUse: 'true' })).reason).toBe(
      'invalid_token'
    );
  });

  test('leaves an outdated version to the version refusal', async () => {
    expect((await validate({ ...validClaims, version: KILO_TOKEN_VERSION - 1 })).reason).toBe(
      'token_version_outdated'
    );
  });

  test('keeps an unknown claim and leaves the audience check to its own rules', async () => {
    const result = await validate({ ...validClaims, someFutureClaim: 'x' });

    expect(result.error).toBeUndefined();
    expect(result.kiloUserId).toBe('test-user-schema');
  });

  test('does not decide a null audience in the schema', async () => {
    // The audience policy refuses a null audience on its own; the schema only
    // has to let the claim through so that check stays reachable.
    expect((await validate({ ...validClaims, aud: null })).reason).toBe('audience_not_allowed');
  });
});

describe('an expired legacy token', () => {
  const claims = {
    env: process.env.NODE_ENV,
    kiloUserId: 'test-user-expiry',
    apiTokenPepper: 'test-pepper',
    version: KILO_TOKEN_VERSION,
  };
  const anHourAgo = () => Math.floor(Date.now() / 1000) - 3600;

  const sign = (
    payload: Record<string, unknown>,
    secret: string = getEnvVariable('NEXTAUTH_SECRET'),
    algorithm: jwt.Algorithm = 'HS256'
  ) => jwt.sign({ iat: anHourAgo() - 60, ...payload }, secret, { algorithm });

  const validate = (token: string) =>
    validateAuthorizationHeader(new Headers({ authorization: `Bearer ${token}` }));

  test('is refused as an invalid token that carries the verified-expiry flag', async () => {
    const result = await validate(sign({ ...claims, exp: anHourAgo() }));

    expect(result).toEqual({
      error: expect.stringMatching(/^Invalid token \([0-9a-f-]{36}\)$/),
      reason: 'invalid_token',
      tokenExpired: true,
    });
    expect(isRejectedCredentialReason(result.reason)).toBe(true);
  });

  test('is never flagged when its signature does not verify', async () => {
    const result = await validate(sign({ ...claims, exp: anHourAgo() }, 'another-secret'));

    expect(result.reason).toBe('invalid_token');
    expect(result).not.toHaveProperty('tokenExpired');
    expect(result.kiloUserId).toBeUndefined();
  });

  test('is never flagged when its signature was tampered with', async () => {
    const [header, , signature] = sign({ ...claims, exp: anHourAgo() }).split('.');
    const payload = Buffer.from(JSON.stringify({ ...claims, exp: anHourAgo() + 1 })).toString(
      'base64url'
    );

    const result = await validate(`${header}.${payload}.${signature}`);

    expect(result.reason).toBe('invalid_token');
    expect(result).not.toHaveProperty('tokenExpired');
  });

  test('is never flagged when it is signed with an algorithm the verifier refuses', async () => {
    const result = await validate(
      sign({ ...claims, exp: anHourAgo() }, getEnvVariable('NEXTAUTH_SECRET'), 'HS512')
    );

    expect(result.reason).toBe('invalid_token');
    expect(result).not.toHaveProperty('tokenExpired');
  });

  test('is never flagged when its claims are not a Kilo token', async () => {
    const result = await validate(sign({ ...claims, kiloUserId: 42, exp: anHourAgo() }));

    expect(result.reason).toBe('invalid_token');
    expect(result).not.toHaveProperty('tokenExpired');
  });

  test('is never flagged when it is unsigned', async () => {
    const result = await validate(
      jwt.sign({ iat: anHourAgo() - 60, ...claims, exp: anHourAgo() }, null, { algorithm: 'none' })
    );

    expect(result.reason).toBe('invalid_token');
    expect(result).not.toHaveProperty('tokenExpired');
  });

  test.each([
    ['an audience the route does not accept', { aud: 'kilo-gateway' }],
    ['an outdated version', { version: KILO_TOKEN_VERSION - 1 }],
    ['a Cloud Agent authority claim', { cloudAgentAuthority: { ownerId: 'test-user-expiry' } }],
    [
      'a runtime authorization claim',
      { runtimeAuthorization: { resourceKind: 'cloud-agent-next' } },
    ],
  ])('is refused without the flag when it carries %s', async (_label, extra) => {
    const result = await validate(sign({ ...claims, ...extra, exp: anHourAgo() }));

    expect(result.reason).toBe('invalid_token');
    expect(result).not.toHaveProperty('tokenExpired');
  });

  test('is refused without the flag when it has no user pepper claim', async () => {
    const { apiTokenPepper: _omitted, ...pepperless } = claims;

    const result = await validate(sign({ ...pepperless, exp: anHourAgo() }));

    expect(result.reason).toBe('invalid_token');
    expect(result).not.toHaveProperty('tokenExpired');
  });

  test('on a dual-mode route, is refused without the flag when it names two audiences', async () => {
    const token = sign({ ...claims, aud: ['kilo-api', 'kilo-gateway'], exp: anHourAgo() });
    const headers = new Headers({ authorization: `Bearer ${token}` });

    const strict = await validateAuthorizationHeader(headers, { singleLegacyAudience: true });
    expect(strict.reason).toBe('invalid_token');
    expect(strict).not.toHaveProperty('tokenExpired');
    // Where the existing rule admits such a token while it lives, its expiry is reported.
    expect(await validateAuthorizationHeader(headers)).toMatchObject({ tokenExpired: true });
  });

  test('a valid token is admitted without the flag', async () => {
    const result = await validate(sign({ ...claims, exp: anHourAgo() + 7200 }));

    expect(result.error).toBeUndefined();
    expect(result.kiloUserId).toBe('test-user-expiry');
    expect(result).not.toHaveProperty('tokenExpired');
  });
});

describe('the single-audience rule of a dual-mode opted-in route', () => {
  const claims = {
    env: process.env.NODE_ENV,
    kiloUserId: 'test-user-audience',
    apiTokenPepper: 'test-pepper',
    version: KILO_TOKEN_VERSION,
  };

  const validate = (aud: unknown, singleLegacyAudience?: boolean) => {
    const token = jwt.sign(
      aud === undefined ? claims : { ...claims, aud },
      getEnvVariable('NEXTAUTH_SECRET'),
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    return validateAuthorizationHeader(new Headers({ authorization: `Bearer ${token}` }), {
      singleLegacyAudience,
    });
  };

  test.each([
    ['no audience', undefined],
    ['the expected audience', 'kilo-api'],
    ['a one-element array of it', ['kilo-api']],
  ])('admits %s', async (_label, aud) => {
    const result = await validate(aud, true);

    expect(result.error).toBeUndefined();
    expect(result.kiloUserId).toBe('test-user-audience');
  });

  test('refuses a token the audience policy admitted that names more than one audience', async () => {
    const result = await validate(['kilo-api', 'kilo-gateway'], true);

    expect(result.reason).toBe('audience_not_allowed');
    expect(result.multipleAudiencesRefused).toBe(true);
    expect(result.kiloUserId).toBeUndefined();
  });

  test.each([
    ['the expected audience repeated', ['kilo-api', 'kilo-api']],
    ['another audience', 'kilo-gateway'],
    ['an array without the expected audience', ['kilo-gateway']],
  ])(
    'keeps the existing audience refusal for %s, with or without the option',
    async (_label, aud) => {
      for (const singleLegacyAudience of [true, undefined]) {
        const result = await validate(aud, singleLegacyAudience);

        expect(result.reason).toBe('audience_not_allowed');
        expect(result.multipleAudiencesRefused).toBeUndefined();
        expect(result.kiloUserId).toBeUndefined();
      }
    }
  );

  test('leaves a multi-audience token to the existing rule when the option is unset', async () => {
    expect((await validate(['kilo-api', 'kilo-gateway'])).error).toBeUndefined();
    expect((await validate(['kilo-api', 'kilo-gateway'], false)).error).toBeUndefined();
  });

  test('still checks the signature first', async () => {
    const forged = jwt.sign({ ...claims, aud: ['kilo-api', 'kilo-gateway'] }, 'another-secret', {
      algorithm: 'HS256',
    });

    const result = await validateAuthorizationHeader(
      new Headers({ authorization: `Bearer ${forged}` }),
      { singleLegacyAudience: true }
    );

    expect(result.reason).toBe('invalid_token');
  });
});
