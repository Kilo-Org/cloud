import { constants, createCipheriv, generateKeyPairSync, publicEncrypt, randomBytes } from 'crypto';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyEnvelope,
  encodeKmsBackfillCursor,
  KmsBackfillResponseSchema,
  type GcpFederatedBinding,
  type KmsBackfillAction,
  type KmsBackfillMode,
} from '@kilocode/encryption';
import {
  aadForEncryptedSecret,
  buildKiloClawGoogleTarballAad,
} from '@kilocode/kiloclaw-secret-catalog';
import {
  STS_ISSUERS,
  STS_KILOCLAW_KMS_BACKFILL,
  STS_KILOCLAW_PLATFORM_WEB_CALL,
} from '@kilocode/sts-contracts';
import { resetInternalAuthObservation } from '@kilocode/worker-utils/internal-auth-observation';
import { sandboxIdFromInstanceId } from '@kilocode/worker-utils/instance-id';
import { internalApiMiddleware } from './auth/middleware';
import { sandboxIdFromUserId } from './auth/sandbox-id';
import { getWorkerDb } from './db';
import type * as DbModule from './db';
import { KiloClawInstance } from './durable-objects/kiloclaw-instance';
import { runKmsBackfill } from './durable-objects/kiloclaw-instance/kms-backfill';
import { createMutableState } from './durable-objects/kiloclaw-instance/state';
import { buildEnvVars } from './gateway/env';
import {
  createKiloClawEnvelopeReader,
  createKiloClawKmsEncrypter,
  decryptSecrets,
} from './kms-envelope';
import { platform } from './routes/platform';
import { KMS_BACKFILL_MAX_BATCH, KMS_BACKFILL_TABLE } from './routes/platform-kms-backfill';
import {
  EncryptedEnvelopeSchema,
  PersistedStateSchema,
  type EncryptedEnvelope,
  type LegacyRsaEnvelope,
  type PersistedState,
} from './schemas/instance-config';
import { createMockEnv, fakeKmsBinding } from './test-utils';
import type { AppEnv, KiloClawEnv } from './types';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class FakeDurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
  waitUntil: (promise: Promise<unknown>) => promise,
}));

vi.mock('@kilocode/worker-utils/device-session-auth', () => ({
  findActiveDeviceSession: vi.fn(),
}));

vi.mock('./db', async () => {
  const actual = await vi.importActual<typeof DbModule>('./db');
  return { ...actual, getWorkerDb: vi.fn() };
});

const INSTANCE_ID = '11111111-1111-4111-8111-111111111111';
const LEGACY_INSTANCE_ID = '22222222-2222-4222-8222-222222222222';
const KI_SANDBOX = sandboxIdFromInstanceId(INSTANCE_ID);
const LEGACY_USER_ID = 'legacy-user-1';
const LEGACY_SANDBOX = sandboxIdFromUserId(LEGACY_USER_ID);
const TARBALL = Buffer.from('fake-gog-tarball').toString('base64');
const ISSUER = STS_ISSUERS.production;

type Input = { action: KmsBackfillAction; mode: KmsBackfillMode };
const DRY_RUN: Input = { action: 'backfill', mode: 'dry-run' };
const APPLY: Input = { action: 'backfill', mode: 'apply' };
const VERIFY: Input = { action: 'verify', mode: 'dry-run' };

let rsaPublicKey: string;
let rsaPrivateKey: string;
let stsPrivateKey: CryptoKey;
let stsKid: string;
let jwks: { keys: Record<string, unknown>[] };
let originSeq = 0;
const ctx = { waitUntil: vi.fn() } as never;

beforeAll(async () => {
  const rsa = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  rsaPublicKey = rsa.publicKey;
  rsaPrivateKey = rsa.privateKey;
  const sts = await generateKeyPair('EdDSA', { extractable: true });
  stsPrivateKey = sts.privateKey;
  const exported = await exportJWK(sts.publicKey);
  stsKid = await calculateJwkThumbprint(exported);
  jwks = { keys: [{ ...exported, kid: stsKid, alg: 'EdDSA', use: 'sig' }] };
});

beforeEach(() => {
  resetInternalAuthObservation();
  vi.mocked(getWorkerDb).mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      return url === `${ISSUER}/.well-known/jwks.json`
        ? Response.json(jwks)
        : new Response(null, { status: 404 });
    })
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The legacy `AGENT_ENV_VARS_PRIVATE_KEY` envelope (RSA-OAEP wrapped DEK, AES-256-GCM, no AAD). */
function rsaSeal(value: string): LegacyRsaEnvelope {
  const dek = randomBytes(32);
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', dek, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const encryptedDEK = publicEncrypt(
    { key: rsaPublicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    dek
  );
  return {
    encryptedData: Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString('base64'),
    encryptedDEK: encryptedDEK.toString('base64'),
    algorithm: 'rsa-aes-256-gcm',
    version: 1,
  };
}

async function kmsSeal(
  binding: GcpFederatedBinding,
  value: string,
  aad: string
): Promise<EncryptedEnvelope> {
  const serialized = await createKiloClawKmsEncrypter({ KMS_GCP: binding })?.encrypt(value, aad);
  return EncryptedEnvelopeSchema.parse(JSON.parse(serialized ?? 'null'));
}

function doEnv(
  binding: GcpFederatedBinding | undefined,
  rsaKey: 'with-rsa-key' | 'without-rsa-key' = 'with-rsa-key'
): KiloClawEnv {
  return createMockEnv({
    KMS_GCP: binding,
    AGENT_ENV_VARS_PRIVATE_KEY: rsaKey === 'with-rsa-key' ? rsaPrivateKey : undefined,
  });
}

/** DO storage that structured-clones on every read and write, as the runtime does. */
function fakeStorage(seed: Record<string, unknown>) {
  const store = new Map<string, unknown>(Object.entries(structuredClone(seed)));
  return {
    store,
    get: vi.fn(
      async (keys: string[]) =>
        new Map(
          keys
            .filter(key => store.has(key))
            .map(key => [key, structuredClone(store.get(key))] as const)
        )
    ),
    put: vi.fn(async (entries: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(entries)) store.set(key, structuredClone(value));
    }),
  };
}

function createDo(env: KiloClawEnv, seed: Record<string, unknown>) {
  const storage = fakeStorage(seed);
  const doCtx = { storage, waitUntil: () => undefined };
  const instance = new KiloClawInstance(doCtx as unknown as DurableObjectState, env);
  return { instance, storage };
}

/** Parses stored DO state as loadState() does, so a value it would reject fails the test. */
function storedState(storage: { store: Map<string, unknown> }): PersistedState {
  return PersistedStateSchema.parse(Object.fromEntries(storage.store));
}

function storedEnvelopes(state: PersistedState): EncryptedEnvelope[] {
  const channels: Record<string, EncryptedEnvelope | undefined> = state.channels ?? {};
  return [
    ...Object.values(state.encryptedSecrets ?? {}),
    ...Object.values(channels).filter(envelope => envelope !== undefined),
    ...(state.googleCredentials ? [state.googleCredentials.gogConfigTarball] : []),
  ];
}

function running(sandboxId: string, fields: Record<string, unknown> = {}) {
  return {
    userId: 'user-1',
    sandboxId,
    status: 'running',
    flyMachineId: 'machine-1',
    flyVolumeId: 'vol-1',
    flyRegion: 'iad',
    ...fields,
  };
}

/**
 * Every encrypted field a DO stores: a custom env secret, a channel env secret and its legacy
 * `channels` mirror, a channel only in `channels` (older DOs), an already-migrated env secret,
 * and the gog tarball. Five legacy envelopes, one KMS envelope.
 */
async function fullFixture(binding: GcpFederatedBinding, sandboxId: string) {
  const telegram = rsaSeal('tg-token');
  return running(sandboxId, {
    envVars: { PLAIN_SETTING: 'plain' },
    encryptedSecrets: {
      CUSTOM_API_KEY: rsaSeal('custom-secret'),
      TELEGRAM_BOT_TOKEN: telegram,
      ALREADY_KMS: await kmsSeal(
        binding,
        'kms-secret',
        aadForEncryptedSecret(sandboxId, 'ALREADY_KMS')
      ),
    },
    channels: { telegramBotToken: telegram, discordBotToken: rsaSeal('discord-token') },
    googleCredentials: { gogConfigTarball: rsaSeal(TARBALL), email: 'user@example.test' },
  });
}

/** The container start path, with the RSA key absent: only KMS envelopes can open. */
async function startupSecrets(
  binding: GcpFederatedBinding,
  sandboxId: string,
  state: PersistedState
): Promise<Record<string, string>> {
  const { sensitive } = await buildEnvVars(doEnv(binding, 'without-rsa-key'), sandboxId, 'gw', {
    envVars: state.envVars ?? undefined,
    encryptedSecrets: state.encryptedSecrets ?? undefined,
    channels: state.channels ?? undefined,
    googleCredentials: state.googleCredentials ?? undefined,
  });
  return sensitive;
}

describe('KiloClawInstance.backfillOrVerifyKmsSecrets', () => {
  it('dry-run classifies every stored envelope with no KMS binding, no RSA key and no write', async () => {
    const { binding } = fakeKmsBinding();
    const { instance, storage } = createDo(
      doEnv(undefined, 'without-rsa-key'),
      await fullFixture(binding, KI_SANDBOX)
    );

    await expect(instance.backfillOrVerifyKmsSecrets(DRY_RUN)).resolves.toEqual({
      counts: { scanned: 6, already_kms: 1, legacy_rsa: 5 },
    });
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('apply seals every legacy envelope under KMS with its canonical AAD and keeps the rest', async () => {
    const { binding } = fakeKmsBinding();
    const { instance, storage } = createDo(doEnv(binding), await fullFixture(binding, KI_SANDBOX));

    await expect(instance.backfillOrVerifyKmsSecrets(APPLY)).resolves.toEqual({
      counts: { scanned: 6, already_kms: 1, legacy_rsa: 5, migrated: 5 },
    });

    expect(storage.put).toHaveBeenCalledTimes(1);
    expect(Object.keys(storage.put.mock.calls[0][0]).sort()).toEqual([
      'channels',
      'encryptedSecrets',
      'googleCredentials',
    ]);
    const state = storedState(storage);
    expect(storedEnvelopes(state).map(envelope => classifyEnvelope(envelope))).toEqual(
      Array(6).fill('gcp-kms')
    );
    expect(state).toMatchObject({
      status: 'running',
      flyMachineId: 'machine-1',
      envVars: { PLAIN_SETTING: 'plain' },
      googleCredentials: { email: 'user@example.test' },
    });
    await expect(startupSecrets(binding, KI_SANDBOX, state)).resolves.toMatchObject({
      CUSTOM_API_KEY: 'custom-secret',
      TELEGRAM_BOT_TOKEN: 'tg-token',
      DISCORD_BOT_TOKEN: 'discord-token',
      ALREADY_KMS: 'kms-secret',
      KILOCLAW_GOG_CONFIG_TARBALL: TARBALL,
    });

    // The in-memory state moved with storage, and a fresh DO loads the persisted state.
    await expect(instance.backfillOrVerifyKmsSecrets(VERIFY)).resolves.toEqual({
      counts: { scanned: 6, already_kms: 6, verify_ok: 6 },
    });
    const reloaded = createDo(doEnv(binding), Object.fromEntries(storage.store));
    await expect(reloaded.instance.backfillOrVerifyKmsSecrets(VERIFY)).resolves.toEqual({
      counts: { scanned: 6, already_kms: 6, verify_ok: 6 },
    });

    await expect(instance.backfillOrVerifyKmsSecrets(APPLY)).resolves.toEqual({
      counts: { scanned: 6, already_kms: 6 },
    });
    expect(storage.put).toHaveBeenCalledTimes(1);
  });

  it('binds the legacy user-keyed sandboxId into every new AAD', async () => {
    const { binding } = fakeKmsBinding();
    const { instance, storage } = createDo(
      doEnv(binding),
      running(LEGACY_SANDBOX, {
        userId: LEGACY_USER_ID,
        encryptedSecrets: { CUSTOM_API_KEY: rsaSeal('legacy-secret') },
        googleCredentials: { gogConfigTarball: rsaSeal(TARBALL) },
      })
    );

    await expect(instance.backfillOrVerifyKmsSecrets(APPLY)).resolves.toEqual({
      counts: { scanned: 2, legacy_rsa: 2, migrated: 2 },
    });
    const state = storedState(storage);
    await expect(startupSecrets(binding, LEGACY_SANDBOX, state)).resolves.toMatchObject({
      CUSTOM_API_KEY: 'legacy-secret',
      KILOCLAW_GOG_CONFIG_TARBALL: TARBALL,
    });
    await expect(startupSecrets(binding, KI_SANDBOX, state)).rejects.toThrow();
  });

  it('keeps a write that lands during the KMS calls and never resurrects a removed secret', async () => {
    const { binding } = fakeKmsBinding();
    const replacement = rsaSeal('rotated-by-user');
    let raced = false;
    // The first KMS seal lets another RPC rotate one secret and remove another before it returns.
    const racing: GcpFederatedBinding = {
      async fetch(input, init) {
        const url = String(input instanceof Request ? input.url : input);
        if (!raced && url.endsWith(':encrypt')) {
          raced = true;
          await instance.updateSecrets({ CUSTOM_API_KEY: replacement, REMOVED_KEY: null });
        }
        return binding.fetch(input, init);
      },
    };
    const { instance, storage } = createDo(
      doEnv(racing),
      running(KI_SANDBOX, {
        encryptedSecrets: {
          CUSTOM_API_KEY: rsaSeal('original'),
          REMOVED_KEY: rsaSeal('removed'),
          KEPT_KEY: rsaSeal('kept'),
        },
        googleCredentials: { gogConfigTarball: rsaSeal(TARBALL) },
      })
    );

    await expect(instance.backfillOrVerifyKmsSecrets(APPLY)).resolves.toEqual({
      counts: { scanned: 4, legacy_rsa: 4, migrated: 2, conflicted: 2 },
    });

    const state = storedState(storage);
    expect(state.encryptedSecrets?.CUSTOM_API_KEY).toEqual(replacement);
    expect(state.encryptedSecrets).not.toHaveProperty('REMOVED_KEY');
    expect(classifyEnvelope(state.encryptedSecrets?.KEPT_KEY)).toBe('gcp-kms');
    expect(classifyEnvelope(state.googleCredentials?.gogConfigTarball)).toBe('gcp-kms');
    const reader = createKiloClawEnvelopeReader({
      KMS_GCP: binding,
      AGENT_ENV_VARS_PRIVATE_KEY: rsaPrivateKey,
    });
    await expect(decryptSecrets(KI_SANDBOX, state.encryptedSecrets ?? {}, reader)).resolves.toEqual(
      { CUSTOM_API_KEY: 'rotated-by-user', KEPT_KEY: 'kept' }
    );
    // The concurrent legacy write is still legacy, and verify reports it.
    await expect(instance.backfillOrVerifyKmsSecrets(VERIFY)).resolves.toEqual({
      counts: { scanned: 3, already_kms: 2, legacy_rsa: 1, verify_ok: 2, verify_failed: 1 },
    });
  });

  it('fails closed without a write when Cloud KMS refuses a seal', async () => {
    const refusing: GcpFederatedBinding = {
      fetch: async () =>
        Response.json({ error: { code: 403, message: 'denied' } }, { status: 403 }),
    };
    const { instance, storage } = createDo(
      doEnv(refusing),
      running(KI_SANDBOX, { encryptedSecrets: { CUSTOM_API_KEY: rsaSeal('secret') } })
    );

    await expect(instance.backfillOrVerifyKmsSecrets(APPLY)).rejects.toThrow();
    expect(storage.put).not.toHaveBeenCalled();
    expect(classifyEnvelope(storedState(storage).encryptedSecrets?.CUSTOM_API_KEY)).toBe(
      'legacy-rsa'
    );
  });

  it('refuses apply without the KMS binding instead of keeping RSA', async () => {
    const { instance, storage } = createDo(
      doEnv(undefined),
      running(KI_SANDBOX, { encryptedSecrets: { CUSTOM_API_KEY: rsaSeal('secret') } })
    );

    await expect(instance.backfillOrVerifyKmsSecrets(APPLY)).rejects.toThrow(
      'KMS_GCP binding is required'
    );
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('leaves an undecryptable legacy envelope in place for verify to flag', async () => {
    const { binding } = fakeKmsBinding();
    const broken = { ...rsaSeal('a'), encryptedData: rsaSeal('b').encryptedData };
    const { instance, storage } = createDo(
      doEnv(binding),
      running(KI_SANDBOX, { encryptedSecrets: { BROKEN: broken, GOOD: rsaSeal('good') } })
    );

    await expect(instance.backfillOrVerifyKmsSecrets(APPLY)).resolves.toEqual({
      counts: { scanned: 2, legacy_rsa: 2, migrated: 1 },
    });
    expect(storedState(storage).encryptedSecrets?.BROKEN).toEqual(broken);
    await expect(instance.backfillOrVerifyKmsSecrets(VERIFY)).resolves.toEqual({
      counts: { scanned: 2, already_kms: 1, legacy_rsa: 1, verify_ok: 1, verify_failed: 1 },
    });
  });

  it.each([
    ['an unprovisioned DO', () => ({})],
    ['a running DO without envelopes', () => running(KI_SANDBOX)],
    [
      'a destroying DO',
      () =>
        running(KI_SANDBOX, {
          status: 'destroying',
          encryptedSecrets: { CUSTOM_API_KEY: rsaSeal('secret') },
        }),
    ],
  ])('skips %s in every action', async (_kind, seed) => {
    const { binding } = fakeKmsBinding();
    const { instance, storage } = createDo(doEnv(binding), seed());

    for (const input of [DRY_RUN, APPLY, VERIFY]) {
      await expect(instance.backfillOrVerifyKmsSecrets(input)).resolves.toEqual({
        counts: { scanned: 1, skipped: 1 },
      });
    }
    expect(storage.put).not.toHaveBeenCalled();
  });
});

describe('KMS backfill verify', () => {
  it('decrypts every gcp-kms envelope through Cloud KMS and fails legacy, foreign-AAD and tampered ones', async () => {
    const { binding, urls } = fakeKmsBinding();
    const tampered = await kmsSeal(
      binding,
      'tampered',
      aadForEncryptedSecret(KI_SANDBOX, 'TAMPERED')
    );
    const seed = running(KI_SANDBOX, {
      encryptedSecrets: {
        GOOD: await kmsSeal(binding, 'good', aadForEncryptedSecret(KI_SANDBOX, 'GOOD')),
        // Sealed for another sandbox, and for another env var name of this sandbox.
        FOREIGN: await kmsSeal(
          binding,
          'foreign',
          aadForEncryptedSecret(LEGACY_SANDBOX, 'FOREIGN')
        ),
        MISNAMED: await kmsSeal(binding, 'misnamed', aadForEncryptedSecret(KI_SANDBOX, 'OTHER')),
        TAMPERED: EncryptedEnvelopeSchema.parse({
          ...tampered,
          tag: Buffer.alloc(16).toString('base64'),
        }),
        LEGACY: rsaSeal('legacy'),
      },
      googleCredentials: {
        gogConfigTarball: await kmsSeal(
          binding,
          TARBALL,
          buildKiloClawGoogleTarballAad(KI_SANDBOX)
        ),
      },
    });
    urls.length = 0;
    const { instance, storage } = createDo(doEnv(binding), seed);

    for (const mode of ['dry-run', 'apply'] as const) {
      await expect(
        instance.backfillOrVerifyKmsSecrets({ action: 'verify', mode })
      ).resolves.toEqual({
        counts: { scanned: 6, already_kms: 5, legacy_rsa: 1, verify_ok: 2, verify_failed: 4 },
      });
    }
    expect(storage.put).not.toHaveBeenCalled();
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every(url => url.endsWith(':decrypt'))).toBe(true);
  });

  it('counts an envelope it cannot classify as unknown and failed, and never writes it', async () => {
    const state = createMutableState();
    state.loaded = true;
    state.status = 'running';
    state.sandboxId = KI_SANDBOX;
    // A shape PersistedStateSchema never admits; only a hand-built state can hold it.
    state.encryptedSecrets = { ODD: { algorithm: 'rot13' } as unknown as EncryptedEnvelope };
    const persist = vi.fn(async () => undefined);
    const rt = { env: {}, state, persist };

    await expect(runKmsBackfill(rt, VERIFY)).resolves.toEqual({
      counts: { scanned: 1, unknown: 1, verify_failed: 1 },
    });
    await expect(runKmsBackfill(rt, APPLY)).resolves.toEqual({
      counts: { scanned: 1, unknown: 1 },
    });
    expect(persist).not.toHaveBeenCalled();
  });

  it('refuses to verify gcp-kms envelopes without the KMS binding', async () => {
    const { binding } = fakeKmsBinding();
    const { instance } = createDo(
      doEnv(undefined),
      running(KI_SANDBOX, {
        encryptedSecrets: {
          GOOD: await kmsSeal(binding, 'good', aadForEncryptedSecret(KI_SANDBOX, 'GOOD')),
        },
      })
    );

    await expect(instance.backfillOrVerifyKmsSecrets(VERIFY)).rejects.toThrow(
      'KMS_GCP binding is required'
    );
  });
});

describe('POST /api/platform/operator/kms-backfill', () => {
  type Row = { id: string; sandboxId: string };
  type PageQuery = {
    select(): PageQuery;
    from(): PageQuery;
    where(condition: SQL | undefined): PageQuery;
    orderBy(): PageQuery;
    limit(limit: number): Promise<Row[]>;
  };

  async function stsBearer(workload: string, scope: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      iss: ISSUER,
      exp: now + 300,
      aud: 'kiloclaw',
      sub: `service:${workload}`,
      client_id: workload,
      iat: now,
      jti: crypto.randomUUID(),
      scope,
      req: workload,
      env: 'production',
    })
      .setProtectedHeader({ typ: 'at+jwt', kid: stsKid, alg: 'EdDSA' })
      .sign(stsPrivateKey);
    return `Bearer ${token}`;
  }

  const webBearer = () => stsBearer('web', STS_KILOCLAW_KMS_BACKFILL.scope);

  /** Production STS settings and a DO namespace over real Instance DOs, keyed by DO name. */
  function routeEnv(
    base: KiloClawEnv,
    dos: Map<string, KiloClawInstance>,
    requested: string[] = []
  ) {
    originSeq += 1;
    return {
      ...base,
      HYPERDRIVE: { connectionString: 'postgres://test' },
      KILOCLAW_INSTANCE: {
        idFromName: (name: string) => {
          requested.push(name);
          return name;
        },
        get: (name: string) => dos.get(name) ?? createDo(base, {}).instance,
      },
      INTERNAL_API_SECRET: 'legacy-internal-secret',
      WORKER_ENV: 'production',
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: `https://claw-${originSeq}.test`,
    };
  }

  function pageDb(rows: Row[]) {
    const seen: { where?: SQL; limit?: number } = {};
    const query: PageQuery = {
      select: () => query,
      from: () => query,
      where: condition => {
        seen.where = condition;
        return query;
      },
      orderBy: () => query,
      limit: async limit => {
        seen.limit = limit;
        return rows.slice(0, limit);
      },
    };
    vi.mocked(getWorkerDb).mockReturnValue(query as never);
    return seen;
  }

  function renderedWhere(seen: { where?: SQL }) {
    if (!seen.where) throw new Error('the page query had no WHERE clause');
    return new PgDialect().sqlToQuery(seen.where);
  }

  async function postBackfill(env: unknown, body: unknown, headers: Record<string, string> = {}) {
    const app = new Hono<AppEnv>();
    app.use('/api/platform/*', internalApiMiddleware);
    app.route('/api/platform', platform);
    return app.request(
      '/api/platform/operator/kms-backfill',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      },
      env as never,
      ctx
    );
  }

  async function backfillResponse(res: Response) {
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    return KmsBackfillResponseSchema.parse(await res.json());
  }

  it('migrates every active row in its DO, routing a legacy row to its user-keyed DO', async () => {
    const { binding } = fakeKmsBinding();
    const base = doEnv(binding);
    const ki = createDo(base, await fullFixture(binding, KI_SANDBOX));
    const legacy = createDo(
      base,
      running(LEGACY_SANDBOX, {
        userId: LEGACY_USER_ID,
        encryptedSecrets: { CUSTOM_API_KEY: rsaSeal('legacy-secret') },
      })
    );
    const requested: string[] = [];
    const env = routeEnv(
      base,
      new Map([
        [INSTANCE_ID, ki.instance],
        [LEGACY_USER_ID, legacy.instance],
      ]),
      requested
    );
    const seen = pageDb([
      { id: INSTANCE_ID, sandboxId: KI_SANDBOX },
      { id: LEGACY_INSTANCE_ID, sandboxId: LEGACY_SANDBOX },
    ]);

    const applied = await backfillResponse(
      await postBackfill(env, APPLY, { authorization: await webBearer() })
    );

    expect(applied).toEqual({
      nextCursor: null,
      counts: { scanned: 7, already_kms: 1, legacy_rsa: 6, migrated: 6 },
    });
    expect([...requested].sort()).toEqual([INSTANCE_ID, LEGACY_USER_ID].sort());
    expect(seen.limit).toBe(KMS_BACKFILL_MAX_BATCH);
    const where = renderedWhere(seen);
    expect(where.sql).toMatch(/"kiloclaw_instances"\."destroyed_at" is null/);
    expect(where.sql).not.toContain('>');
    expect(where.params).toEqual([]);
    await expect(
      startupSecrets(binding, LEGACY_SANDBOX, storedState(legacy.storage))
    ).resolves.toMatchObject({ CUSTOM_API_KEY: 'legacy-secret' });

    const verified = await backfillResponse(
      await postBackfill(env, VERIFY, { authorization: await webBearer() })
    );
    expect(verified).toEqual({
      nextCursor: null,
      counts: { scanned: 7, already_kms: 7, verify_ok: 7 },
    });
  });

  it('dry-run writes nothing and calls no KMS', async () => {
    const { binding, urls } = fakeKmsBinding();
    const base = doEnv(binding);
    const ki = createDo(base, await fullFixture(binding, KI_SANDBOX));
    urls.length = 0;
    pageDb([{ id: INSTANCE_ID, sandboxId: KI_SANDBOX }]);

    const res = await postBackfill(routeEnv(base, new Map([[INSTANCE_ID, ki.instance]])), DRY_RUN, {
      authorization: await webBearer(),
    });

    expect(await backfillResponse(res)).toEqual({
      nextCursor: null,
      counts: { scanned: 6, already_kms: 1, legacy_rsa: 5 },
    });
    expect(ki.storage.put).not.toHaveBeenCalled();
    expect(urls).toEqual([]);
  });

  it('pages by id with a capped batch and an opaque cursor', async () => {
    const ids = [
      '33333333-3333-4333-8333-333333333331',
      '33333333-3333-4333-8333-333333333332',
      '33333333-3333-4333-8333-333333333333',
    ];
    const seen = pageDb(ids.map(id => ({ id, sandboxId: sandboxIdFromInstanceId(id) })));
    const env = routeEnv(doEnv(fakeKmsBinding().binding), new Map());

    const first = await backfillResponse(
      await postBackfill(env, { ...DRY_RUN, batchSize: 2 }, { authorization: await webBearer() })
    );
    expect(first).toEqual({
      nextCursor: encodeKmsBackfillCursor(KMS_BACKFILL_TABLE, ids[1]),
      counts: { scanned: 2, skipped: 2 },
    });
    expect(seen.limit).toBe(2);

    const second = await backfillResponse(
      await postBackfill(
        env,
        { ...DRY_RUN, batchSize: 50, cursor: first.nextCursor },
        { authorization: await webBearer() }
      )
    );
    expect(seen.limit).toBe(KMS_BACKFILL_MAX_BATCH);
    const where = renderedWhere(seen);
    expect(where.sql).toMatch(/"kiloclaw_instances"\."destroyed_at" is null/);
    expect(where.sql).toMatch(/"kiloclaw_instances"\."id" > \$1/);
    expect(where.params).toEqual([ids[1]]);
    expect(second.nextCursor).toBeNull();
  });

  it.each([
    ['an unknown field', { ...APPLY, extra: true }],
    ['an unknown action', { action: 'migrate', mode: 'apply' }],
    ['another table', { ...APPLY, table: 'git_tokens' }],
    ['a cursor for another table', { ...APPLY, cursor: `git_tokens:${INSTANCE_ID}` }],
    ['a cursor without an instance id', { ...APPLY, cursor: `${KMS_BACKFILL_TABLE}:not-a-uuid` }],
  ])('refuses %s with 400 before reading the database', async (_kind, body) => {
    const res = await postBackfill(routeEnv(doEnv(undefined), new Map()), body, {
      authorization: await webBearer(),
    });

    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('answers 502 without counts or writes when a DO cannot seal under KMS', async () => {
    const refusing: GcpFederatedBinding = {
      fetch: async () =>
        Response.json({ error: { code: 403, message: 'denied' } }, { status: 403 }),
    };
    const base = doEnv(refusing);
    const ki = createDo(
      base,
      running(KI_SANDBOX, { encryptedSecrets: { CUSTOM_API_KEY: rsaSeal('secret') } })
    );
    pageDb([{ id: INSTANCE_ID, sandboxId: KI_SANDBOX }]);

    const res = await postBackfill(routeEnv(base, new Map([[INSTANCE_ID, ki.instance]])), APPLY, {
      authorization: await webBearer(),
    });

    expect(res.status).toBe(502);
    expect(res.headers.get('cache-control')).toBe('no-store');
    await expect(res.json()).resolves.toEqual({ error: 'KMS backfill batch failed' });
    expect(ki.storage.put).not.toHaveBeenCalled();
  });

  it.each([
    ['no credential', async () => ({}), 401],
    [
      'the legacy shared secret',
      async () => ({ 'x-internal-api-key': 'legacy-internal-secret' }),
      401,
    ],
    [
      "Web's general platform scope",
      async () => ({
        authorization: await stsBearer('web', STS_KILOCLAW_PLATFORM_WEB_CALL.scope),
      }),
      403,
    ],
    [
      'another workload holding the backfill scope',
      async () => ({
        authorization: await stsBearer('kiloclaw-billing', STS_KILOCLAW_KMS_BACKFILL.scope),
      }),
      403,
    ],
  ])('refuses %s before any database or DO work', async (_kind, headers, status) => {
    const res = await postBackfill(routeEnv(doEnv(undefined), new Map()), APPLY, await headers());

    expect(res.status).toBe(status);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(getWorkerDb).not.toHaveBeenCalled();
  });
});
