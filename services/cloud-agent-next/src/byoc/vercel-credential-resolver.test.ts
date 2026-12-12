import { generateKeyPairSync } from 'node:crypto';
import type { VercelComputeCredentialEnvelope } from '@kilocode/db/schema-types';
import {
  decryptSecrets,
  encryptKeyedEnvelope,
  encryptWithPublicKey,
  parseKeyedEnvelope,
} from '@kilocode/encryption';
import type { MintRequest } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import {
  STS_WEB_BYOC_CREDENTIALS_READ,
  STS_WEB_BYOC_CREDENTIALS_WRITE,
} from '@kilocode/sts-contracts';
import {
  ByocCredentialResolverError,
  fetchByocVercelCredential,
  fetchByocVercelEnrollmentForUser,
  projectByocVercelStatus,
  projectByocVercelSnapshotMissing,
  resolveByocVercelCredentials,
  resolveByocVercelRuntimeConfig,
} from './vercel-credential-resolver.js';

const keys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const scheme =
  'byoc-vercel-credential-rsa-aes-256-gcm' satisfies VercelComputeCredentialEnvelope['scheme'];
const keyId = 'agent-env-vars-v1';
const accessToken = 'vercel-secret-token';
const identity = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  credentialId: '22222222-2222-4222-8222-222222222222',
};
const personalIdentity = {
  userId: 'oauth/vercel-user',
  credentialId: '44444444-4444-4444-8444-444444444444',
};
const snapshot = {
  ...identity,
  buildGeneration: '33333333-3333-4333-8333-333333333333',
  runtimeSnapshotId: 'snapshot-1',
};

const env = {
  KILOCODE_BACKEND_BASE_URL: 'https://backend.example.test',
  AGENT_ENV_VARS_PRIVATE_KEY: keys.privateKey,
  INTERNAL_API_SECRET_PROD: { get: async () => 'internal-secret' },
} as Env;

type CredentialOwnerInput = {
  credentialId: string;
  tokenEncrypted?: unknown;
} & ({ organizationId: string } | { userId: string });

function encryptCredentialToken(
  input: CredentialOwnerInput = identity
): VercelComputeCredentialEnvelope {
  const ownerKey = 'organizationId' in input ? input.organizationId : `user:${input.userId}`;
  return parseKeyedEnvelope(
    encryptKeyedEnvelope(
      accessToken,
      scheme,
      { keyId, publicKeyPem: keys.publicKey },
      `byoc-vercel-credential:v1:${ownerKey}:${input.credentialId}`
    ),
    scheme
  );
}

function credentialResponse(input: CredentialOwnerInput, overrides: Record<string, unknown> = {}) {
  return {
    ...input,
    tokenScope: 'team',
    teamId: 'team-1',
    projectId: 'project-1',
    teamSlug: 'team-slug',
    projectSlug: 'project-slug',
    setupStatus: 'ready',
    setupStep: null,
    setupError: null,
    buildGeneration: snapshot.buildGeneration,
    runtimeBuildId: 'runtime-build-1',
    runtimeSnapshotId: snapshot.runtimeSnapshotId,
    setupStartedAt: null,
    setupCompletedAt: null,
    ...overrides,
  };
}

function stubCredentialResponse(input: CredentialOwnerInput): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(credentialResponse(input)))
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('BYOC Vercel credential encryption', () => {
  it('decrypts a dedicated keyed envelope bound to its organization and credential', async () => {
    stubCredentialResponse({ ...identity, tokenEncrypted: encryptCredentialToken() });

    await expect(resolveByocVercelCredentials(env, identity)).resolves.toEqual({
      accessToken,
      teamId: 'team-1',
      scope: 'team',
    });
  });

  it('prevents the ordinary encryptedSecrets path from decrypting extracted BYOC ciphertext', () => {
    const envelope = encryptCredentialToken();

    expect(() =>
      decryptSecrets({ STOLEN_BYOC_TOKEN: envelope.ciphertext }, keys.privateKey)
    ).toThrow();
  });

  it('decrypts a personal envelope with the user-scoped AAD', async () => {
    stubCredentialResponse({
      ...personalIdentity,
      tokenEncrypted: encryptCredentialToken(personalIdentity),
    });

    await expect(resolveByocVercelCredentials(env, personalIdentity)).resolves.toEqual({
      accessToken,
      teamId: 'team-1',
      scope: 'team',
    });
  });

  it('rejects a personal credential response when the owner changes', async () => {
    stubCredentialResponse({
      userId: 'oauth/another-user',
      credentialId: personalIdentity.credentialId,
      tokenEncrypted: encryptCredentialToken(personalIdentity),
    });

    await expect(resolveByocVercelCredentials(env, personalIdentity)).rejects.toBeInstanceOf(
      ByocCredentialResolverError
    );
  });

  it('rejects personal ciphertext encrypted with a different owner AAD', async () => {
    stubCredentialResponse({
      ...personalIdentity,
      tokenEncrypted: encryptCredentialToken({
        userId: 'oauth/another-user',
        credentialId: personalIdentity.credentialId,
      }),
    });

    await expect(resolveByocVercelCredentials(env, personalIdentity)).rejects.toBeInstanceOf(
      ByocCredentialResolverError
    );
  });

  it('fetches personal credentials with an encoded user owner query', async () => {
    stubCredentialResponse({
      ...personalIdentity,
      tokenEncrypted: encryptCredentialToken(personalIdentity),
    });
    const fetchMock = vi.mocked(globalThis.fetch);

    await fetchByocVercelCredential(env, personalIdentity);

    expect(fetchMock).toHaveBeenCalledWith(
      `https://backend.example.test/api/internal/byoc/vercel-credentials/${personalIdentity.credentialId}?userId=${encodeURIComponent(personalIdentity.userId)}`,
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('fetches personal enrollment from the user owner endpoint', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          ...personalIdentity,
          setupStatus: 'ready',
          setupStep: null,
          setupError: null,
          buildGeneration: snapshot.buildGeneration,
          runtimeBuildId: 'runtime-build-1',
          runtimeSnapshotId: snapshot.runtimeSnapshotId,
          teamSlug: 'team-slug',
          projectSlug: 'project-slug',
        })
      )
    );

    await expect(
      fetchByocVercelEnrollmentForUser(env, personalIdentity.userId)
    ).resolves.toMatchObject(personalIdentity);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      `https://backend.example.test/api/internal/byoc/vercel-credentials/user/${encodeURIComponent(personalIdentity.userId)}`,
      expect.objectContaining({ method: 'GET' })
    );
  });

  it.each([
    { name: 'a stored digest', fields: { runtimeDigest: 'downloaded-base-v1:abc' } },
    { name: 'no stored digest', fields: { runtimeDigest: null } },
    { name: 'an older web response', fields: {} },
  ])('keeps the selected snapshot digest from $name', async ({ fields }) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          ...personalIdentity,
          setupStatus: 'ready',
          setupStep: null,
          setupError: null,
          buildGeneration: snapshot.buildGeneration,
          runtimeBuildId: 'runtime-build-1',
          runtimeSnapshotId: snapshot.runtimeSnapshotId,
          teamSlug: null,
          projectSlug: null,
          ...fields,
        })
      )
    );

    const enrollment = await fetchByocVercelEnrollmentForUser(env, personalIdentity.userId);
    expect(enrollment.runtimeDigest).toBe(
      'runtimeDigest' in fields ? fields.runtimeDigest : undefined
    );
  });

  it.each([
    {
      name: 'organization',
      organizationId: '44444444-4444-4444-8444-444444444444',
      credentialId: identity.credentialId,
    },
    {
      name: 'credential',
      organizationId: identity.organizationId,
      credentialId: '55555555-5555-4555-8555-555555555555',
    },
  ])('rejects ciphertext replayed against a different $name', async input => {
    stubCredentialResponse({ ...input, tokenEncrypted: encryptCredentialToken() });

    await expect(resolveByocVercelCredentials(env, input)).rejects.toBeInstanceOf(
      ByocCredentialResolverError
    );
  });

  it.each([
    {
      name: 'ordinary encryptedSecrets envelope',
      envelope: () => encryptWithPublicKey(accessToken, keys.publicKey),
    },
    {
      name: 'foreign envelope scheme',
      envelope: () => ({ ...encryptCredentialToken(), scheme: 'foreign-credential-scheme' }),
    },
    {
      name: 'unknown key identifier',
      envelope: () => ({ ...encryptCredentialToken(), keyId: 'foreign-key-v1' }),
    },
    {
      name: 'malformed ciphertext',
      envelope: () => {
        const encrypted = encryptCredentialToken();
        return {
          ...encrypted,
          ciphertext: { ...encrypted.ciphertext, encryptedData: '' },
        };
      },
    },
  ])('rejects an $name returned by the internal credential API', async ({ envelope }) => {
    stubCredentialResponse({ ...identity, tokenEncrypted: envelope() });

    await expect(fetchByocVercelCredential(env, identity)).rejects.toBeInstanceOf(
      ByocCredentialResolverError
    );
  });

  it('exposes only the generation-fenced snapshot identity after resolving runtime credentials', async () => {
    stubCredentialResponse({ ...identity, tokenEncrypted: encryptCredentialToken() });
    const onSnapshotResolved = vi.fn();

    await expect(
      resolveByocVercelRuntimeConfig(
        {
          ...env,
          VERCEL_SANDBOX_RUNTIME: 'node24',
          VERCEL_SANDBOX_INITIAL_TIMEOUT_MS: '300000',
          VERCEL_SANDBOX_EXTEND_DURATION_MS: '600000',
        },
        identity,
        onSnapshotResolved
      )
    ).resolves.toMatchObject({ snapshotId: snapshot.runtimeSnapshotId, scope: 'team' });

    expect(onSnapshotResolved).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(JSON.stringify(onSnapshotResolved.mock.calls)).not.toContain(accessToken);
  });

  it('marks a credential without team metadata as project-scoped', async () => {
    stubCredentialResponse({
      ...identity,
      tokenEncrypted: encryptCredentialToken(),
    });
    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockImplementationOnce(async () =>
      Response.json(
        credentialResponse(
          { ...identity, tokenEncrypted: encryptCredentialToken() },
          { tokenScope: 'project', teamSlug: null }
        )
      )
    );

    await expect(resolveByocVercelCredentials(env, identity)).resolves.toMatchObject({
      accessToken,
      teamId: 'team-1',
      scope: 'project',
    });
  });
});

describe('BYOC Vercel setup step contract', () => {
  it.each([
    'install_system_dependencies',
    'install_node_dependencies',
    'snapshot_builder',
  ] as const)('accepts current split setup step %s', async setupStep => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          credentialResponse(
            { ...identity, tokenEncrypted: encryptCredentialToken() },
            { setupStep }
          )
        )
      )
    );

    await expect(fetchByocVercelCredential(env, identity)).resolves.toMatchObject({ setupStep });
  });

  it.each(['upload_runtime_artifacts', 'verify_runtime_artifacts'] as const)(
    'normalizes retired baked-runtime setup step %s to the current install step',
    async setupStep => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          Response.json(
            credentialResponse(
              { ...identity, tokenEncrypted: encryptCredentialToken() },
              { setupStep }
            )
          )
        )
      );

      await expect(fetchByocVercelCredential(env, identity)).resolves.toMatchObject({
        setupStep: 'install_node_dependencies',
      });
    }
  );
});

describe('BYOC Vercel missing snapshot projection', () => {
  it('marks the exact ready generation failed without exposing credentials and normalizes PostgreSQL timestamps', async () => {
    const encrypted = encryptCredentialToken();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return Response.json({ updated: true });
      return Response.json(
        credentialResponse(
          { ...identity, tokenEncrypted: encrypted },
          {
            setupStartedAt: '2026-04-29 01:16:12.945+00',
            setupCompletedAt: '2026-04-29 01:20:12.945+00',
          }
        )
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(projectByocVercelSnapshotMissing(env, snapshot)).resolves.toBe(true);

    const update = fetchMock.mock.calls[1]?.[1];
    expect(update?.method).toBe('PATCH');
    expect(typeof update?.body).toBe('string');
    if (typeof update?.body !== 'string') throw new Error('Expected JSON projection');
    expect(JSON.parse(update.body)).toEqual({
      organizationId: identity.organizationId,
      credentialId: identity.credentialId,
      buildGeneration: snapshot.buildGeneration,
      setupStatus: 'failed',
      setupStep: null,
      setupError: 'byoc_vercel_snapshot_missing',
      teamSlug: 'team-slug',
      projectSlug: 'project-slug',
      runtimeBuildId: 'runtime-build-1',
      runtimeSnapshotId: null,
      setupStartedAt: '2026-04-29T01:16:12.945Z',
      setupCompletedAt: null,
    });
    expect(update.body).not.toContain(accessToken);
    expect(update.body).not.toContain(encrypted.ciphertext.encryptedData);
  });

  it.each([
    {
      name: 'newer generation',
      overrides: { buildGeneration: '44444444-4444-4444-8444-444444444444' },
    },
    { name: 'replacement snapshot', overrides: { runtimeSnapshotId: 'snapshot-2' } },
    { name: 'already rebuilding setup', overrides: { setupStatus: 'building' } },
  ])('does not overwrite a $name observed before projection', async ({ overrides }) => {
    const fetchMock = vi.fn(async () =>
      Response.json(
        credentialResponse({ ...identity, tokenEncrypted: encryptCredentialToken() }, overrides)
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(projectByocVercelSnapshotMissing(env, snapshot)).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('preserves the original generation fence when setup changes after credential lookup', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'PATCH'
        ? Response.json({ updated: false })
        : Response.json(
            credentialResponse({ ...identity, tokenEncrypted: encryptCredentialToken() })
          )
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(projectByocVercelSnapshotMissing(env, snapshot)).resolves.toBe(false);

    const body = fetchMock.mock.calls[1]?.[1]?.body;
    if (typeof body !== 'string') throw new Error('Expected fenced JSON projection');
    expect(JSON.parse(body)).toMatchObject({ buildGeneration: snapshot.buildGeneration });
  });

  it('keeps a temporarily unavailable projection retryable', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'PATCH'
        ? new Response(null, { status: 503 })
        : Response.json(
            credentialResponse({ ...identity, tokenEncrypted: encryptCredentialToken() })
          )
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(projectByocVercelSnapshotMissing(env, snapshot)).rejects.toBeInstanceOf(
      ByocCredentialResolverError
    );
  });
});

describe('internal credential request redirects', () => {
  it.each(['credential', 'enrollment', 'projection'] as const)(
    'rejects a %s redirect without following it with the internal secret',
    async operation => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          new Response(null, { status: 302, headers: { location: 'https://other.example.test' } })
        );
      vi.stubGlobal('fetch', fetchMock);
      const request =
        operation === 'credential'
          ? fetchByocVercelCredential(env, identity)
          : operation === 'enrollment'
            ? fetchByocVercelEnrollmentForUser(env, personalIdentity.userId)
            : projectByocVercelStatus(env, {
                ...identity,
                buildGeneration: snapshot.buildGeneration,
                setupStatus: 'failed',
                setupStep: null,
                setupError: 'test',
                teamSlug: null,
                projectSlug: null,
                runtimeBuildId: null,
                runtimeSnapshotId: null,
                setupStartedAt: null,
                setupCompletedAt: null,
              });
      await expect(request).rejects.toBeInstanceOf(ByocCredentialResolverError);
      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ redirect: 'manual' })
      );
    }
  );
});

describe('BYOC_LOOKUP_SENDER_AUTH=sts', () => {
  const MINTED = 'minted.byoc.token';
  const projection = {
    ...identity,
    buildGeneration: snapshot.buildGeneration,
    setupStatus: 'failed' as const,
    setupStep: null,
    setupError: 'test',
    teamSlug: null,
    projectSlug: null,
    runtimeBuildId: null,
    runtimeSnapshotId: null,
    setupStartedAt: null,
    setupCompletedAt: null,
  };

  function stsEnv() {
    const STS = {
      getBundle: vi.fn(),
      mintTokens: vi.fn(async (request: MintRequest) => ({
        status: 'ok' as const,
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued' as const,
          audience,
          scope,
          token: MINTED,
          jti: 'jti-byoc',
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      })),
    };
    const internal = vi.fn(async () => 'internal-secret');
    const value = {
      ...env,
      KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.ai',
      BYOC_LOOKUP_SENDER_AUTH: 'sts',
      INTERNAL_API_SECRET_PROD: { get: internal },
      STS,
    } as Env;
    return { env: value, STS, internal };
  }

  it('projects a build status with only the BYOC write token', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ updated: true }));
    vi.stubGlobal('fetch', fetchMock);
    const test = stsEnv();

    await expect(projectByocVercelStatus(test.env, projection)).resolves.toBe(true);

    expect(test.STS.mintTokens).toHaveBeenCalledWith({ tokens: [STS_WEB_BYOC_CREDENTIALS_WRITE] });
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
      'content-type': 'application/json',
      authorization: `Bearer ${MINTED}`,
    });
    expect(test.internal).not.toHaveBeenCalled();
  });

  it('pins STS in production even when the deployment switch says legacy', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ updated: true }));
    vi.stubGlobal('fetch', fetchMock);
    const test = stsEnv();

    await expect(
      projectByocVercelStatus(
        { ...test.env, ENVIRONMENT: 'production', BYOC_LOOKUP_SENDER_AUTH: 'legacy' },
        projection
      )
    ).resolves.toBe(true);

    expect(test.STS.mintTokens).toHaveBeenCalledWith({ tokens: [STS_WEB_BYOC_CREDENTIALS_WRITE] });
    expect(test.internal).not.toHaveBeenCalled();
  });

  it('reads an enrollment with only the BYOC read token', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    const test = stsEnv();

    await expect(
      fetchByocVercelEnrollmentForUser(test.env, personalIdentity.userId)
    ).rejects.toThrow();

    expect(test.STS.mintTokens).toHaveBeenCalledWith({ tokens: [STS_WEB_BYOC_CREDENTIALS_READ] });
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({ authorization: `Bearer ${MINTED}` });
    expect(test.internal).not.toHaveBeenCalled();
  });

  it('sends nothing without the STS binding and never falls back to the secret', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const test = stsEnv();

    await expect(
      fetchByocVercelCredential({ ...test.env, STS: undefined }, identity)
    ).rejects.toBeInstanceOf(ByocCredentialResolverError);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(test.internal).not.toHaveBeenCalled();
  });
});
