import { generateKeyPairSync } from 'node:crypto';
import { encryptKeyedEnvelope } from '@kilocode/encryption';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearGitHubKmsDekCache,
  createGitHubKmsDekCache,
  CredentialSelectionError,
  GitHubAppCredentialLifecycle,
  GitHubCredentialTemporaryError,
  invalidateGitHubKmsDekCacheForAuthorization,
  type AuthorizationRow,
} from './github-app-credential-lifecycle.js';
import {
  fakeKmsBinding,
  forbiddenSts,
  relabelKmsEnvelopeKey,
  tamperKmsEnvelope,
} from './kms-test-fixture';
import { testSts } from './sts-test-fixture';

const EGRESS_ORIGIN = 'https://egress.example.com';

/**
 * The user-token routes carry the long-lived App client secret, so they stay direct even when an
 * organization is enrolled in the shared GitHub egress.
 */
class TestLifecycle extends GitHubAppCredentialLifecycle {
  wipes = 0;

  protected override async prepareCredentialWriter(authorization: AuthorizationRow) {
    const writer = await super.prepareCredentialWriter(authorization);
    return {
      ...writer,
      wipe: () => {
        this.wipes += 1;
        writer.wipe();
      },
    };
  }

  refresh(clientId: string, clientSecret: string, refreshToken: string) {
    return this.requestAuthorizationRefresh({
      authorization: {} as AuthorizationRow,
      clientId,
      clientSecret,
      refreshToken,
    });
  }

  revoke(accessToken: string) {
    return this.revokeAuthorizationOnGitHub(accessToken);
  }

  refreshWithDb(db: unknown, candidate: AuthorizationRow) {
    return this.refreshAuthorizationWithLock(db as never, candidate);
  }

  decrypt(authorization: AuthorizationRow, kind: 'access' | 'refresh' | 'signing_key') {
    return this.decryptCredential(authorization, kind);
  }

  async encrypt(value: string, authorization: AuthorizationRow, kind: 'access' | 'refresh') {
    const writer = await this.prepareCredentialWriter(authorization);
    try {
      return await writer.seal(kind, value);
    } finally {
      writer.wipe();
    }
  }
}

function lifecycle(): TestLifecycle {
  return new TestLifecycle({
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    GITHUB_APP_CLIENT_ID: 'synthetic-client',
    STS: testSts({ GITHUB_APP_CLIENT_SECRET: 'synthetic-secret' }),
    GITHUB_EGRESS_ORIGIN: EGRESS_ORIGIN,
  } as unknown as CloudflareEnv);
}

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  clearGitHubKmsDekCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  clearGitHubKmsDekCache();
});

const credentialAad = (kind: string, userId = 'user-1') =>
  `github-user-authorization:v1:${userId}:standard:4242:${kind}`;

function authorizationRow(encrypted: {
  access?: string;
  refresh?: string;
  signing_key?: string;
}): AuthorizationRow {
  return {
    id: 'authorization_1',
    kilo_user_id: 'user-1',
    github_app_type: 'standard',
    github_user_id: '4242',
    access_token_encrypted: encrypted.access ?? 'unused',
    refresh_token_encrypted: encrypted.refresh ?? null,
    signing_key_encrypted: encrypted.signing_key ?? null,
  } as AuthorizationRow;
}

function kmsLifecycle(env: Record<string, unknown>): TestLifecycle {
  return new TestLifecycle({
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
  } as unknown as CloudflareEnv);
}

const reason = (value: CredentialSelectionError['reason']) =>
  expect.objectContaining({ name: 'CredentialSelectionError', reason: value });

describe('GitHub App credential reads', () => {
  it('reuses an unwrapped KMS DEK across per-request lifecycle instances', async () => {
    const kms = fakeKmsBinding();
    const { sts } = forbiddenSts();
    const row = authorizationRow({
      access: await kms.seal('access-payload', credentialAad('access')),
    });
    const decrypts = () => kms.calls.filter(call => call.url.endsWith(':decrypt')).length;

    await expect(
      kmsLifecycle({ KMS_GCP: kms.binding, STS: sts }).decrypt(row, 'access')
    ).resolves.toBe('access-payload');
    await expect(
      kmsLifecycle({ KMS_GCP: kms.binding, STS: sts }).decrypt(row, 'access')
    ).resolves.toBe('access-payload');

    expect(decrypts()).toBe(1);

    invalidateGitHubKmsDekCacheForAuthorization('authorization_1');
    await expect(
      kmsLifecycle({ KMS_GCP: kms.binding, STS: sts }).decrypt(row, 'access')
    ).resolves.toBe('access-payload');
    expect(decrypts()).toBe(2);
  });

  it('bounds the per-isolate KMS DEK cache by TTL and LRU without exposing stored buffers', () => {
    let clock = 1_000;
    const cache = createGitHubKmsDekCache({ maxEntries: 2, ttlMs: 1_000, now: () => clock });
    const dek = new Uint8Array(32).fill(7);

    cache.set('first', dek, 'authorization_1');
    dek.fill(1);
    const hit = cache.get('first');
    expect(hit).toBeDefined();
    expect(Array.from(hit ?? [])).toEqual(Array.from({ length: 32 }, () => 7));
    hit?.fill(2);
    expect(Array.from(cache.get('first') ?? [])).toEqual(Array.from({ length: 32 }, () => 7));

    cache.set('second', new Uint8Array(32).fill(9), 'authorization_2');
    // Touch the older entry so the second becomes the least recently used one.
    expect(cache.get('first')).toBeDefined();
    cache.set('third', new Uint8Array(32).fill(11), 'authorization_3');
    expect(cache.get('second')).toBeUndefined();
    expect(cache.get('first')).toBeDefined();
    expect(cache.get('third')).toBeDefined();

    cache.invalidateAuthorization('authorization_1');
    expect(cache.get('first')).toBeUndefined();
    expect(cache.get('third')).toBeDefined();

    clock += 1_001;
    expect(cache.get('third')).toBeUndefined();
  });

  it('opens access, refresh, and signing-key KMS rows without loading an RSA key', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const row = authorizationRow({
      access: await kms.seal('ghu_access', credentialAad('access')),
      refresh: await kms.seal('ghr_refresh', credentialAad('refresh')),
      signing_key: await kms.seal('ssh-signing-key', credentialAad('signing_key')),
    });
    const service = kmsLifecycle({ KMS_GCP: kms.binding, STS: sts });

    await expect(service.decrypt(row, 'access')).resolves.toBe('ghu_access');
    await expect(service.decrypt(row, 'refresh')).resolves.toBe('ghr_refresh');
    await expect(service.decrypt(row, 'signing_key')).resolves.toBe('ssh-signing-key');
    expect(reads).toEqual([]);
  });

  it('refuses a KMS row moved to another credential kind or user', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const service = kmsLifecycle({ KMS_GCP: kms.binding, STS: sts });
    const sealedAccess = await kms.seal('ghu_access', credentialAad('access'));
    const otherUserAccess = await kms.seal('ghu_other', credentialAad('access', 'user-2'));

    await expect(
      service.decrypt(authorizationRow({ refresh: sealedAccess }), 'refresh')
    ).rejects.toEqual(reason('credential_unreadable'));
    await expect(
      service.decrypt(authorizationRow({ access: otherUserAccess }), 'access')
    ).rejects.toEqual(reason('credential_unreadable'));
    expect(reads).toEqual([]);
  });

  it('never falls back to the RSA keys for a tampered KMS row', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const sealed = await kms.seal('ghu_access', credentialAad('access'));

    await expect(
      kmsLifecycle({ KMS_GCP: kms.binding, STS: sts }).decrypt(
        authorizationRow({ access: tamperKmsEnvelope(sealed) }),
        'access'
      )
    ).rejects.toEqual(reason('credential_unreadable'));
    expect(reads).toEqual([]);
  });

  it.each([
    ['a missing binding', 'unbound' as const, false],
    ['a refused identity', 403, false],
    ['a redirect', 302, false],
    ['a missing CryptoKey', 404, false],
    ['an outage', 503, false],
    ['another CryptoKey', null, true],
  ])(
    'keeps %s retryable so the grant never falls back to the managed token',
    async (_case, failure, relabel) => {
      const kms = fakeKmsBinding();
      const { sts, reads } = forbiddenSts();
      const sealed = await kms.seal('ghu_access', credentialAad('access'));
      const row = authorizationRow({ access: relabel ? relabelKmsEnvelopeKey(sealed) : sealed });
      if (typeof failure === 'number') kms.failWith(failure);
      const env = failure === 'unbound' ? { STS: sts } : { KMS_GCP: kms.binding, STS: sts };

      const outcome = await kmsLifecycle(env)
        .decrypt(row, 'access')
        .catch((error: unknown) => error);

      expect(outcome).not.toBeInstanceOf(CredentialSelectionError);
      expect(outcome).toBeInstanceOf(GitHubCredentialTemporaryError);
      expect(outcome).toMatchObject({ message: 'temporarily_unavailable' });
      expect(reads).toEqual([]);
    }
  );

  it('rejects legacy RSA access, refresh, and signing envelopes with Cloud KMS bound', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const readKey = vi.fn(async () => Buffer.from(privateKey).toString('base64'));
    const service = kmsLifecycle({
      KMS_GCP: kms.binding,
      STS: sts,
      USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID: 'active',
      USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY: { get: readKey },
      USER_GITHUB_APP_TOKEN_DECRYPT_PRIVATE_KEYS: { get: readKey },
    });

    for (const kind of ['access', 'refresh', 'signing_key'] as const) {
      const ciphertext = encryptKeyedEnvelope(
        'legacy-secret',
        'github-user-token-rsa-aes-256-gcm',
        { keyId: 'active', publicKeyPem: publicKey },
        credentialAad(kind)
      );
      await expect(service.decrypt(authorizationRow({ [kind]: ciphertext }), kind)).rejects.toEqual(
        reason('credential_unreadable')
      );
    }
    expect(readKey).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
    expect(kms.calls).toEqual([]);
  });
});

describe('GitHub App credential KMS writer', () => {
  const rsaKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const rsaWriterEnv = {
    USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID: 'active',
    USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY: Buffer.from(rsaKeys.publicKey).toString('base64'),
  };

  it('seals a refreshed credential that the KMS reader opens with no RSA key', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const service = kmsLifecycle({ KMS_GCP: kms.binding, STS: sts });

    const access = await service.encrypt('ghu_refreshed', authorizationRow({}), 'access');
    const refresh = await service.encrypt('ghr_refreshed', authorizationRow({}), 'refresh');

    expect(JSON.parse(access)).toMatchObject({ scheme: 'gcp-kms-aes-256-gcm' });
    await expect(service.decrypt(authorizationRow({ access }), 'access')).resolves.toBe(
      'ghu_refreshed'
    );
    await expect(service.decrypt(authorizationRow({ refresh }), 'refresh')).resolves.toBe(
      'ghr_refreshed'
    );
    await expect(service.decrypt(authorizationRow({ refresh: access }), 'refresh')).rejects.toEqual(
      reason('credential_unreadable')
    );
    expect(reads).toEqual([]);
  });

  it.each([403, 503])(
    'fails a KMS write closed on %s and never falls back to the RSA key',
    async status => {
      const kms = fakeKmsBinding();
      kms.failWith(status);
      const service = kmsLifecycle({ KMS_GCP: kms.binding, ...rsaWriterEnv });

      const outcome = await service
        .encrypt('ghu_refreshed', authorizationRow({}), 'access')
        .catch((error: unknown) => error);

      expect(outcome).toBeInstanceOf(GitHubCredentialTemporaryError);
      expect(JSON.stringify(outcome)).not.toContain('ghu_refreshed');
    }
  );

  it('keeps the RSA writer where the KMS binding is absent', async () => {
    const service = kmsLifecycle({
      ...rsaWriterEnv,
      USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY: Buffer.from(rsaKeys.privateKey).toString('base64'),
    });

    const access = await service.encrypt('ghu_legacy_write', authorizationRow({}), 'access');

    expect(JSON.parse(access)).toMatchObject({ scheme: 'github-user-token-rsa-aes-256-gcm' });
    await expect(service.decrypt(authorizationRow({ access }), 'access')).resolves.toBe(
      'ghu_legacy_write'
    );
  });
});

describe('GitHub App credential lifecycle', () => {
  it('reads provider client values before opening the refresh transaction', async () => {
    const kms = fakeKmsBinding();
    const row = {
      ...authorizationRow({
        refresh: await kms.seal('synthetic-refresh', credentialAad('refresh')),
      }),
      credential_source: 'github_app',
      credential_version: 1,
      revoked_at: null,
      access_token_expires_at: new Date(Date.now() - 60_000).toISOString(),
    } as AuthorizationRow;
    let depth = 0;
    const stsReadDepths: number[] = [];
    const baseSts = testSts({});
    const sts = {
      ...baseSts,
      getBundle: async (...args: Parameters<typeof baseSts.getBundle>) => {
        stsReadDepths.push(depth);
        return baseSts.getBundle(...args);
      },
    };
    const tx = {
      select: () => {
        const query: Record<string, unknown> = {};
        query.from = () => query;
        query.where = () => query;
        query.limit = async () => [row];
        return query;
      },
    };
    const db = {
      transaction: async (operation: (transaction: typeof tx) => Promise<unknown>) => {
        depth += 1;
        try {
          return await operation(tx);
        } finally {
          depth -= 1;
        }
      },
    };

    const instance = kmsLifecycle({ KMS_GCP: kms.binding, STS: sts });
    await expect(instance.refreshWithDb(db, row)).rejects.toBeInstanceOf(SecretUnavailableError);
    expect(stsReadDepths).toEqual([0]);
    expect(depth).toBe(0);
    expect(instance.wipes).toBe(1);
  });

  it('returns transient_failure without claiming a lease when GitHub App configuration is missing', async () => {
    const kms = fakeKmsBinding();
    const row = {
      ...authorizationRow({
        refresh: await kms.seal('synthetic-refresh', credentialAad('refresh')),
      }),
      credential_source: 'github_app',
      credential_version: 1,
      revoked_at: null,
      access_token_expires_at: new Date(Date.now() - 60_000).toISOString(),
    } as AuthorizationRow;
    let leaseClaims = 0;
    const tx = {
      select: () => {
        const query: Record<string, unknown> = {};
        query.from = () => query;
        query.where = () => query;
        query.limit = async () => [row];
        return query;
      },
      insert: () => {
        leaseClaims += 1;
        throw new Error('unexpected lease claim');
      },
    };
    const db = {
      transaction: async (operation: (transaction: typeof tx) => Promise<unknown>) => operation(tx),
    };
    const instance = kmsLifecycle({
      KMS_GCP: kms.binding,
      STS: testSts({ GITHUB_APP_CLIENT_SECRET: 'fixture-value' }),
    });

    await expect(instance.refreshWithDb(db, row)).resolves.toBe('transient_failure');
    expect(leaseClaims).toBe(0);
    expect(instance.wipes).toBe(1);
  });

  it('refreshes a user OAuth grant at github.com, never through the egress', async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        access_token: 'synthetic-access',
        expires_in: 3600,
        refresh_token: 'synthetic-refresh',
        refresh_token_expires_in: 7200,
      })
    );

    await expect(
      lifecycle().refresh('synthetic-client', 'synthetic-secret', 'synthetic-refresh')
    ).resolves.toMatchObject({ status: 'available' });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://github.com/login/oauth/access_token');
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(EGRESS_ORIGIN);
  });

  it('revokes a user grant at api.github.com, never through the egress', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await expect(lifecycle().revoke('synthetic-access')).resolves.toBe('revoked');

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.github.com/applications/synthetic-client/grant'
    );
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(EGRESS_ORIGIN);
  });

  it('rejects a refresh response missing the rotating-token contract', async () => {
    fetchMock.mockResolvedValue(
      Response.json({ access_token: 'synthetic-access', expires_in: 3600 })
    );

    await expect(
      lifecycle().refresh('synthetic-client', 'synthetic-secret', 'synthetic-refresh')
    ).resolves.toEqual({ status: 'transient_failure' });
  });

  it('strips trailing slashes from a custom API base URL when revoking a grant', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const custom = new TestLifecycle({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_CLIENT_ID: 'synthetic-client',
      STS: testSts({ GITHUB_APP_CLIENT_SECRET: 'synthetic-secret' }),
      GITHUB_API_BASE_URL: 'https://api.github.example.test///',
    } as unknown as CloudflareEnv);

    await expect(custom.revoke('synthetic-access')).resolves.toBe('revoked');

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.github.example.test/applications/synthetic-client/grant'
    );
  });
});

describe('GitHub OAuth refresh failure attribution', () => {
  const clientId = 'synthetic-client-id';
  const clientSecret = 'synthetic-client-secret';
  const refreshToken = 'synthetic-refresh-token';

  const refreshAndCaptureWarnings = async () => {
    const warnings: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args) => {
      warnings.push(args.map(arg => String(arg)).join(' '));
    });
    try {
      const result = await lifecycle().refresh(clientId, clientSecret, refreshToken);
      return { result, warnings };
    } finally {
      warn.mockRestore();
    }
  };

  const expectFailure = async (
    response: Response | Error,
    expectedReason: string,
    expectedStatus: number | null
  ) => {
    if (response instanceof Error) fetchMock.mockRejectedValue(response);
    else fetchMock.mockResolvedValue(response);
    const { result, warnings } = await refreshAndCaptureWarnings();
    expect(result).toEqual({ status: 'transient_failure' });
    expect(warnings).toHaveLength(1);
    const record = JSON.parse(warnings[0]!) as Record<string, unknown>;
    expect(record).toEqual({
      logTag: 'github_oauth_refresh_failed',
      reason: expectedReason,
      httpStatus: expectedStatus,
    });
    expect(warnings[0]).not.toContain(clientId);
    expect(warnings[0]).not.toContain(clientSecret);
    expect(warnings[0]).not.toContain(refreshToken);
    expect(warnings[0]).not.toContain('raw provider detail');
    return record;
  };

  it('logs network_error with null httpStatus and never logs credentials', async () => {
    await expectFailure(new Error('raw provider detail'), 'network_error', null);
  });

  it('logs timeout for a TimeoutError', async () => {
    const error = new Error('raw provider detail');
    error.name = 'TimeoutError';
    await expectFailure(error, 'timeout', null);
  });

  it('logs timeout for an AbortError', async () => {
    const error = new Error('raw provider detail');
    error.name = 'AbortError';
    await expectFailure(error, 'timeout', null);
  });

  it('logs missing_body with the response status', async () => {
    await expectFailure(new Response(null, { status: 502 }), 'missing_body', 502);
  });

  it('logs response_too_large when the body exceeds the bound', async () => {
    await expectFailure(
      new Response('x'.repeat(64 * 1024 + 1), { status: 200 }),
      'response_too_large',
      200
    );
  });

  it('logs invalid_json for a syntax error', async () => {
    await expectFailure(new Response('{not valid json', { status: 200 }), 'invalid_json', 200);
  });

  it('logs body_read_error when reading the body stream fails', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.error(new Error('raw provider detail'));
      },
    });
    await expectFailure(new Response(stream, { status: 200 }), 'body_read_error', 200);
  });

  it('logs http_error with the non-2xx status', async () => {
    await expectFailure(
      Response.json({ error: 'server_error', detail: 'raw provider detail' }, { status: 500 }),
      'http_error',
      500
    );
  });

  it('logs schema_mismatch for a 2xx payload missing the rotating-token contract', async () => {
    await expectFailure(
      Response.json(
        { access_token: 'synthetic-access', expires_in: 3600, detail: 'raw provider detail' },
        { status: 200 }
      ),
      'schema_mismatch',
      200
    );
  });

  it('does not log on a successful refresh', async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        access_token: 'synthetic-access',
        expires_in: 3600,
        refresh_token: 'synthetic-rotated-refresh',
        refresh_token_expires_in: 7200,
      })
    );
    const { result, warnings } = await refreshAndCaptureWarnings();
    expect(result).toMatchObject({ status: 'available' });
    expect(warnings).toEqual([]);
  });

  it('does not log on a terminal bad_refresh_token rejection', async () => {
    fetchMock.mockResolvedValue(Response.json({ error: 'bad_refresh_token' }, { status: 400 }));
    const { result, warnings } = await refreshAndCaptureWarnings();
    expect(result).toEqual({ status: 'terminal_rejection' });
    expect(warnings).toEqual([]);
  });
});
