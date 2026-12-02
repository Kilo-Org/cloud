import { SecretNameSchema, WorkloadNameSchema } from '@kilocode/sts-contracts';
import { withDORetry } from '@kilocode/worker-utils';
import { DurableObject } from 'cloudflare:workers';
import { eq } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { base64url } from 'jose';
import { z } from 'zod';
import migrations from '../../drizzle.bundle/migrations';
import { createEncryptionKey, openJson, sealJson } from '../../src/crypto/aes';
import { loadOrCreateKey } from '../../src/crypto/key-store';
import * as schema from '../../src/db/bundle-schema';
import { getRefresherStub } from '../../src/dos/stubs';
import { readConfig, type Env } from '../../src/env';
import { loadPolicies } from '../../src/policy/load';

// Pinned to 7cc4e76017: src/types.ts. Do not substitute current production validators here.
export const PinnedLegacyBundleSecretsSchema = z.record(
  SecretNameSchema,
  z.strictObject({
    value: z.string(),
    version: z.number().int().nonnegative(),
    id: z.string().min(1),
  })
);

export const PinnedLegacyWorkloadBundleSchema = z.strictObject({
  workload: WorkloadNameSchema,
  secrets: PinnedLegacyBundleSecretsSchema,
  missing: z.array(SecretNameSchema),
  fetchedAt: z.iso.datetime(),
  policyHash: z.string().min(1),
  stale: z.boolean(),
});

type LegacyWorkloadBundle = z.infer<typeof PinnedLegacyWorkloadBundleSchema>;
const BundleKeysSchema = z.strictObject({ sealKey: z.string().min(1), etagKey: z.string().min(1) });

async function legacyEtag(key: string, bundle: LegacyWorkloadBundle): Promise<string> {
  const entries = Object.keys(bundle.secrets)
    .sort()
    .map(name => {
      const secret = bundle.secrets[name];
      return [name, secret.id, secret.version, secret.value];
    });
  const material = JSON.stringify([bundle.policyHash, entries, [...bundle.missing].sort()]);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    base64url.decode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(material));
  return `"${base64url.encode(new Uint8Array(mac))}"`;
}

export const compatPolicies = loadPolicies({
  'o11y.yaml': `
workload: o11y
environments: [staging]
identity:
  kind: worker-binding
secrets: [O11Y_CF_AE_API_TOKEN, O11Y_SLACK_WEBHOOK_PAGE]
environmentGrants:
  staging:
    aliases: { O11Y_CF_AE_API_TOKEN: CANONICAL }
`,
});

type LegacyReplicaEnv = Env & { COMPAT_REFRESHER_DO: Env['STS_REFRESHER_DO'] };

// The put, cold fill, and sealed-row reader from 7cc4e76017's BundleDO, without delivery/audit.
export class LegacyBundleReceiverDO extends DurableObject<LegacyReplicaEnv> {
  readonly #db: DrizzleSqliteDODatabase<typeof schema>;

  constructor(ctx: DurableObjectState, env: LegacyReplicaEnv) {
    super(ctx, env);
    this.#db = drizzle(ctx.storage, { schema });
    void ctx.blockConcurrencyWhile(async () => {
      await migrate(this.#db, migrations);
    });
  }

  async putBundle(raw: LegacyWorkloadBundle) {
    return await this.#writeBundle(PinnedLegacyWorkloadBundleSchema.parse(raw));
  }

  async readBundle(workload: string) {
    const existing = this.#readRow();
    if (existing === undefined) {
      const env = { ...this.env, STS_REFRESHER_DO: this.env.COMPAT_REFRESHER_DO };
      const config = readConfig(env);
      const result = await withDORetry(
        () => getRefresherStub(env, config),
        async stub => await stub.buildBundle(workload),
        'sts.bundle.fill'
      );
      if (result.status !== 'built') return null;
      // The pinned revision writes only result.bundle, then strictly opens the sealed secrets.
      await this.#writeBundle(result.bundle);
    }
    const row = this.#readRow();
    if (row === undefined) throw new Error('legacy bundle was not stored');
    const keys = await this.#keys();
    return {
      secrets: PinnedLegacyBundleSecretsSchema.parse(await openJson(keys.sealKey, row)),
      missing: row.missing,
      etag: row.etag,
    };
  }

  #readRow() {
    return this.#db.select().from(schema.bundle).where(eq(schema.bundle.id, 1)).get();
  }

  #keys() {
    return loadOrCreateKey({
      storage: this.ctx.storage,
      name: 'bundle-keys',
      schema: BundleKeysSchema,
      create: () => ({ sealKey: createEncryptionKey(), etagKey: createEncryptionKey() }),
    });
  }

  async #writeBundle(bundle: LegacyWorkloadBundle) {
    const keys = await this.#keys();
    const etag = await legacyEtag(keys.etagKey, bundle);
    const existing = this.#readRow();
    if (existing?.etag === etag) {
      this.#db
        .update(schema.bundle)
        .set({ fetchedAt: bundle.fetchedAt, stale: bundle.stale })
        .where(eq(schema.bundle.id, 1))
        .run();
      return { status: 'stored' as const, changed: false, etag };
    }

    const row = {
      id: 1,
      workload: bundle.workload,
      environment: readConfig(this.env).environment,
      etag,
      policyHash: bundle.policyHash,
      fetchedAt: bundle.fetchedAt,
      stale: bundle.stale,
      missing: bundle.missing,
      ...(await sealJson(keys.sealKey, bundle.secrets)),
    };
    this.#db
      .insert(schema.bundle)
      .values(row)
      .onConflictDoUpdate({ target: schema.bundle.id, set: row })
      .run();
    return { status: 'stored' as const, changed: true, etag };
  }
}
