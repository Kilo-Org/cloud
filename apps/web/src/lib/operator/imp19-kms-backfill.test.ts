import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { classifyEnvelope } from '@kilocode/encryption';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import type * as StsTokens from '@kilocode/web-shared/lib/sts-service-tokens';
import {
  buildSlackOAuthCredentialAad,
  type SlackCredentialOwner,
} from '@kilocode/worker-utils/slack-credential';
import { createWebKmsEncrypter, createWebSlackKmsDecrypter } from '@/lib/gcp/kms-envelope';
import { fakeGcpKms, tamperKmsEnvelope, type FakeGcpKms } from '@/lib/gcp/kms-test-fake';
import { encryptSlackCredentialSecret } from '@/lib/integrations/platforms/slack/credential-encryption';
import {
  requireSlackCredentialKeyset,
  resetSlackCredentialKeysetCacheForTests,
} from '@/lib/integrations/platforms/slack/credential-keyset';
import type { OperatorBatchContext, OperatorMode } from './operator-route';
import type * as Backfill from './imp19-kms-backfill';
import {
  Imp19KmsBackfillArgsSchema,
  runImp19KmsBackfillBatch,
  type Imp19KmsBackfillArgs,
  type SlackCredentialBatchRow,
  type SlackCredentialMigration,
  type SlackKmsBackfillDeps,
} from './imp19-kms-backfill';

jest.mock('@/lib/integrations/slack-service', () => ({
  getOwnerFromInstallation: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: jest.fn(),
  stsServiceTokenFrom: jest.fn(),
  stsCallerToken: jest.fn(),
  stsTokenFailure: () => ({ errorName: 'FixtureMintFailure' }),
}));

const testKeyPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const testKeyset = JSON.stringify({
  active: { keyId: 'slack-credential-key-v1', publicKeyPem: testKeyPair.publicKey },
  decrypt: [{ keyId: 'slack-credential-key-v1', privateKeyPem: testKeyPair.privateKey }],
});

const SLACK_TABLE = 'slack_oauth_credentials';
const ACCESS_TOKEN = 'xoxb-fixture-access-token';
const REFRESH_TOKEN = 'xoxe-fixture-refresh-token';
const owner: SlackCredentialOwner = { type: 'org', id: 'organization-1' };

type FakeSlackStore = Pick<SlackKmsBackfillDeps, 'loadBatch' | 'writeMigration'> & {
  table: Map<string, SlackCredentialBatchRow>;
};

function context(
  args: Partial<Imp19KmsBackfillArgs>,
  mode: OperatorMode,
  cursor: string | null = null
): OperatorBatchContext<Imp19KmsBackfillArgs> {
  return { mode, cursor, args: { target: 'slack', action: 'backfill', ...args } };
}

/** Rows sorted by id, so `loadBatch` pages them in the same order as `ORDER BY id`. */
function baseRows(count: number, credentialVersion = 3): SlackCredentialBatchRow[] {
  return Array.from({ length: count }, () => ({
    id: randomUUID(),
    integrationId: randomUUID(),
    slackTeamId: 'T00000001',
    owner,
    credentialVersion,
    accessTokenEncrypted: '',
    refreshTokenEncrypted: null,
  })).sort((a, b) => (a.id < b.id ? -1 : 1));
}

function aadOf(
  row: SlackCredentialBatchRow,
  kind: 'access' | 'refresh',
  credentialVersion = row.credentialVersion
): string {
  return buildSlackOAuthCredentialAad({
    credentialId: row.id,
    integrationId: row.integrationId,
    slackTeamId: row.slackTeamId,
    owner: row.owner ?? owner,
    credentialVersion,
    kind,
  });
}

async function rsaSeal(
  row: SlackCredentialBatchRow,
  token: string,
  kind: 'access' | 'refresh',
  sealOwner: SlackCredentialOwner = owner
): Promise<string> {
  return encryptSlackCredentialSecret(
    token,
    {
      credentialId: row.id,
      integrationId: row.integrationId,
      slackTeamId: row.slackTeamId,
      owner: sealOwner,
      credentialVersion: row.credentialVersion,
    },
    kind,
    { activeKey: (await requireSlackCredentialKeyset()).active }
  );
}

function kmsSeal(
  kms: FakeGcpKms,
  row: SlackCredentialBatchRow,
  token: string,
  kind: 'access' | 'refresh',
  credentialVersion = row.credentialVersion
): Promise<string> {
  return createWebKmsEncrypter('slack-oauth', kms.options).encrypt(
    token,
    aadOf(row, kind, credentialVersion)
  );
}

function fakeStore(rows: readonly SlackCredentialBatchRow[]): FakeSlackStore {
  const table = new Map(rows.map(row => [row.id, { ...row }]));
  return {
    table,
    loadBatch: jest.fn(async (afterId: string | null, limit: number) =>
      [...table.values()]
        .filter(row => afterId === null || row.id > afterId)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .slice(0, limit)
        .map(row => ({ ...row }))
    ),
    writeMigration: jest.fn(async (migration: SlackCredentialMigration) => {
      const current = table.get(migration.id);
      if (
        !current ||
        current.credentialVersion !== migration.credentialVersion ||
        current.accessTokenEncrypted !== migration.previousAccessTokenEncrypted ||
        current.refreshTokenEncrypted !== migration.previousRefreshTokenEncrypted
      ) {
        return false;
      }
      table.set(migration.id, {
        ...current,
        credentialVersion: migration.nextCredentialVersion,
        accessTokenEncrypted: migration.accessTokenEncrypted,
        refreshTokenEncrypted: migration.refreshTokenEncrypted,
      });
      return true;
    }),
  };
}

function slackDeps(
  store: FakeSlackStore,
  kms: FakeGcpKms,
  overrides: Partial<SlackKmsBackfillDeps> = {}
) {
  return {
    loadBatch: store.loadBatch,
    writeMigration: store.writeMigration,
    loadRsaPrivateKeys: jest.fn(async () => (await requireSlackCredentialKeyset()).privateKeys),
    createEncrypter: jest.fn(() => createWebKmsEncrypter('slack-oauth', kms.options)),
    createDecrypter: jest.fn(() => createWebSlackKmsDecrypter(kms.options)),
    ...overrides,
  };
}

function openKms(kms: FakeGcpKms, ciphertext: string, aad: string): Promise<string> {
  return createWebSlackKmsDecrypter(kms.options).decrypt(ciphertext, aad);
}

beforeEach(() => {
  resetSlackCredentialKeysetCacheForTests();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    SLACK_CREDENTIAL_KEYSET_JSON: testKeyset,
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Imp19KmsBackfillArgsSchema', () => {
  it('accepts every target and rejects unknown keys and oversized batches', () => {
    for (const target of ['slack', 'scm', 'cloud-agent', 'kiloclaw'] as const) {
      expect(Imp19KmsBackfillArgsSchema.safeParse({ target, action: 'verify' }).success).toBe(true);
    }
    expect(
      Imp19KmsBackfillArgsSchema.safeParse({ target: 'slack', action: 'backfill', extra: 1 })
        .success
    ).toBe(false);
    expect(
      Imp19KmsBackfillArgsSchema.safeParse({ target: 'slack', action: 'backfill', batchSize: 51 })
        .success
    ).toBe(false);
    expect(
      Imp19KmsBackfillArgsSchema.safeParse({ target: 'byok', action: 'backfill' }).success
    ).toBe(false);
  });
});

describe('slack backfill dry-run', () => {
  it('classifies every column without a write, a KMS call, or an RSA keyset read', async () => {
    const kms = fakeGcpKms();
    const [rsaRow, kmsRow, unknownRow] = baseRows(3);
    rsaRow!.accessTokenEncrypted = await rsaSeal(rsaRow!, ACCESS_TOKEN, 'access');
    rsaRow!.refreshTokenEncrypted = await rsaSeal(rsaRow!, REFRESH_TOKEN, 'refresh');
    kmsRow!.accessTokenEncrypted = await kmsSeal(kms, kmsRow!, ACCESS_TOKEN, 'access');
    unknownRow!.accessTokenEncrypted = 'not-an-envelope';
    const kmsCallsBefore = kms.calls.length;
    const store = fakeStore([rsaRow!, kmsRow!, unknownRow!]);
    const deps = slackDeps(store, kms);

    const result = await runImp19KmsBackfillBatch(context({}, 'dry-run'), deps);

    expect(result).toEqual({
      nextCursor: null,
      counts: { scanned: 3, already_kms: 1, legacy_rsa: 2, unknown: 1 },
    });
    expect(kms.calls).toHaveLength(kmsCallsBefore);
    expect(deps.loadRsaPrivateKeys).not.toHaveBeenCalled();
    expect(deps.createEncrypter).not.toHaveBeenCalled();
    expect(deps.createDecrypter).not.toHaveBeenCalled();
    expect(store.writeMigration).not.toHaveBeenCalled();
  });

  it('pages by id with a composite cursor and stops on a short page', async () => {
    const kms = fakeGcpKms();
    const rows = baseRows(3);
    for (const row of rows) row.accessTokenEncrypted = 'not-an-envelope';
    const deps = slackDeps(fakeStore(rows), kms);

    const first = await runImp19KmsBackfillBatch(context({ batchSize: 2 }, 'dry-run'), deps);
    expect(first.nextCursor).toBe(`${SLACK_TABLE}:${rows[1]!.id}`);
    expect(first.counts.scanned).toBe(2);

    const second = await runImp19KmsBackfillBatch(
      context({ batchSize: 2 }, 'dry-run', first.nextCursor),
      deps
    );
    expect(second).toMatchObject({ nextCursor: null, counts: { scanned: 1 } });
    expect(deps.loadBatch).toHaveBeenLastCalledWith(rows[1]!.id, 2);
  });

  it('refuses a foreign table, a foreign cursor table, and a non-uuid cursor', async () => {
    const deps = slackDeps(fakeStore([]), fakeGcpKms());
    for (const [args, cursor] of [
      [{ table: 'agent_environment_profile_vars' }, null],
      [{}, `other_table:${randomUUID()}`],
      [{}, `${SLACK_TABLE}:not-a-uuid`],
    ] as const) {
      await expect(
        runImp19KmsBackfillBatch(context(args, 'dry-run', cursor), deps)
      ).rejects.toMatchObject({ name: 'OperatorBatchError', status: 400 });
    }
    expect(deps.loadBatch).not.toHaveBeenCalled();
  });
});

describe('slack backfill apply', () => {
  it('re-seals RSA rows under slack-oauth with the canonical AAD at the next version', async () => {
    const kms = fakeGcpKms();
    const [both, accessOnly, already] = baseRows(3);
    both!.accessTokenEncrypted = await rsaSeal(both!, ACCESS_TOKEN, 'access');
    both!.refreshTokenEncrypted = await rsaSeal(both!, REFRESH_TOKEN, 'refresh');
    accessOnly!.accessTokenEncrypted = await rsaSeal(accessOnly!, ACCESS_TOKEN, 'access');
    already!.accessTokenEncrypted = await kmsSeal(kms, already!, ACCESS_TOKEN, 'access');
    const store = fakeStore([both!, accessOnly!, already!]);

    const result = await runImp19KmsBackfillBatch(context({}, 'apply'), slackDeps(store, kms));

    expect(result.counts).toEqual({
      scanned: 3,
      already_kms: 1,
      legacy_rsa: 3,
      unknown: 0,
      migrated: 2,
      conflicted: 0,
      skipped: 0,
    });
    expect(store.writeMigration).toHaveBeenCalledTimes(2);

    const migrated = store.table.get(both!.id)!;
    expect(migrated.credentialVersion).toBe(4);
    expect(classifyEnvelope(migrated.accessTokenEncrypted)).toBe('gcp-kms');
    expect(classifyEnvelope(migrated.refreshTokenEncrypted)).toBe('gcp-kms');
    await expect(
      openKms(kms, migrated.accessTokenEncrypted, aadOf(both!, 'access', 4))
    ).resolves.toBe(ACCESS_TOKEN);
    await expect(
      openKms(kms, migrated.refreshTokenEncrypted!, aadOf(both!, 'refresh', 4))
    ).resolves.toBe(REFRESH_TOKEN);
    // The old version's AAD no longer opens the row.
    await expect(
      openKms(kms, migrated.accessTokenEncrypted, aadOf(both!, 'access', 3))
    ).rejects.toThrow();

    const single = store.table.get(accessOnly!.id)!;
    expect(single.refreshTokenEncrypted).toBeNull();
    await expect(
      openKms(kms, single.accessTokenEncrypted, aadOf(accessOnly!, 'access', 4))
    ).resolves.toBe(ACCESS_TOKEN);
    expect(store.table.get(already!.id)).toEqual(already);
  });

  it('skips rows it cannot migrate safely and leaves them untouched', async () => {
    const kms = fakeGcpKms();
    const [ownerless, mixedUnknown, wrongOwner] = baseRows(3);
    ownerless!.accessTokenEncrypted = await rsaSeal(ownerless!, ACCESS_TOKEN, 'access');
    ownerless!.owner = null;
    mixedUnknown!.accessTokenEncrypted = await rsaSeal(mixedUnknown!, ACCESS_TOKEN, 'access');
    mixedUnknown!.refreshTokenEncrypted = 'garbage';
    wrongOwner!.accessTokenEncrypted = await rsaSeal(wrongOwner!, ACCESS_TOKEN, 'access', {
      type: 'user',
      id: 'someone-else',
    });
    const rows = [ownerless!, mixedUnknown!, wrongOwner!];
    const store = fakeStore(rows);

    const result = await runImp19KmsBackfillBatch(context({}, 'apply'), slackDeps(store, kms));

    expect(result.counts).toMatchObject({ migrated: 0, conflicted: 0, skipped: 3, unknown: 1 });
    expect(store.writeMigration).not.toHaveBeenCalled();
    for (const row of rows) expect(store.table.get(row.id)).toEqual(row);
  });

  it('counts a conflict when a live writer replaced the row between read and CAS', async () => {
    const kms = fakeGcpKms();
    const [row] = baseRows(1);
    row!.accessTokenEncrypted = await rsaSeal(row!, ACCESS_TOKEN, 'access');
    const store = fakeStore([row!]);
    const liveWrite = { ...row!, credentialVersion: 4, accessTokenEncrypted: 'live-writer' };
    const deps = slackDeps(store, kms, {
      writeMigration: async migration => {
        store.table.set(row!.id, liveWrite);
        return store.writeMigration(migration);
      },
    });

    const result = await runImp19KmsBackfillBatch(context({}, 'apply'), deps);

    expect(result.counts).toMatchObject({ migrated: 0, conflicted: 1 });
    expect(store.table.get(row!.id)).toEqual(liveWrite);
  });

  it.each([503, 403])(
    'fails closed when Cloud KMS encrypt answers %i and never writes RSA',
    async status => {
      const kms = fakeGcpKms();
      const [row] = baseRows(1);
      row!.accessTokenEncrypted = await rsaSeal(row!, ACCESS_TOKEN, 'access');
      const store = fakeStore([row!]);
      kms.failWith(status);

      await expect(
        runImp19KmsBackfillBatch(context({}, 'apply'), slackDeps(store, kms))
      ).rejects.toMatchObject({ name: 'OperatorBatchError', code: 'kms_encrypt_failed' });
      expect(store.writeMigration).not.toHaveBeenCalled();
      expect(store.table.get(row!.id)).toEqual(row);
    }
  );
});

describe('slack verify', () => {
  it.each(['dry-run', 'apply'] as const)(
    'really unwraps every KMS column and counts each failure without writing (%s)',
    async mode => {
      const kms = fakeGcpKms();
      const [good, wrongAad, tampered, rsa, unknown, ownerless] = baseRows(6);
      good!.accessTokenEncrypted = await kmsSeal(kms, good!, ACCESS_TOKEN, 'access');
      good!.refreshTokenEncrypted = await kmsSeal(kms, good!, REFRESH_TOKEN, 'refresh');
      wrongAad!.accessTokenEncrypted = await kmsSeal(kms, wrongAad!, ACCESS_TOKEN, 'access', 9);
      tampered!.accessTokenEncrypted = tamperKmsEnvelope(
        await kmsSeal(kms, tampered!, ACCESS_TOKEN, 'access')
      );
      rsa!.accessTokenEncrypted = await rsaSeal(rsa!, ACCESS_TOKEN, 'access');
      unknown!.accessTokenEncrypted = 'not-an-envelope';
      ownerless!.accessTokenEncrypted = await kmsSeal(kms, ownerless!, ACCESS_TOKEN, 'access');
      ownerless!.owner = null;
      const store = fakeStore([good!, wrongAad!, tampered!, rsa!, unknown!, ownerless!]);
      const decryptCallsBefore = kms.calls.filter(call => call.url.endsWith(':decrypt')).length;
      const deps = slackDeps(store, kms);

      const result = await runImp19KmsBackfillBatch(context({ action: 'verify' }, mode), deps);

      expect(result.counts).toEqual({
        scanned: 6,
        already_kms: 5,
        legacy_rsa: 1,
        unknown: 1,
        verify_ok: 2,
        verify_failed: 5,
      });
      // good (2 columns), wrongAad and tampered reached Cloud KMS; the ownerless row did not.
      expect(
        kms.calls.filter(call => call.url.endsWith(':decrypt')).length - decryptCallsBefore
      ).toBeGreaterThanOrEqual(3);
      expect(store.writeMigration).not.toHaveBeenCalled();
      expect(deps.createEncrypter).not.toHaveBeenCalled();
      expect(deps.loadRsaPrivateKeys).not.toHaveBeenCalled();
    }
  );

  it('aborts the batch on a Cloud KMS outage instead of counting rows as failed', async () => {
    const kms = fakeGcpKms();
    const [row] = baseRows(1);
    row!.accessTokenEncrypted = await kmsSeal(kms, row!, ACCESS_TOKEN, 'access');
    kms.failWith(503);

    await expect(
      runImp19KmsBackfillBatch(
        context({ action: 'verify' }, 'dry-run'),
        slackDeps(fakeStore([row!]), kms)
      )
    ).rejects.toMatchObject({ name: 'OperatorBatchError', code: 'kms_unavailable', status: 503 });
  });
});

describe('worker targets', () => {
  const ORIGINS = {
    scm: 'https://git-token-service.kilosessions.ai',
    'cloud-agent': 'https://cloud-agent-next.kilosessions.ai',
    kiloclaw: 'https://claw.kilosessions.ai',
  } as const;

  function harness(overrides: Record<string, string | undefined> = {}) {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      KILO_STS_WORKLOAD: undefined,
      GIT_TOKEN_SERVICE_API_URL: ORIGINS.scm,
      CLOUD_AGENT_NEXT_API_URL: ORIGINS['cloud-agent'],
      KILOCLAW_API_URL: ORIGINS.kiloclaw,
      ...overrides,
    });
    jest.resetModules();
    const mint = jest.mocked(
      jest.requireMock<typeof StsTokens>('@kilocode/web-shared/lib/sts-service-tokens')
        .stsCallerToken
    );
    mint.mockImplementation(async (_environment, request: ServiceTokenRequest) => request.scope);
    const fetch = jest.spyOn(globalThis, 'fetch');
    const { runImp19KmsBackfillBatch: run } =
      jest.requireActual<typeof Backfill>('./imp19-kms-backfill');
    return { mint, fetch, run };
  }

  function wireRequest(fetch: jest.SpiedFunction<typeof globalThis.fetch>): Request {
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    return new Request(url, init);
  }

  const okBody = { nextCursor: 'agent_environment_profile_vars:abc', counts: { scanned: 4 } };

  it.each([
    [
      'scm',
      `${ORIGINS.scm}/internal/operator/kms-backfill`,
      'x-kilo-service-authorization',
      { audience: 'git-token-service', scope: 'git-token-service:kms.backfill' },
    ],
    [
      'cloud-agent',
      `${ORIGINS['cloud-agent']}/internal/operator/kms-backfill`,
      'x-kilo-service-authorization',
      { audience: 'cloud-agent-next', scope: 'cloud-agent-next:kms.backfill' },
    ],
    [
      'kiloclaw',
      `${ORIGINS.kiloclaw}/api/platform/operator/kms-backfill`,
      'authorization',
      { audience: 'kiloclaw', scope: 'kiloclaw:kms.backfill' },
    ],
  ] as const)(
    'forwards %s with its scoped STS token in its receiver header only',
    async (target, url, header, scope) => {
      const { mint, fetch, run } = harness();
      fetch.mockResolvedValue(Response.json(okBody));

      const result = await run({
        mode: 'apply',
        cursor: 'some_table:prev',
        args: { target, action: 'backfill', table: 'some_table', batchSize: 10 },
      });

      expect(result).toEqual(okBody);
      expect(mint.mock.calls).toEqual([['production', scope]]);
      const request = wireRequest(fetch);
      expect(request.url).toBe(url);
      expect(request.method).toBe('POST');
      expect(request.redirect).toBe('error');
      expect(request.headers.get(header)).toBe(`Bearer ${scope.scope}`);
      const others = ['authorization', 'x-kilo-service-authorization', 'x-internal-api-key'].filter(
        name => name !== header
      );
      expect(others.map(name => request.headers.get(name))).toEqual(others.map(() => null));
      await expect(request.json()).resolves.toEqual({
        action: 'backfill',
        mode: 'apply',
        table: 'some_table',
        cursor: 'some_table:prev',
        batchSize: 10,
      });
    }
  );

  it('sends only the action and mode when no table, cursor or batch size is given', async () => {
    const { fetch, run } = harness();
    fetch.mockResolvedValue(Response.json({ nextCursor: null, counts: { verify_ok: 1 } }));

    await expect(
      run({ mode: 'dry-run', cursor: null, args: { target: 'kiloclaw', action: 'verify' } })
    ).resolves.toEqual({ nextCursor: null, counts: { verify_ok: 1 } });
    await expect(wireRequest(fetch).json()).resolves.toEqual({ action: 'verify', mode: 'dry-run' });
  });

  it('reports only the upstream status on a non-2xx response', async () => {
    const { fetch, run } = harness();
    fetch.mockResolvedValue(
      Response.json({ error: 'temporarily_unavailable', secret: 'xoxb-leak' }, { status: 503 })
    );

    const error = await run({
      mode: 'apply',
      cursor: null,
      args: { target: 'scm', action: 'backfill' },
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: 'OperatorBatchError',
      code: 'worker_http_503',
      status: 502,
    });
    expect(JSON.stringify(error)).not.toContain('xoxb-leak');
    expect(String(error)).not.toContain('xoxb-leak');
  });

  it.each([
    ['extra keys', { nextCursor: null, counts: {}, rows: [] }],
    ['negative counts', { nextCursor: null, counts: { scanned: -1 } }],
    ['a non-snake-case count key', { nextCursor: null, counts: { 'Secret-Name': 1 } }],
  ])('refuses a Worker response with %s', async (_label, body) => {
    const { fetch, run } = harness();
    fetch.mockResolvedValue(Response.json(body));

    await expect(
      run({ mode: 'dry-run', cursor: null, args: { target: 'cloud-agent', action: 'verify' } })
    ).rejects.toMatchObject({ code: 'worker_invalid_response', status: 502 });
  });

  it('refuses a Worker that returns the cursor it was given', async () => {
    const { fetch, run } = harness();
    fetch.mockResolvedValue(Response.json({ nextCursor: 't:1', counts: {} }));

    await expect(
      run({ mode: 'dry-run', cursor: 't:1', args: { target: 'scm', action: 'backfill' } })
    ).rejects.toMatchObject({ code: 'worker_pagination_stalled' });
  });

  it('maps a network failure without leaking its message', async () => {
    const { fetch, run } = harness();
    fetch.mockRejectedValue(new Error('connect ECONNREFUSED internal-host'));

    await expect(
      run({ mode: 'dry-run', cursor: null, args: { target: 'kiloclaw', action: 'verify' } })
    ).rejects.toMatchObject({ code: 'worker_unreachable', status: 502 });
  });

  it('sends nothing when the token mint fails', async () => {
    const { mint, fetch, run } = harness();
    mint.mockRejectedValue(new Error('sts down'));

    await expect(
      run({ mode: 'dry-run', cursor: null, args: { target: 'scm', action: 'verify' } })
    ).rejects.toMatchObject({ code: 'sts_token_unavailable', status: 503 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['a preview deployment', { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }],
    ['a non-canonical production URL', { KILOCLAW_API_URL: 'https://claw.example.test' }],
  ])('refuses %s before minting or sending (no shared-secret fallback)', async (_label, env) => {
    const { mint, fetch, run } = harness(env);

    await expect(
      run({ mode: 'dry-run', cursor: null, args: { target: 'kiloclaw', action: 'verify' } })
    ).rejects.toMatchObject({ code: 'sts_sender_refused', status: 500 });
    expect(mint).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a cursor longer than the Worker contract allows before any call', async () => {
    const { mint, fetch, run } = harness();

    await expect(
      run({
        mode: 'dry-run',
        cursor: `t:${'a'.repeat(300)}`,
        args: { target: 'scm', action: 'backfill' },
      })
    ).rejects.toMatchObject({ code: 'invalid_cursor', status: 400 });
    expect(mint).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('target=all rejects a table filter and malformed cursors', async () => {
    expect(
      Imp19KmsBackfillArgsSchema.safeParse({ target: 'all', action: 'verify', table: 'byoc' })
        .success
    ).toBe(false);
    expect(Imp19KmsBackfillArgsSchema.safeParse({ target: 'all', action: 'verify' }).success).toBe(
      true
    );

    const { fetch, run } = harness();
    await expect(
      run({ mode: 'dry-run', cursor: 'unknown|abc', args: { target: 'all', action: 'verify' } })
    ).rejects.toMatchObject({ code: 'invalid_cursor', status: 400 });
    await expect(
      run({ mode: 'dry-run', cursor: 'no-delimiter', args: { target: 'all', action: 'verify' } })
    ).rejects.toMatchObject({ code: 'invalid_cursor', status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('target=all walks slack -> scm -> cloud-agent -> kiloclaw in sequence with prefixed counts', async () => {
    const responses = [
      { nextCursor: 'user_github_app_tokens:u1', counts: { scanned: 2, verify_ok: 2 } },
      { nextCursor: null, counts: { scanned: 1, verify_ok: 1 } },
      { nextCursor: null, counts: { scanned: 3, verify_ok: 3 } },
      { nextCursor: null, counts: { scanned: 4, verify_ok: 4 } },
    ];
    let call = 0;
    const { fetch, run } = harness();
    fetch.mockImplementation(
      async () =>
        new Response(JSON.stringify(responses[call++]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    );

    const slackStep = await run(
      { mode: 'dry-run', cursor: null, args: { target: 'all', action: 'verify' } },
      {
        loadBatch: async () => [],
        writeMigration: async () => true,
        loadRsaPrivateKeys: async () => {
          throw new Error('unexpected');
        },
        createEncrypter: () => {
          throw new Error('unexpected');
        },
        createDecrypter: () => {
          throw new Error('unexpected');
        },
      }
    );
    expect(slackStep).toEqual({
      nextCursor: 'scm|',
      counts: {
        slack_already_kms: 0,
        slack_legacy_rsa: 0,
        slack_scanned: 0,
        slack_unknown: 0,
        slack_verify_failed: 0,
        slack_verify_ok: 0,
      },
    });

    const scm1 = await run({
      mode: 'dry-run',
      cursor: slackStep.nextCursor,
      args: { target: 'all', action: 'verify' },
    });
    expect(scm1).toEqual({
      nextCursor: 'scm|user_github_app_tokens:u1',
      counts: { scm_scanned: 2, scm_verify_ok: 2 },
    });

    const scm2 = await run({
      mode: 'dry-run',
      cursor: scm1.nextCursor,
      args: { target: 'all', action: 'verify' },
    });
    expect(scm2).toEqual({
      nextCursor: 'cloud-agent|',
      counts: { scm_scanned: 1, scm_verify_ok: 1 },
    });

    const ca = await run({
      mode: 'dry-run',
      cursor: scm2.nextCursor,
      args: { target: 'all', action: 'verify' },
    });
    expect(ca).toEqual({
      nextCursor: 'kiloclaw|',
      counts: { cloud_agent_scanned: 3, cloud_agent_verify_ok: 3 },
    });

    const kc = await run({
      mode: 'dry-run',
      cursor: ca.nextCursor,
      args: { target: 'all', action: 'verify' },
    });
    expect(kc).toEqual({
      nextCursor: null,
      counts: { kiloclaw_scanned: 4, kiloclaw_verify_ok: 4 },
    });
  });
});
