import {
  INTERNAL_READ_PROXY_AUDIT_STREAMS,
  INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE,
  INTERNAL_READ_PROXY_RATE_LIMIT_PER_MINUTE,
  INTERNAL_READ_PROXY_TOKEN_PREFIX,
  OCSF_API_ACTIVITY,
  OCSF_CLASS,
  type AuditEvent,
  InternalReadProxyKnownServiceSchema,
  InternalReadProxyR2AllowedBucketsSchema,
  type InternalReadProxyKnownService,
  type InternalReadProxyManageResult,
  type InternalReadProxyTokenSummary,
  type InternalReadProxyR2Bucket,
  type InternalReadProxyTtlDays,
} from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { and, desc, eq, gt, isNull, lte } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../drizzle.token-ledger/migrations';
import {
  AUDIT_PRUNE_INTERVAL_MS,
  AUDIT_RELAY_DELAY_MS,
  AUDIT_RELAY_RETRY_MS,
  AuditOutbox,
  scheduleAlarmAt,
} from './audit-outbox';
import { readConfig, type Env, type ProxyConfig } from './env';
import * as schema from './token-ledger/sqlite-schema';

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const TOKEN_RETENTION_MS = 30 * DAY_MS;
const RATE_WINDOW_RETENTION_MS = 2 * MINUTE_MS;
const SERVICE_KEY = 'ledger-service';
// Bound in-flight DB queries/explains per subject (across all tokens) so one principal can never
// saturate the shared 5-connection Hyperdrive origin pool.
// 45s TTL strictly exceeds max DB connect (5s) + statement timeout (30s) + driver teardown (2s) = 37s.
const MAX_IN_FLIGHT_PER_SUBJECT = 2;
const IN_FLIGHT_LEASE_TTL_MS = 45_000;
// Strictly below UTS's 70-minute `revoked_before` feed retention window so any unobserved coverage
// gap fails closed instead of letting an aged-out UTS cutoff resurrect a dormant token.
export const MAX_FEED_COVERAGE_GAP_MS = 60 * 60 * 1000;
function feedVerifiedKey(tokenId: string): string {
  return `feed_verified:${tokenId}`;
}
type LedgerDb = DrizzleSqliteDODatabase<typeof schema>;
type TokenRow = typeof schema.readProxyToken.$inferSelect;
export type MintLedgerInput = {
  subject: string;
  service: InternalReadProxyKnownService;
  name: string;
  ttlDays: InternalReadProxyTtlDays;
  permissionGeneration: number;
  allowedBuckets?: InternalReadProxyR2Bucket[];
  nowMs?: number;
};

export type RevokeSubjectLedgerInput = {
  operationId: string;
  subject: string;
  maxGeneration: number;
  reason: 'admin_demoted' | 'permission_revoked' | 'account_deleted' | 'account_blocked';
  nowMs?: number;
};

export type AuthenticateTokenOutcome =
  | {
      status: 'ok';
      tokenId: string;
      subject: string;
      service: InternalReadProxyKnownService;
      permissionGeneration: number;
      createdAt: number;
      allowedBuckets?: InternalReadProxyR2Bucket[];
    }
  | { status: 'unauthorized' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

/** Atomic pre-execution admission: token revalidation, feed watermark, and lease in one transaction. */
export type AdmitExecutionOutcome =
  | { status: 'acquired'; leaseId: string; expiresAtMs: number }
  | { status: 'unauthorized' }
  | { status: 'revoked_coverage_gap' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

/** Workload (STS JWT) admission on the service ledger: per-workload rate window plus lease. */
export type AdmitWorkloadExecutionOutcome =
  | { status: 'acquired'; leaseId: string; expiresAtMs: number }
  | { status: 'rate_limited'; retryAfterSeconds: number };

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function readAllowedBuckets(row: TokenRow): InternalReadProxyR2Bucket[] | undefined {
  if (row.service !== 'r2' || row.allowedResources === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(row.allowedResources);
    return InternalReadProxyR2AllowedBucketsSchema.safeParse(parsed).data;
  } catch {
    return undefined;
  }
}

/** `null` for a row with an unknown service or invalid bucket binding. */
function toSummary(row: TokenRow): InternalReadProxyTokenSummary | null {
  const service = InternalReadProxyKnownServiceSchema.safeParse(row.service);
  if (!service.success) return null;
  const allowedBuckets = readAllowedBuckets(row);
  if (service.data === 'r2' && allowedBuckets === undefined) return null;
  return {
    tokenId: row.tokenId,
    service: service.data,
    name: row.name,
    lastFour: row.lastFour,
    createdAt: new Date(row.createdAt).toISOString(),
    expiresAt: new Date(row.expiresAt).toISOString(),
    lastUsedAt: row.lastUsedAt === null ? null : new Date(row.lastUsedAt).toISOString(),
    revokedAt: row.revokedAt === null ? null : new Date(row.revokedAt).toISOString(),
    ...(allowedBuckets === undefined ? {} : { allowedBuckets }),
  };
}

export class TokenLedgerDO extends DurableObject<Env> {
  readonly #config: ProxyConfig;
  readonly #db: LedgerDb;
  readonly #outbox: AuditOutbox;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#config = readConfig(env);
    this.#db = drizzle(ctx.storage, { schema });
    this.#outbox = new AuditOutbox(ctx.storage, env.AUDIT_QUEUE);
    void ctx.blockConcurrencyWhile(async () => {
      await migrate(this.#db, migrations);
    });
  }

  async mint(input: MintLedgerInput): Promise<InternalReadProxyManageResult> {
    const binding = InternalReadProxyR2AllowedBucketsSchema.optional().safeParse(
      input.allowedBuckets
    );
    if (!binding.success || (input.service === 'r2') !== (binding.data !== undefined)) {
      return { status: 'invalid_request', message: 'invalid R2 bucket binding' };
    }
    const bucketAttrs: Record<string, string[]> =
      binding.data === undefined ? {} : { allowedBuckets: binding.data };
    const now = input.nowMs ?? Date.now();

    const rawBytes = new Uint8Array(32);
    crypto.getRandomValues(rawBytes);
    const secretPart = toBase64Url(rawBytes);
    const rawToken = `${INTERNAL_READ_PROXY_TOKEN_PREFIX}${input.service}_${secretPart}`;
    const tokenHash = await sha256Hex(rawToken);
    const tokenId = crypto.randomUUID();
    const lastFour = secretPart.slice(-4);
    const expiresAt = now + input.ttlDays * DAY_MS;

    const event = this.#buildEvent(
      'ai.kilo.internal_read_proxy.token.issued',
      OCSF_CLASS.accountChange,
      OCSF_API_ACTIVITY.create,
      'success',
      { kind: 'user', id: input.subject },
      {
        service: input.service,
        tokenId,
        ttlDays: input.ttlDays,
        permissionGeneration: input.permissionGeneration,
        expiresAt: new Date(expiresAt).toISOString(),
        ...bucketAttrs,
      },
      now
    );

    const outcome = this.ctx.storage.transactionSync(
      (): 'minted' | 'limit_reached' | 'stale_permission_generation' => {
        // Check revocation floor AND active count inside the synchronous SQLite transaction
        // so concurrent revocations or double-submits never race past either guard.
        const currentFloor = this.#db
          .select({ minGeneration: schema.subjectRevocationFloor.minGeneration })
          .from(schema.subjectRevocationFloor)
          .where(eq(schema.subjectRevocationFloor.subject, input.subject))
          .get();
        if (currentFloor !== undefined && input.permissionGeneration < currentFloor.minGeneration) {
          this.#appendDeniedMintSync(
            input.subject,
            input.service,
            'stale_permission_generation',
            now
          );
          return 'stale_permission_generation';
        }
        const currentActive = this.#db
          .select({ tokenId: schema.readProxyToken.tokenId })
          .from(schema.readProxyToken)
          .where(
            and(
              eq(schema.readProxyToken.subject, input.subject),
              eq(schema.readProxyToken.service, input.service),
              isNull(schema.readProxyToken.revokedAt),
              gt(schema.readProxyToken.expiresAt, now)
            )
          )
          .all();
        if (currentActive.length >= INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE) {
          return 'limit_reached';
        }
        this.#db
          .insert(schema.readProxyToken)
          .values({
            tokenId,
            tokenHash,
            subject: input.subject,
            service: input.service,
            name: input.name,
            lastFour,
            permissionGeneration: input.permissionGeneration,
            createdAt: now,
            expiresAt,
            lastUsedAt: null,
            revokedAt: null,
            revokedReason: null,
            allowedResources: binding.data === undefined ? null : JSON.stringify(binding.data),
          })
          .run();
        this.#bindStream(input.service);
        this.#outbox.appendSync(event);
        return 'minted';
      }
    );

    if (outcome === 'stale_permission_generation') {
      await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
      return { status: 'forbidden', reason: 'stale_permission_generation' };
    }
    if (outcome === 'limit_reached') {
      return { status: 'limit_reached', maxActive: INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE };
    }

    try {
      await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
    } catch {
      // Token row and outbox audit entry are durably committed; returning the raw token avoids
      // stranding a 2-token slot while the next call or alarm relays the pending audit row.
    }
    return {
      status: 'minted',
      token: rawToken,
      summary: {
        tokenId,
        service: input.service,
        name: input.name,
        lastFour,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        lastUsedAt: null,
        revokedAt: null,
        ...bucketAttrs,
      },
    };
  }

  async list(input: {
    subject: string;
    service?: InternalReadProxyKnownService;
  }): Promise<InternalReadProxyManageResult> {
    const rows =
      input.service === undefined
        ? this.#db
            .select()
            .from(schema.readProxyToken)
            .where(eq(schema.readProxyToken.subject, input.subject))
            .orderBy(desc(schema.readProxyToken.createdAt))
            .all()
        : this.#db
            .select()
            .from(schema.readProxyToken)
            .where(
              and(
                eq(schema.readProxyToken.subject, input.subject),
                eq(schema.readProxyToken.service, input.service)
              )
            )
            .orderBy(desc(schema.readProxyToken.createdAt))
            .all();
    return {
      status: 'listed',
      tokens: rows.flatMap(row => {
        const summary = toSummary(row);
        return summary === null ? [] : [summary];
      }),
    };
  }

  async revoke(input: {
    subject: string;
    tokenId: string;
    service: InternalReadProxyKnownService;
    nowMs?: number;
  }): Promise<InternalReadProxyManageResult> {
    const now = input.nowMs ?? Date.now();
    const outcome = this.ctx.storage.transactionSync(
      (): { kind: 'revoked' } | { kind: 'already' } | { kind: 'not_found' } => {
        // One UPDATE ... RETURNING decides the outcome atomically: a live row is revoked and
        // audited here; a miss falls back to an existence read inside the same transaction.
        const updated = this.#db
          .update(schema.readProxyToken)
          .set({ revokedAt: now, revokedReason: 'caller' })
          .where(
            and(
              eq(schema.readProxyToken.tokenId, input.tokenId),
              eq(schema.readProxyToken.subject, input.subject),
              eq(schema.readProxyToken.service, input.service),
              isNull(schema.readProxyToken.revokedAt),
              gt(schema.readProxyToken.expiresAt, now)
            )
          )
          .returning({ tokenId: schema.readProxyToken.tokenId })
          .get();
        if (updated !== undefined) {
          this.#bindStream(input.service);
          this.ctx.storage.kv.delete(feedVerifiedKey(input.tokenId));
          const event = this.#buildEvent(
            'ai.kilo.internal_read_proxy.token.revoked',
            OCSF_CLASS.accountChange,
            OCSF_API_ACTIVITY.delete,
            'success',
            { kind: 'user', id: input.subject },
            { service: input.service, tokenId: input.tokenId, reason: 'caller' },
            now
          );
          this.#outbox.appendSync(event);
          return { kind: 'revoked' };
        }
        const existing = this.#db
          .select({ tokenId: schema.readProxyToken.tokenId })
          .from(schema.readProxyToken)
          .where(
            and(
              eq(schema.readProxyToken.tokenId, input.tokenId),
              eq(schema.readProxyToken.subject, input.subject),
              eq(schema.readProxyToken.service, input.service)
            )
          )
          .get();
        return existing === undefined ? { kind: 'not_found' } : { kind: 'already' };
      }
    );
    if (outcome.kind === 'not_found') return { status: 'not_found' };
    if (outcome.kind === 'already') return { status: 'revoked', revokedCount: 0 };
    await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
    return { status: 'revoked', revokedCount: 1 };
  }

  async revokeSubject(
    service: InternalReadProxyKnownService,
    input: RevokeSubjectLedgerInput
  ): Promise<InternalReadProxyManageResult> {
    const now = input.nowMs ?? Date.now();

    // Perform idempotency check, binding validation, floor raise, revocation, AND audit insert
    // atomically inside one synchronous SQLite transaction so state and audit never diverge.
    const txOutcome = this.ctx.storage.transactionSync(
      (): { kind: 'replay' } | { kind: 'conflict' } | { kind: 'applied'; revokedCount: number } => {
        this.#bindStream(service);
        const seen = this.#db
          .select({
            operationId: schema.revocationOperation.operationId,
            subject: schema.revocationOperation.subject,
            maxGeneration: schema.revocationOperation.maxGeneration,
          })
          .from(schema.revocationOperation)
          .where(eq(schema.revocationOperation.operationId, input.operationId))
          .get();
        if (seen !== undefined) {
          if (seen.subject !== input.subject || seen.maxGeneration !== input.maxGeneration) {
            return { kind: 'conflict' };
          }
          return { kind: 'replay' };
        }

        const existingFloor = this.#db
          .select({ minGeneration: schema.subjectRevocationFloor.minGeneration })
          .from(schema.subjectRevocationFloor)
          .where(eq(schema.subjectRevocationFloor.subject, input.subject))
          .get();
        const nextFloor = Math.max(existingFloor?.minGeneration ?? 0, input.maxGeneration + 1);
        this.#db
          .insert(schema.subjectRevocationFloor)
          .values({ subject: input.subject, minGeneration: nextFloor, updatedAt: now })
          .onConflictDoUpdate({
            target: schema.subjectRevocationFloor.subject,
            set: { minGeneration: nextFloor, updatedAt: now },
          })
          .run();

        const revokedRows = this.#db
          .update(schema.readProxyToken)
          .set({ revokedAt: now, revokedReason: input.reason })
          .where(
            and(
              eq(schema.readProxyToken.subject, input.subject),
              isNull(schema.readProxyToken.revokedAt),
              gt(schema.readProxyToken.expiresAt, now),
              lte(schema.readProxyToken.permissionGeneration, input.maxGeneration)
            )
          )
          .returning({ tokenId: schema.readProxyToken.tokenId })
          .all();
        for (const revoked of revokedRows) {
          this.ctx.storage.kv.delete(feedVerifiedKey(revoked.tokenId));
        }
        this.#db
          .insert(schema.revocationOperation)
          .values({
            operationId: input.operationId,
            subject: input.subject,
            maxGeneration: input.maxGeneration,
            appliedAt: now,
          })
          .run();

        const event = this.#buildEvent(
          'ai.kilo.internal_read_proxy.subject.revoked',
          OCSF_CLASS.accountChange,
          OCSF_API_ACTIVITY.delete,
          'success',
          { kind: 'service', id: 'web' },
          {
            service,
            subject: input.subject,
            operationId: input.operationId,
            maxGeneration: input.maxGeneration,
            revokedCount: revokedRows.length,
            reason: input.reason,
          },
          now
        );
        this.#outbox.appendSync(event);

        return { kind: 'applied', revokedCount: revokedRows.length };
      }
    );

    if (txOutcome.kind === 'conflict') {
      return { status: 'forbidden', reason: 'operation_id_conflict' };
    }
    if (txOutcome.kind === 'replay') {
      return { status: 'revoked', revokedCount: 0 };
    }

    await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
    return { status: 'revoked', revokedCount: txOutcome.revokedCount };
  }

  /**
   * Durably records a refused mint (`ai.kilo.internal_read_proxy.token.denied`) on this service's
   * ledger audit stream and returns the matching `forbidden` management result.
   */
  async denyMint(input: {
    subject: string;
    service: InternalReadProxyKnownService;
    reason: string;
    nowMs?: number;
  }): Promise<InternalReadProxyManageResult> {
    const now = input.nowMs ?? Date.now();
    this.ctx.storage.transactionSync(() => {
      this.#appendDeniedMintSync(input.subject, input.service, input.reason, now);
    });
    await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
    return { status: 'forbidden', reason: input.reason };
  }

  async listActiveTokensForRevocationSweep(input: { nowMs?: number } = {}): Promise<
    Array<{
      tokenId: string;
      subject: string;
      service: InternalReadProxyKnownService;
      createdAt: number;
    }>
  > {
    const now = input.nowMs ?? Date.now();
    // Recover any pending outbox rows whose initial post-commit alarm scheduling failed (including
    // on otherwise idle ledgers) on the 5-minute cron sweep.
    if (this.#outbox.hasPending()) {
      try {
        await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
      } catch {
        // Best-effort: next 5-minute sweep retries until the alarm is armed.
      }
    }
    const rows = this.#db
      .select({
        tokenId: schema.readProxyToken.tokenId,
        subject: schema.readProxyToken.subject,
        service: schema.readProxyToken.service,
        createdAt: schema.readProxyToken.createdAt,
      })
      .from(schema.readProxyToken)
      .where(and(isNull(schema.readProxyToken.revokedAt), gt(schema.readProxyToken.expiresAt, now)))
      .all();
    // A row naming no known service is skipped, so it cannot fail the sweep of every other token.
    return rows.flatMap(row => {
      const service = InternalReadProxyKnownServiceSchema.safeParse(row.service);
      return service.success
        ? [
            {
              tokenId: row.tokenId,
              subject: row.subject,
              service: service.data,
              createdAt: row.createdAt,
            },
          ]
        : [];
    });
  }

  #revokeTokenFromFeedSync(
    row: { tokenId: string; subject: string; permissionGeneration: number },
    service: InternalReadProxyKnownService,
    reason: 'revoked_session' | 'coverage_gap',
    now: number
  ): void {
    this.#db
      .update(schema.readProxyToken)
      .set({ revokedAt: now, revokedReason: `uts_feed:${reason}` })
      .where(eq(schema.readProxyToken.tokenId, row.tokenId))
      .run();
    this.ctx.storage.kv.delete(feedVerifiedKey(row.tokenId));
    const event = this.#buildEvent(
      'ai.kilo.internal_read_proxy.subject.revoked',
      OCSF_CLASS.accountChange,
      OCSF_API_ACTIVITY.delete,
      'success',
      { kind: 'service', id: 'uts-feed-sweep' },
      {
        service,
        subject: row.subject,
        operationId: row.tokenId,
        maxGeneration: row.permissionGeneration,
        revokedCount: 1,
        reason: 'permission_revoked',
      },
      now
    );
    this.#outbox.appendSync(event);
  }

  async revokeTokenFromFeed(input: {
    tokenId: string;
    service: InternalReadProxyKnownService;
    reason: 'revoked_session';
    nowMs?: number;
  }): Promise<{ revoked: boolean }> {
    const now = input.nowMs ?? Date.now();
    const revoked = this.ctx.storage.transactionSync((): boolean => {
      this.#bindStream(input.service);
      const row = this.#db
        .select({
          tokenId: schema.readProxyToken.tokenId,
          subject: schema.readProxyToken.subject,
          permissionGeneration: schema.readProxyToken.permissionGeneration,
          expiresAt: schema.readProxyToken.expiresAt,
          revokedAt: schema.readProxyToken.revokedAt,
        })
        .from(schema.readProxyToken)
        .where(
          and(
            eq(schema.readProxyToken.tokenId, input.tokenId),
            eq(schema.readProxyToken.service, input.service)
          )
        )
        .get();
      if (!row || row.revokedAt !== null || row.expiresAt <= now) {
        if (row) this.ctx.storage.kv.delete(feedVerifiedKey(row.tokenId));
        return false;
      }
      this.#revokeTokenFromFeedSync(row, input.service, input.reason, now);
      return true;
    });
    if (revoked) {
      await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
    }
    return { revoked };
  }

  async recordTokenFeedCheck(input: {
    tokenId: string;
    service: InternalReadProxyKnownService;
    verifiedAtMs?: number;
    nowMs?: number;
  }): Promise<{ status: 'ok' | 'revoked' | 'revoked_coverage_gap' }> {
    const now = input.nowMs ?? Date.now();
    const verifiedAt = input.verifiedAtMs ?? now;
    const outcome = this.ctx.storage.transactionSync(
      (): 'ok' | 'revoked' | 'revoked_coverage_gap' => {
        this.#bindStream(input.service);
        const row = this.#liveTokenSync(
          { by: 'id', tokenId: input.tokenId, service: input.service },
          {},
          now
        );
        if (row === undefined) return 'revoked';
        if (!this.#advanceFeedWatermarkSync(row, verifiedAt, now)) {
          this.#revokeTokenFromFeedSync(row, input.service, 'coverage_gap', now);
          return 'revoked_coverage_gap';
        }
        return 'ok';
      }
    );
    if (outcome === 'revoked_coverage_gap') {
      await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
    }
    return { status: outcome };
  }

  /**
   * Atomically revalidates the token, records the signed feed watermark, and acquires the
   * per-subject concurrency lease in ONE synchronous transaction. A token revoked (or whose
   * generation/floor/coverage lapsed) between initial auth and this call is denied without
   * ever acquiring a lease slot, closing the TOCTOU window between separate feed-check and
   * lease RPCs.
   */
  async admitExecution(input: {
    tokenId: string;
    subject: string;
    service: InternalReadProxyKnownService;
    verifiedPermissionGeneration: number;
    verifiedAtMs?: number;
    nowMs?: number;
  }): Promise<AdmitExecutionOutcome> {
    const now = input.nowMs ?? Date.now();
    const verifiedAt = input.verifiedAtMs ?? now;
    let revokedForGap = false;
    const outcome = this.ctx.storage.transactionSync((): AdmitExecutionOutcome => {
      this.#bindStream(input.service);
      const row = this.#liveTokenSync(
        { by: 'id', tokenId: input.tokenId, service: input.service },
        { subject: input.subject, permissionGeneration: input.verifiedPermissionGeneration },
        now
      );
      if (row === undefined) return { status: 'unauthorized' };
      if (!this.#advanceFeedWatermarkSync(row, verifiedAt, now)) {
        this.#revokeTokenFromFeedSync(row, input.service, 'coverage_gap', now);
        revokedForGap = true;
        return { status: 'revoked_coverage_gap' };
      }

      const leaseKey = `inflight:${input.subject}`;
      const stored = this.ctx.storage.kv.get<Record<string, number>>(leaseKey) ?? {};
      const active: Record<string, number> = {};
      for (const [leaseId, expiresAt] of Object.entries(stored)) {
        if (expiresAt > now) active[leaseId] = expiresAt;
      }
      if (Object.keys(active).length >= MAX_IN_FLIGHT_PER_SUBJECT) {
        this.ctx.storage.kv.put(leaseKey, active);
        return { status: 'rate_limited', retryAfterSeconds: 2 };
      }
      const leaseId = crypto.randomUUID();
      const expiresAtMs = now + IN_FLIGHT_LEASE_TTL_MS;
      active[leaseId] = expiresAtMs;
      this.ctx.storage.kv.put(leaseKey, active);
      return { status: 'acquired', leaseId, expiresAtMs };
    });
    if (revokedForGap) {
      try {
        await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
      } catch {
        // Revocation is already committed; the sweep cron/alarm will flush the audit outbox.
      }
    }
    return outcome;
  }

  /**
   * Admits an STS workload execution (Sentry only) on this service's ledger: a per-workload
   * rate window keyed `workload:<name>` plus an in-flight lease under `workload-inflight:<name>`,
   * in one transaction. The keys cannot collide with admin UUID token IDs or `inflight:<subject>`
   * leases, and no token row is read or written.
   */
  async admitWorkloadExecution(input: {
    workload: string;
    service: 'sentry';
    nowMs?: number;
  }): Promise<AdmitWorkloadExecutionOutcome> {
    const now = input.nowMs ?? Date.now();
    return this.ctx.storage.transactionSync((): AdmitWorkloadExecutionOutcome => {
      this.#bindStream(input.service);
      const rateKey = `workload:${input.workload}`;
      const rateRow = this.#db
        .select()
        .from(schema.tokenRateWindow)
        .where(eq(schema.tokenRateWindow.tokenId, rateKey))
        .get();
      if (rateRow !== undefined && now - rateRow.windowStartMs < MINUTE_MS) {
        if (rateRow.count >= INTERNAL_READ_PROXY_RATE_LIMIT_PER_MINUTE) {
          return {
            status: 'rate_limited',
            retryAfterSeconds: Math.max(
              1,
              Math.ceil((rateRow.windowStartMs + MINUTE_MS - now) / 1000)
            ),
          };
        }
        this.#db
          .update(schema.tokenRateWindow)
          .set({ count: rateRow.count + 1 })
          .where(eq(schema.tokenRateWindow.tokenId, rateKey))
          .run();
      } else {
        this.#db
          .insert(schema.tokenRateWindow)
          .values({ tokenId: rateKey, windowStartMs: now, count: 1 })
          .onConflictDoUpdate({
            target: schema.tokenRateWindow.tokenId,
            set: { windowStartMs: now, count: 1 },
          })
          .run();
      }
      const leaseKey = `workload-inflight:${input.workload}`;
      const stored = this.ctx.storage.kv.get<Record<string, number>>(leaseKey) ?? {};
      const active: Record<string, number> = {};
      for (const [leaseId, expiresAt] of Object.entries(stored)) {
        if (expiresAt > now) active[leaseId] = expiresAt;
      }
      if (Object.keys(active).length >= MAX_IN_FLIGHT_PER_SUBJECT) {
        this.ctx.storage.kv.put(leaseKey, active);
        return { status: 'rate_limited', retryAfterSeconds: 2 };
      }
      const leaseId = crypto.randomUUID();
      const expiresAtMs = now + IN_FLIGHT_LEASE_TTL_MS;
      active[leaseId] = expiresAtMs;
      this.ctx.storage.kv.put(leaseKey, active);
      return { status: 'acquired', leaseId, expiresAtMs };
    });
  }

  releaseWorkloadLease(input: { workload: string; leaseId: string }): void {
    const kvKey = `workload-inflight:${input.workload}`;
    const stored = this.ctx.storage.kv.get<Record<string, number>>(kvKey);
    if (!stored || !(input.leaseId in stored)) return;
    delete stored[input.leaseId];
    if (Object.keys(stored).length === 0) {
      this.ctx.storage.kv.delete(kvKey);
    } else {
      this.ctx.storage.kv.put(kvKey, stored);
    }
  }

  /**
   * Re-checks token liveness, revocation floor, and active concurrency lease immediately before
   * upstream query execution so a revocation committed while awaiting backend connect or admission
   * audit aborts execution before touching the backend.
   */
  async confirmDispatch(input: {
    tokenId: string;
    subject: string;
    service: InternalReadProxyKnownService;
    leaseId: string;
    permissionGeneration: number;
    nowMs?: number;
    /** Admission audit event committed atomically with a successful confirmation. */
    admittedEvent?: AuditEvent;
  }): Promise<{ status: 'ok'; admittedRecorded?: true } | { status: 'unauthorized' }> {
    const now = input.nowMs ?? Date.now();
    const outcome = this.ctx.storage.transactionSync(
      (): { status: 'ok'; admittedRecorded?: true } | { status: 'unauthorized' } => {
        const row = this.#liveTokenSync(
          { by: 'id', tokenId: input.tokenId, service: input.service },
          { subject: input.subject, permissionGeneration: input.permissionGeneration },
          now
        );
        if (row === undefined) return { status: 'unauthorized' };
        const leaseKey = `inflight:${input.subject}`;
        const stored = this.ctx.storage.kv.get<Record<string, number>>(leaseKey);
        const leaseExpiry = stored?.[input.leaseId];
        if (leaseExpiry === undefined || leaseExpiry <= now) {
          return { status: 'unauthorized' };
        }
        if (input.admittedEvent !== undefined) {
          this.#bindStream(input.service);
          this.#outbox.appendSync(input.admittedEvent);
          return { status: 'ok', admittedRecorded: true };
        }
        return { status: 'ok' };
      }
    );
    if (outcome.status === 'ok' && outcome.admittedRecorded === true) {
      await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
    }
    return outcome;
  }

  async authenticateAndConsumeRate(input: {
    tokenHash: string;
    service: InternalReadProxyKnownService;
    nowMs?: number;
  }): Promise<AuthenticateTokenOutcome> {
    const now = input.nowMs ?? Date.now();
    let revokedForGap = false;
    const outcome = this.ctx.storage.transactionSync((): AuthenticateTokenOutcome => {
      const row = this.#liveTokenSync(
        { by: 'hash', tokenHash: input.tokenHash, service: input.service },
        {},
        now
      );
      if (row === undefined) return { status: 'unauthorized' };
      const allowedBuckets = readAllowedBuckets(row);
      if (row.service === 'r2' && allowedBuckets === undefined) {
        return { status: 'unauthorized' };
      }
      // Bind before this transaction writes anything, so a mismatch commits nothing.
      this.#bindStream(input.service);
      if (!this.#advanceFeedWatermarkSync(row, now, now, false)) {
        this.#revokeTokenFromFeedSync(row, input.service, 'coverage_gap', now);
        revokedForGap = true;
        return { status: 'unauthorized' };
      }

      // Per-subject in-flight concurrency is acquired separately immediately before DB execution.
      const rateRow = this.#db
        .select()
        .from(schema.tokenRateWindow)
        .where(eq(schema.tokenRateWindow.tokenId, row.tokenId))
        .get();

      if (rateRow !== undefined && now - rateRow.windowStartMs < MINUTE_MS) {
        if (rateRow.count >= INTERNAL_READ_PROXY_RATE_LIMIT_PER_MINUTE) {
          const retryAfterSeconds = Math.max(
            1,
            Math.ceil((rateRow.windowStartMs + MINUTE_MS - now) / 1000)
          );
          return { status: 'rate_limited', retryAfterSeconds };
        }
        this.#db
          .update(schema.tokenRateWindow)
          .set({ count: rateRow.count + 1 })
          .where(eq(schema.tokenRateWindow.tokenId, row.tokenId))
          .run();
      } else {
        this.#db
          .insert(schema.tokenRateWindow)
          .values({ tokenId: row.tokenId, windowStartMs: now, count: 1 })
          .onConflictDoUpdate({
            target: schema.tokenRateWindow.tokenId,
            set: { windowStartMs: now, count: 1 },
          })
          .run();
      }

      this.#db
        .update(schema.readProxyToken)
        .set({ lastUsedAt: now })
        .where(eq(schema.readProxyToken.tokenId, row.tokenId))
        .run();
      return {
        status: 'ok',
        tokenId: row.tokenId,
        subject: row.subject,
        service: input.service,
        permissionGeneration: row.permissionGeneration,
        createdAt: row.createdAt,
        ...(allowedBuckets === undefined ? {} : { allowedBuckets }),
      };
    });
    if (revokedForGap) {
      await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
    }
    return outcome;
  }

  releaseConcurrencyLease(input: { subject: string; leaseId: string }): void {
    const kvKey = `inflight:${input.subject}`;
    const stored = this.ctx.storage.kv.get<Record<string, number>>(kvKey);
    if (!stored || !(input.leaseId in stored)) return;
    delete stored[input.leaseId];
    if (Object.keys(stored).length === 0) {
      this.ctx.storage.kv.delete(kvKey);
    } else {
      this.ctx.storage.kv.put(kvKey, stored);
    }
  }
  override async alarm(): Promise<void> {
    const stored = this.ctx.storage.kv.get<string>(SERVICE_KEY);
    // An unbound ledger never appended audit rows, so `db` relays nothing it should not.
    const service = InternalReadProxyKnownServiceSchema.safeParse(stored ?? 'db');
    const stream = service.success
      ? INTERNAL_READ_PROXY_AUDIT_STREAMS.ledger(this.#config.environment, service.data)
      : null;
    let failed = false;
    try {
      // A corrupt binding keeps its rows pending rather than relay them onto a guessed stream.
      if (stream === null) throw new Error('unknown ledger service binding');
      await this.#outbox.relay(stream);
    } catch (error) {
      failed = true;
      console.warn(
        JSON.stringify({
          event: 'internal_read_proxy.ledger_audit_relay_failed',
          stream,
          error: error instanceof Error ? error.name : 'Error',
        })
      );
    }
    const now = Date.now();
    const pruneResult = this.#outbox.pruneIfDue(now);
    // Reuse the outbox's hourly prune gate so frequent 2s audit relay alarms triggered by query
    // traffic do not scan expired tokens and rate windows on every tick.
    if (pruneResult.due && !pruneResult.moreToPruneNow) {
      const pruneBefore = now - TOKEN_RETENTION_MS;
      this.ctx.storage.transactionSync(() => {
        // Periodically clean up coverage watermarks of expired tokens alongside 30-day row
        // retention so watermark keys never outlive their token lifecycle.
        const staleWatermarks = this.#db
          .select({ tokenId: schema.readProxyToken.tokenId })
          .from(schema.readProxyToken)
          .where(lte(schema.readProxyToken.expiresAt, now))
          .all();
        for (const row of staleWatermarks) {
          this.ctx.storage.kv.delete(feedVerifiedKey(row.tokenId));
        }
        this.#db
          .delete(schema.readProxyToken)
          .where(lte(schema.readProxyToken.expiresAt, pruneBefore))
          .run();
        this.#db
          .delete(schema.revocationOperation)
          .where(lte(schema.revocationOperation.appliedAt, pruneBefore))
          .run();
        this.#db
          .delete(schema.tokenRateWindow)
          .where(lte(schema.tokenRateWindow.windowStartMs, now - RATE_WINDOW_RETENTION_MS))
          .run();
      });
    }

    if (failed || this.#outbox.hasPending() || pruneResult.moreToPruneNow) {
      await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_RETRY_MS);
      return;
    }

    const hasRemainingData =
      this.#outbox.hasAnyRows() ||
      this.#db
        .select({ tokenId: schema.readProxyToken.tokenId })
        .from(schema.readProxyToken)
        .limit(1)
        .get() !== undefined ||
      this.#db
        .select({ operationId: schema.revocationOperation.operationId })
        .from(schema.revocationOperation)
        .limit(1)
        .get() !== undefined ||
      this.#db
        .select({ tokenId: schema.tokenRateWindow.tokenId })
        .from(schema.tokenRateWindow)
        .limit(1)
        .get() !== undefined;
    if (hasRemainingData) {
      await scheduleAlarmAt(this.ctx.storage, now + AUDIT_PRUNE_INTERVAL_MS);
    }
  }

  /** Appends a refused-mint audit event; the caller owns the surrounding transaction. */
  #appendDeniedMintSync(
    subject: string,
    service: InternalReadProxyKnownService,
    reason: string,
    now: number
  ): void {
    this.#bindStream(service);
    const deniedEvent = this.#buildEvent(
      'ai.kilo.internal_read_proxy.token.denied',
      OCSF_CLASS.accountChange,
      OCSF_API_ACTIVITY.create,
      'denied',
      { kind: 'user', id: subject },
      { service, reason },
      now
    );
    this.#outbox.appendSync(deniedEvent);
  }

  /**
   * Reads the row named by `lookup` and returns it only when the token is live for this call:
   * service matches, not revoked, not expired, expectation fields match, and not below the
   * subject revocation floor. Read-only; callers bind the stream and write after this passes.
   */
  #liveTokenSync(
    lookup:
      | { by: 'id'; tokenId: string; service: InternalReadProxyKnownService }
      | { by: 'hash'; tokenHash: string; service: InternalReadProxyKnownService },
    expected: { subject?: string; permissionGeneration?: number },
    now: number
  ): TokenRow | undefined {
    const row =
      lookup.by === 'hash'
        ? this.#db
            .select()
            .from(schema.readProxyToken)
            .where(eq(schema.readProxyToken.tokenHash, lookup.tokenHash))
            .get()
        : this.#db
            .select()
            .from(schema.readProxyToken)
            .where(
              and(
                eq(schema.readProxyToken.tokenId, lookup.tokenId),
                eq(schema.readProxyToken.service, lookup.service)
              )
            )
            .get();
    if (
      row === undefined ||
      row.service !== lookup.service ||
      row.revokedAt !== null ||
      row.expiresAt <= now ||
      (expected.subject !== undefined && row.subject !== expected.subject) ||
      (expected.permissionGeneration !== undefined &&
        row.permissionGeneration !== expected.permissionGeneration)
    ) {
      return undefined;
    }
    const floor = this.#db
      .select({ minGeneration: schema.subjectRevocationFloor.minGeneration })
      .from(schema.subjectRevocationFloor)
      .where(eq(schema.subjectRevocationFloor.subject, row.subject))
      .get();
    if (floor !== undefined && row.permissionGeneration < floor.minGeneration) {
      return undefined;
    }
    return row;
  }

  /**
   * Advances the feed coverage watermark for a live token. Returns false when the gap since the
   * last verified check exceeds the coverage bound, leaving revocation to the caller. Callers
   * that run before feed verification pass `write: false` to only test the gap.
   */
  #advanceFeedWatermarkSync(
    row: { tokenId: string; createdAt: number },
    verifiedAt: number,
    now: number,
    write = true
  ): boolean {
    const kvKey = feedVerifiedKey(row.tokenId);
    const lastVerifiedAt = this.ctx.storage.kv.get<number>(kvKey) ?? row.createdAt;
    if (
      verifiedAt - lastVerifiedAt > MAX_FEED_COVERAGE_GAP_MS ||
      now - lastVerifiedAt > MAX_FEED_COVERAGE_GAP_MS
    ) {
      return false;
    }
    if (write) {
      this.ctx.storage.kv.put(kvKey, Math.max(lastVerifiedAt, verifiedAt));
    }
    return true;
  }

  /**
   * Binds this ledger to one service's audit stream on first use. Each service owns its own
   * ledger, so a call naming another service is a routing bug: refuse it rather than relay this
   * ledger's audit rows onto the wrong stream. Synchronous, so the check and the first write never
   * interleave with another request; inside `transactionSync` a refusal also rolls back the call.
   */
  #bindStream(service: InternalReadProxyKnownService): void {
    const stored = this.ctx.storage.kv.get<string>(SERVICE_KEY);
    if (stored === undefined) {
      this.ctx.storage.kv.put(SERVICE_KEY, service);
      return;
    }
    if (stored !== service) {
      throw new Error(`cross-service stream mismatch: ${service} on the ${stored} ledger`);
    }
  }
  #buildEvent(
    type: AuditEvent['type'],
    classUid: number,
    activityId: number,
    outcome: AuditEvent['data']['outcome'],
    actor: AuditEvent['data']['actor'],
    attributes: AuditEvent['data']['attributes'],
    nowMs: number
  ): AuditEvent {
    return {
      specversion: '1.0',
      id: crypto.randomUUID(),
      source: `kilo:internal-read-proxy:${this.#config.environment}`,
      type,
      time: new Date(nowMs).toISOString(),
      datacontenttype: 'application/json',
      data: {
        classUid,
        activityId,
        outcome,
        actor,
        attributes,
      },
    };
  }
}
