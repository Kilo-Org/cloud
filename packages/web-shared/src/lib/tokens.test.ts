import { describe, test, expect } from '@jest/globals';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import jwt from 'jsonwebtoken';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import {
  readDedicatedOrNextAuthSecret,
  readKiloBearerSecret,
  readNextAuthSecret,
  validateAuthorizationHeader,
  isRejectedCredentialReason,
} from './tokens';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  markStsTransportLoadFailure,
  stsSecretReadFailureReason,
} from '@kilocode/web-shared/lib/sts-secret-read-failure';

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

test('the replacement read error keeps the STS failure code and drops its cause', async () => {
  const { SecretUnavailableError } = await import('@kilocode/secrets-client');
  const previousRead = globalThis.__kilocodeServerSecretRead;
  const read = jest.fn<Promise<string>, [string, string]>().mockRejectedValue(
    new SecretUnavailableError('unavailable', {
      cause: new SyntaxError('fixture diagnostics'),
      code: 'timeout',
      retryAfterSeconds: 30,
    })
  );
  installServerSecretRead(
    Object.assign(read, { fromSts: (name: string) => name === 'NEXTAUTH_SECRET' })
  );
  try {
    const failure = readNextAuthSecret();
    await expect(failure).rejects.toMatchObject({
      reason: 'unavailable',
      code: 'timeout',
      retryAfterSeconds: 30,
    });
    await expect(failure).rejects.not.toHaveProperty('cause');
  } finally {
    globalThis.__kilocodeServerSecretRead = previousRead;
  }
});

describe('readNextAuthSecret failure reasons', () => {
  const cases: [string, () => Promise<string>][] = [
    ['unavailable', () => Promise.reject(new SecretUnavailableError('unavailable'))],
    ['denied', () => Promise.reject(new SecretUnavailableError('denied'))],
    ['missing', async () => '   '],
    [
      'load',
      () => {
        const failure = new Error('The STS secret transport did not load in time');
        markStsTransportLoadFailure(failure);
        return Promise.reject(failure);
      },
    ],
    ['transport', () => Promise.reject(new Error('unclassified read failure'))],
  ];

  test.each(cases)('keeps the %s reason', async (reason, read) => {
    const previousRead = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(Object.assign(() => read(), { fromSts: () => true }));
    try {
      const failure = await readNextAuthSecret().catch(error => error);
      expect(stsSecretReadFailureReason(failure)).toBe(reason);
      if (reason === 'unavailable' || reason === 'denied') {
        expect(failure).toMatchObject({ name: 'SecretUnavailableError', reason });
      }
    } finally {
      globalThis.__kilocodeServerSecretRead = previousRead;
    }
  });

  test('keeps the replacement message of a refused or unclassified read', async () => {
    const previousRead = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(
      Object.assign(() => Promise.reject(new SecretUnavailableError('denied')), {
        fromSts: () => true,
      })
    );
    try {
      await expect(readNextAuthSecret()).rejects.toMatchObject({
        name: 'SecretUnavailableError',
        reason: 'denied',
      });
    } finally {
      globalThis.__kilocodeServerSecretRead = previousRead;
    }

    installServerSecretRead(
      Object.assign(() => Promise.reject(new Error('raw read text')), { fromSts: () => true })
    );
    try {
      await expect(readNextAuthSecret()).rejects.toThrow(
        /^The Web token signer is not configured$/
      );
    } finally {
      globalThis.__kilocodeServerSecretRead = previousRead;
    }
  });
});

describe('readDedicatedOrNextAuthSecret', () => {
  const nextAuth = 'fixture-nextauth-secret';
  const dedicatedName = 'FIXTURE_DEDICATED_SECRET';

  async function withRead(
    dedicated: () => Promise<string>,
    run: (read: jest.Mock<Promise<string>, [string, string]>) => Promise<void>
  ): Promise<void> {
    const previousRead = globalThis.__kilocodeServerSecretRead;
    const read = jest
      .fn<Promise<string>, [string, string]>()
      .mockImplementation((name: string) =>
        name === dedicatedName ? dedicated() : Promise.resolve(nextAuth)
      );
    installServerSecretRead(
      Object.assign(read, { fromSts: (name: string) => name === 'NEXTAUTH_SECRET' })
    );
    try {
      await run(read);
    } finally {
      globalThis.__kilocodeServerSecretRead = previousRead;
    }
  }

  test('uses the dedicated secret when one is provisioned', async () => {
    await withRead(
      () => Promise.resolve('fixture-dedicated-secret'),
      async () => {
        await expect(readDedicatedOrNextAuthSecret(dedicatedName)).resolves.toBe(
          'fixture-dedicated-secret'
        );
      }
    );
  });

  test.each(['missing', 'blank'] as const)(
    'falls back to NEXTAUTH_SECRET when the dedicated secret is %s',
    async failure => {
      const { SecretUnavailableError } = await import('@kilocode/secrets-client');
      await withRead(
        () =>
          failure === 'missing'
            ? Promise.reject(new SecretUnavailableError('missing', { secretName: dedicatedName }))
            : Promise.resolve(' \t '),
        async read => {
          await expect(readDedicatedOrNextAuthSecret(dedicatedName)).resolves.toBe(nextAuth);
          expect(read).toHaveBeenCalledWith('NEXTAUTH_SECRET', '');
        }
      );
    }
  );

  test.each(['denied', 'not_granted', 'unavailable'] as const)(
    'rethrows a %s dedicated read failure instead of falling back',
    async reason => {
      const { SecretUnavailableError } = await import('@kilocode/secrets-client');
      await withRead(
        () => Promise.reject(new SecretUnavailableError(reason, { secretName: dedicatedName })),
        async read => {
          await expect(readDedicatedOrNextAuthSecret(dedicatedName)).rejects.toMatchObject({
            reason,
          });
          expect(read).not.toHaveBeenCalledWith('NEXTAUTH_SECRET', expect.anything());
        }
      );
    }
  );

  test('rethrows an unclassified dedicated read failure instead of falling back', async () => {
    const failure = new Error('fixture transport failure');
    await withRead(
      () => Promise.reject(failure),
      async read => {
        await expect(readDedicatedOrNextAuthSecret(dedicatedName)).rejects.toBe(failure);
        expect(read).not.toHaveBeenCalledWith('NEXTAUTH_SECRET', expect.anything());
      }
    );
  });
});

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
