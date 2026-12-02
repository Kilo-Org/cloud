import { DEFAULT_DO_RETRY_CONFIG, withDORetry } from '@kilocode/worker-utils';
import {
  BundleRequestSchema,
  type BundleRequest,
  type BundleResult,
  type BundleSecret,
} from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { eq, lt, sql } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';
import migrations from '../../drizzle.bundle/migrations';
import { bundleDeliveredEvent } from '../audit/events';
import { AuditLog } from '../audit/log';
import { computeBundleEtag } from '../bundle/etag';
import {
  AUDIT_RETRY_AFTER_SECONDS,
  BUNDLE_OBJECT_DEADLINE_MS,
  COLD_FILL_RETRY_AFTER_SECONDS,
  DELIVERY_COUNTER_RETENTION_MS,
  MANAGER_RETRY_AFTER_SECONDS,
  STALE_AFTER_MS,
  REFRESHER_CHECK_INTERVAL_MS,
  RELAY_DELAY_MS,
  RELAY_RETRY_MS,
} from '../constants';
import { createEncryptionKey, openJson, sealJson } from '../crypto/aes';
import { loadOrCreateKey } from '../crypto/key-store';
import * as schema from '../db/bundle-schema';
import { readConfig, type Env, type StsConfig } from '../env';
import { GithubRunSchema, type GithubRun } from '../identity/verify';
import { policyIndex } from '../policy';
import type { PolicyIndex } from '../policy/load';
import type { Policy } from '../policy/schema';
import {
  BundleProvenanceSchema,
  BundleSecretsSchema,
  BundleTargetSchema,
  VersionedWorkloadBundleSchema,
  WorkloadBundleSchema,
  legacyBundle,
  restoreBundleProvenance,
  type BundleProvenance,
  type BundleSecrets,
  type PutBundleResult,
  type VersionedWorkloadBundle,
  type WorkloadBundle,
} from '../types';
import { getBundleId, getRefresherStub } from './stubs';

type BundleDatabase = DrizzleSqliteDODatabase<typeof schema>;
type BundleRow = typeof schema.bundle.$inferSelect;
type BundleRevision = { row: BundleRow; sidecar: unknown };
type BundleFill = BundleRevision | 'retry_soon' | null;
type BundleKeys = { sealKey: string; etagKey: string };

/** KV storage key of the seal and ETag keys (see `crypto/key-store.ts`). */
const BUNDLE_KEYS_NAME = 'bundle-keys';
const FILL_ID_KEY = 'bundle-fill-id';
const BUNDLE_GENERATION_KEY = 'bundle-generation';
const BUNDLE_LAST_WRITE_LEGACY_KEY = 'bundle-last-write-legacy';
const BUNDLE_PROVENANCE_KEY = 'bundle-provenance-v1';

const BundleKeysSchema = z.strictObject({
  sealKey: z.string().min(1),
  etagKey: z.string().min(1),
});

const BundleSidecarSchema = z.strictObject({
  rowIv: z.string().min(1),
  iv: z.string().min(1),
  ciphertext: z.string().min(1),
});

const SealedProvenanceSchema = z.strictObject({
  rowIv: z.string().min(1),
  provenance: BundleProvenanceSchema,
});

function parseBundle(raw: WorkloadBundle, rawProvenance?: BundleProvenance): WorkloadBundle {
  const bundle = WorkloadBundleSchema.parse(raw);
  if (rawProvenance !== undefined) {
    bundle.missing = restoreBundleProvenance(
      bundle.secrets,
      bundle.missing,
      BundleProvenanceSchema.parse(rawProvenance)
    );
  }
  return bundle;
}

type TargetValidator = { kind: 'not_modified'; sourceEtag: string; etag: string };

/**
 * A stored bundle, the copy projected to a different policy, or a cached conditional match.
 */
type ServedBundle =
  | { kind: 'stored'; etag: string }
  | { kind: 'narrowed'; etag: string; secrets: BundleSecrets; missing: string[] }
  | TargetValidator;

type BundleWrite =
  | { status: 'stored'; revision: BundleRevision; changed: boolean }
  | { status: 'superseded'; revision: BundleRevision };

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

function utcMinute(time: number): string {
  return new Date(time).toISOString().slice(0, 16);
}

/**
 * One object per environment and workload. It holds the workload's bundle sealed with a key it
 * generated itself, and it appends the delivery audit row in the same call that hands the bundle
 * out. Callers do not retry a delivery: a retry after a committed append would audit twice. A stub
 * can call every prototype method, so everything but `getBundle`, `putBundle`, `putBundleV2`
 * and `alarm` is ECMAScript-private: no caller reaches the seal or ETag key.
 */
export class BundleDO extends DurableObject<Env> {
  /** The policies this object serves; a test fixture's subclass sets its own. */
  static readonly policies: PolicyIndex = policyIndex;

  readonly #config: StsConfig;
  readonly #db: BundleDatabase;
  readonly #audit: AuditLog;
  readonly #policies: PolicyIndex;
  #keys: Promise<BundleKeys> | null = null;
  #pendingFill: Promise<BundleFill> | null = null;
  #refresherCheckedAt = 0;
  // One validation record per target's secret-policy hash; no plaintext is cached.
  #targetValidators?: Map<string, TargetValidator>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#config = readConfig(env);
    this.#policies = new.target.policies;
    this.#db = drizzle(ctx.storage, { schema });
    this.#audit = new AuditLog(ctx.storage, env.AUDIT_QUEUE);
    void ctx.blockConcurrencyWhile(async () => {
      await migrate(this.#db, migrations);
    });
  }

  async getBundle(
    workload: string,
    environment: string,
    request: BundleRequest,
    run: GithubRun | null = null,
    vercelTarget?: string
  ): Promise<BundleResult> {
    const target = BundleTargetSchema.parse({ workload, environment });
    const ifNoneMatch = BundleRequestSchema.parse(request).ifNoneMatch;
    // RPC hands over whatever the caller sent; the broker sends a verified token's run, so
    // anything else is a bug, refused before it can reach the delivery row.
    const parsedRun = GithubRunSchema.nullable().safeParse(run);
    if (!parsedRun.success) {
      console.error('sts: malformed GitHub run at the bundle boundary; the read is refused', {
        workload: target.workload,
      });
      return {
        status: 'unavailable',
        reason: 'internal',
        retryAfterSeconds: AUDIT_RETRY_AFTER_SECONDS,
      };
    }

    if (target.environment !== this.#config.environment) {
      return { status: 'denied', reason: 'environment_mismatch' };
    }
    if (!this.ctx.id.equals(getBundleId(this.env, this.#config, target.workload))) {
      // Addressed by a name that is not this workload's: refuse rather than serve another bundle.
      return {
        status: 'unavailable',
        reason: 'internal',
        retryAfterSeconds: AUDIT_RETRY_AFTER_SECONDS,
      };
    }
    const policy = this.#policies.get(this.#config.environment, target.workload, vercelTarget);
    if (policy === null) {
      return {
        status: 'denied',
        reason: this.#policies.has(target.workload) ? 'environment_mismatch' : 'unknown_workload',
      };
    }
    if (
      policy.identity.kind === 'vercel-oidc' &&
      target.environment === 'staging' &&
      vercelTarget === undefined
    ) {
      return { status: 'denied', reason: 'identity_rejected' };
    }
    this.#checkRefresher();

    const revision = this.#readRevision() ?? (await this.#fill(target.workload));
    if (revision === null || revision === 'retry_soon') {
      return {
        status: 'unavailable',
        reason: 'manager_unreachable_no_copy',
        retryAfterSeconds:
          revision === 'retry_soon' ? COLD_FILL_RETRY_AFTER_SECONDS : MANAGER_RETRY_AFTER_SECONDS,
      };
    }

    const { row } = revision;
    const served = await this.#serve(revision, policy, ifNoneMatch, vercelTarget);
    if (served === null) {
      return {
        status: 'unavailable',
        reason: 'internal',
        retryAfterSeconds: MANAGER_RETRY_AFTER_SECONDS,
      };
    }
    const { etag } = served;
    // A copy whose pushes keep failing is stale even though no failed read marked it.
    const stale = row.stale || Date.now() - Date.parse(row.fetchedAt) > STALE_AFTER_MS;
    if (served.kind === 'not_modified' || ifNoneMatch === etag) {
      await this.#recordNotModified();
      return { status: 'not_modified', etag, stale, fetchedAt: row.fetchedAt };
    }

    const contents = served.kind === 'stored' ? await this.#open(revision) : served;
    if (contents === null) {
      return {
        status: 'unavailable',
        reason: 'internal',
        retryAfterSeconds: MANAGER_RETRY_AFTER_SECONDS,
      };
    }
    const { secrets, missing } = contents;
    try {
      await this.#audit.append(
        this.#stream(target.workload),
        bundleDeliveredEvent({
          environment: this.#config.environment,
          workload: target.workload,
          etag,
          stale,
          secrets: Object.entries(secrets).map(([name, secret]) => ({
            name,
            version: secret.version,
            sharedTarget: secret.sharedTarget,
            source: secret.source,
          })),
          missing,
          run: parsedRun.data,
        })
      );
    } catch (error) {
      console.error('sts: delivery audit append failed; the read is refused', {
        workload: target.workload,
        reason: errorName(error),
      });
      return {
        status: 'unavailable',
        reason: 'audit_write_failed',
        retryAfterSeconds: AUDIT_RETRY_AFTER_SECONDS,
      };
    }
    await this.#scheduleRelay();

    const delivered: Record<string, BundleSecret> = {};
    for (const [name, secret] of Object.entries(secrets)) {
      delivered[name] = { value: secret.value, version: secret.version };
    }
    return {
      status: 'ok',
      workload: target.workload,
      environment: this.#config.environment,
      etag,
      stale,
      fetchedAt: row.fetchedAt,
      secrets: delivered,
      missing,
    };
  }

  /** Called by the refresher, including older versions that do not send provenance. */
  async putBundle(
    raw: WorkloadBundle,
    provenance?: BundleProvenance,
    generation?: number
  ): Promise<PutBundleResult> {
    const bundle = parseBundle(raw, provenance);
    const fence =
      generation === undefined
        ? undefined
        : VersionedWorkloadBundleSchema.shape.generation.parse(generation);
    return await this.#putBundle(bundle, fence);
  }

  async putBundleV2(raw: VersionedWorkloadBundle): Promise<PutBundleResult> {
    const bundle = VersionedWorkloadBundleSchema.parse(raw);
    return await this.#putBundle(bundle, bundle.generation);
  }

  async #putBundle(bundle: WorkloadBundle, generation?: number): Promise<PutBundleResult> {
    if (!this.ctx.id.equals(getBundleId(this.env, this.#config, bundle.workload))) {
      // Addressed by a name that is not this workload's: refuse rather than store another bundle.
      return { status: 'mismatch' };
    }
    const result = await this.#writeBundle(bundle, generation);
    if (result.status === 'superseded') return { status: 'superseded' };
    return { status: 'stored', changed: result.changed, etag: result.revision.row.etag };
  }

  async alarm(): Promise<void> {
    const row = this.#readBundle();
    let relayFailed = false;
    if (row !== null) {
      try {
        await this.#audit.relay(this.#stream(row.workload));
      } catch (error) {
        relayFailed = true;
        console.warn('sts: bundle audit relay failed; rows stay for the next alarm', {
          workload: row.workload,
          reason: errorName(error),
        });
      }
    }
    const now = Date.now();
    if (now >= this.#audit.nextPruneAt()) {
      this.#db
        .delete(schema.deliveryCounter)
        .where(lt(schema.deliveryCounter.minute, utcMinute(now - DELIVERY_COUNTER_RETENTION_MS)))
        .run();
    }
    this.#audit.pruneIfDue(now);
    await this.#scheduleNextAlarm(Date.now(), relayFailed);
  }

  /**
   * Asks the refresher to confirm its alarm loop, at most once a minute and off the read path, so
   * a refresher that lost its alarm restarts within a minute of the next read.
   */
  #checkRefresher(): void {
    const now = Date.now();
    if (now - this.#refresherCheckedAt < REFRESHER_CHECK_INTERVAL_MS) return;
    this.#refresherCheckedAt = now;
    this.ctx.waitUntil(
      withDORetry(
        () => getRefresherStub(this.env, this.#config),
        stub => stub.ensureStarted(),
        'sts.ensureStarted'
      ).catch((error: unknown) => {
        console.warn('sts: refresher check failed', { reason: errorName(error) });
      })
    );
  }

  /** Concurrent reads of an empty object share one fill. */
  #fill(workload: string): Promise<BundleFill> {
    if (this.#pendingFill !== null) return this.#pendingFill;
    const pending = this.#performFill(workload).finally(() => {
      this.#pendingFill = null;
    });
    this.#pendingFill = pending;
    return pending;
  }

  async #performFill(workload: string): Promise<BundleFill> {
    try {
      const now = Date.now();
      const kv = this.ctx.storage.kv;
      const fillId = Math.max(now, (kv.get<number>(FILL_ID_KEY) ?? 0) + 1);
      kv.put(FILL_ID_KEY, fillId);
      const request = { workload, fillId };
      let attempted = false;
      const fill = await withDORetry(
        () => getRefresherStub(this.env, this.#config),
        async stub => {
          const replay = attempted;
          attempted = true;
          const result = await stub.buildBundleV2(request);
          try {
            if (result.status === 'built') return result.bundle;
            // Older receivers return bare unavailable when a replay finds only the claim.
            return result.status === 'retry_soon' || (replay && result.status === 'unavailable')
              ? 'retry_soon'
              : null;
          } finally {
            (result as Partial<Disposable>)[Symbol.dispose]?.();
          }
        },
        'sts.bundle.fill',
        {
          ...DEFAULT_DO_RETRY_CONFIG,
          maxAttempts: 2,
          scope: { deadlineAt: now + BUNDLE_OBJECT_DEADLINE_MS },
        }
      );
      if (fill === null || fill === 'retry_soon') return this.#readRevision() ?? fill;
      const generation = VersionedWorkloadBundleSchema.shape.generation.parse(fill.generation);
      return (await this.#writeBundle(fill, generation)).revision;
    } catch (error) {
      console.warn('sts: bundle fill failed', { workload, reason: errorName(error) });
      return this.#readRevision();
    }
  }

  /**
   * The current policy and resolver version serve as is. Older copies are projected onto current
   * grants and cannot deliver literal interpolation syntax accepted by an earlier resolver.
   */
  async #serve(
    revision: BundleRevision,
    policy: Policy,
    ifNoneMatch: string | undefined,
    vercelTarget?: string
  ): Promise<ServedBundle | null> {
    const { row } = revision;
    const policyHash = await this.#policies.workloadHash(
      this.#config.environment,
      policy.workload,
      vercelTarget
    );
    if (row.policyHash === policyHash) return { kind: 'stored', etag: row.etag };
    const cached = vercelTarget === undefined ? undefined : this.#targetValidators?.get(policyHash);
    const validator = cached?.sourceEtag === row.etag ? cached : undefined;
    if (validator !== undefined && ifNoneMatch === validator.etag) return validator;
    const stored = await this.#open(revision);
    if (stored === null) return null;
    const secrets: BundleSecrets = {};
    const missing: string[] = [];
    for (const name of policy.secrets) {
      const secret = stored.secrets[name];
      const required = secret?.aliasTarget ?? secret?.sharedTarget;
      const approved = policy.aliases?.[name];
      if (
        secret === undefined ||
        secret.value.includes('${') ||
        (policy.localOnlySecrets?.includes(name) &&
          (secret.source !== 'own' || secret.sharedTarget !== approved)) ||
        (required !== undefined && approved !== required)
      ) {
        missing.push(name);
      } else {
        secrets[name] = secret;
      }
    }
    const etag =
      validator?.etag ??
      (await computeBundleEtag((await this.#bundleKeys()).etagKey, policyHash, secrets, missing));
    if (vercelTarget !== undefined && validator === undefined) {
      this.#targetValidators ??= new Map();
      this.#targetValidators.set(policyHash, { kind: 'not_modified', sourceEtag: row.etag, etag });
    }
    return { kind: 'narrowed', etag, secrets, missing };
  }

  #readBundle(): BundleRow | null {
    return this.#db.select().from(schema.bundle).where(eq(schema.bundle.id, 1)).get() ?? null;
  }

  #readRevision(): BundleRevision | null {
    // Capture the sidecar with the SQL row, before policy hashing or decryption can yield.
    const row = this.#readBundle();
    return row === null ? null : { row, sidecar: this.ctx.storage.kv.get(BUNDLE_PROVENANCE_KEY) };
  }

  async #writeBundle(bundle: WorkloadBundle, generation?: number): Promise<BundleWrite> {
    const keys = await this.#bundleKeys();
    const etag = await computeBundleEtag(
      keys.etagKey,
      bundle.policyHash,
      bundle.secrets,
      bundle.missing
    );
    const beforeSeal = this.#readRevision();
    const fetchedAt = Date.parse(bundle.fetchedAt);
    if (beforeSeal !== null && this.#isSuperseded(beforeSeal.row, fetchedAt, generation)) {
      return { status: 'superseded', revision: beforeSeal };
    }
    const legacy = legacyBundle(bundle);
    const keepSealed = (existing: BundleRevision | null): boolean => {
      if (existing === null || existing.row.etag !== etag) return false;
      if (existing.sidecar === undefined) return legacy.provenance === undefined;
      const sidecar = BundleSidecarSchema.safeParse(existing.sidecar);
      if (!sidecar.success) return false;
      // A same-ETag push must still replace an inline #13371 copy with a rollback-safe one.
      return (sidecar.data.rowIv === existing.row.iv) === (legacy.provenance !== undefined);
    };

    const sealed = keepSealed(beforeSeal)
      ? null
      : await sealJson(keys.sealKey, legacy.bundle.secrets);
    const sidecar =
      sealed === null || legacy.provenance === undefined
        ? undefined
        : {
            rowIv: sealed.iv,
            ...(await sealJson(keys.sealKey, { rowIv: sealed.iv, provenance: legacy.provenance })),
          };

    // Row and sidecar sealing can both yield. Fence the revision and commit all three together.
    return this.ctx.storage.transactionSync(() => {
      const existing = sealed === null ? beforeSeal : this.#readRevision();
      if (existing !== null && this.#isSuperseded(existing.row, fetchedAt, generation)) {
        return { status: 'superseded', revision: existing };
      }
      const kv = this.ctx.storage.kv;
      if (generation !== undefined) {
        kv.put(BUNDLE_GENERATION_KEY, generation);
        if (kv.get<boolean>(BUNDLE_LAST_WRITE_LEGACY_KEY)) kv.delete(BUNDLE_LAST_WRITE_LEGACY_KEY);
      } else if (
        kv.get<number>(BUNDLE_GENERATION_KEY) !== undefined &&
        !kv.get<boolean>(BUNDLE_LAST_WRITE_LEGACY_KEY)
      ) {
        // Remember the row has no generation without reopening the replay window.
        kv.put(BUNDLE_LAST_WRITE_LEGACY_KEY, true);
      }

      if (existing !== null && keepSealed(existing)) {
        this.#db
          .update(schema.bundle)
          .set({ fetchedAt: bundle.fetchedAt, stale: bundle.stale })
          .where(eq(schema.bundle.id, 1))
          .run();
        return {
          status: 'stored',
          revision: {
            row: { ...existing.row, fetchedAt: bundle.fetchedAt, stale: bundle.stale },
            sidecar: existing.sidecar,
          },
          changed: false,
        };
      }

      if (sealed === null) throw new Error('a changed bundle must be sealed');
      const row: BundleRow = {
        id: 1,
        workload: bundle.workload,
        environment: this.#config.environment,
        etag,
        policyHash: bundle.policyHash,
        fetchedAt: bundle.fetchedAt,
        stale: bundle.stale,
        missing: legacy.bundle.missing,
        ...sealed,
      };
      this.#db
        .insert(schema.bundle)
        .values(row)
        .onConflictDoUpdate({ target: schema.bundle.id, set: row })
        .run();
      if (sidecar !== undefined) kv.put(BUNDLE_PROVENANCE_KEY, sidecar);
      else if (existing?.sidecar !== undefined) kv.delete(BUNDLE_PROVENANCE_KEY);
      return {
        status: 'stored',
        revision: { row, sidecar },
        changed: existing?.row.etag !== etag,
      };
    });
  }

  #isSuperseded(existing: BundleRow, fetchedAt: number, generation: number | undefined): boolean {
    if (generation !== undefined) {
      const kv = this.ctx.storage.kv;
      const fence = kv.get<number>(BUNDLE_GENERATION_KEY);
      if (fence !== undefined) {
        if (generation <= fence) return true;
        // Between writes with generations, a folder's freshness can legitimately regress.
        if (!kv.get<boolean>(BUNDLE_LAST_WRITE_LEGACY_KEY)) return false;
      }
    }
    // Writes without a generation have only timestamps. Ties can carry changed secrets or state.
    return fetchedAt < Date.parse(existing.fetchedAt);
  }

  async #open({
    row,
    sidecar: rawSidecar,
  }: BundleRevision): Promise<Pick<WorkloadBundle, 'secrets' | 'missing'> | null> {
    try {
      const { sealKey } = await this.#bundleKeys();
      const secrets = BundleSecretsSchema.parse(await openJson(sealKey, row));
      let missing = row.missing;
      if (rawSidecar !== undefined) {
        const sidecar = BundleSidecarSchema.parse(rawSidecar);
        // A rollback writer can replace the sealed row without touching the sidecar key.
        if (sidecar.rowIv === row.iv) {
          const { rowIv, provenance } = SealedProvenanceSchema.parse(
            await openJson(sealKey, sidecar)
          );
          if (rowIv !== row.iv) throw new Error('bundle provenance revision mismatch');
          missing = restoreBundleProvenance(secrets, missing, provenance);
        }
      }
      return { secrets, missing };
    } catch {
      // Reported below; the cause can carry no secret material.
    }
    console.error('sts: stored bundle could not be opened', { workload: row.workload });
    return null;
  }

  #bundleKeys(): Promise<BundleKeys> {
    if (this.#keys === null) {
      const pending = loadOrCreateKey({
        storage: this.ctx.storage,
        name: BUNDLE_KEYS_NAME,
        schema: BundleKeysSchema,
        create: () => ({ sealKey: createEncryptionKey(), etagKey: createEncryptionKey() }),
      });
      this.#keys = pending;
      pending.catch(() => {
        if (this.#keys === pending) this.#keys = null;
      });
    }
    return this.#keys;
  }

  #stream(workload: string): string {
    return `sts:${this.#config.environment}:bundle:${workload}`;
  }

  async #recordNotModified(): Promise<void> {
    const now = Date.now();
    const result = this.#db
      .insert(schema.deliveryCounter)
      .values({ minute: utcMinute(now), count: 1 })
      .onConflictDoUpdate({
        target: schema.deliveryCounter.minute,
        set: { count: sql`${schema.deliveryCounter.count} + 1` },
      })
      .returning({ count: schema.deliveryCounter.count })
      .get();
    if (result?.count === 1) {
      // A bundle that serves only 304s still needs an alarm to prune its counters.
      try {
        await this.#scheduleAt(Math.max(now + 1_000, this.#audit.nextPruneAt()));
      } catch (error) {
        console.warn('sts: delivery counter prune alarm could not be set', {
          reason: errorName(error),
        });
      }
    }
  }

  async #scheduleRelay(): Promise<void> {
    try {
      await this.#scheduleAt(Date.now() + RELAY_DELAY_MS);
    } catch (error) {
      // The row is committed; the next delivery or alarm relays it.
      console.warn('sts: relay alarm could not be set', { reason: errorName(error) });
    }
  }

  async #scheduleNextAlarm(now: number, relayFailed: boolean): Promise<void> {
    const audit = this.#audit;
    if (audit.hasUnrelayed()) {
      await this.#scheduleAt(now + (relayFailed ? RELAY_RETRY_MS : RELAY_DELAY_MS));
      return;
    }
    const counters =
      this.#db
        .select({ minute: schema.deliveryCounter.minute })
        .from(schema.deliveryCounter)
        .limit(1)
        .get() !== undefined;
    if (audit.hasRows() || counters) {
      await this.#scheduleAt(Math.max(now + 1_000, audit.nextPruneAt()));
    }
  }

  async #scheduleAt(target: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > target) await this.ctx.storage.setAlarm(target);
  }
}
