import {
  INTERNAL_READ_PROXY_AUDIT_STREAMS,
  INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE,
  INTERNAL_READ_PROXY_MAX_TOKEN_HISTORY,
  INTERNAL_READ_PROXY_RATE_LIMIT_PER_MINUTE,
  INTERNAL_READ_PROXY_TOKEN_PREFIX,
  internalReadProxyAuditSource,
  OCSF_API_ACTIVITY,
  OCSF_CLASS,
  type AuditEvent,
  type InternalReadProxyAuditEventType,
  InternalReadProxyKnownServiceSchema,
  InternalReadProxyR2AllowedBucketsSchema,
  InternalReadProxyR2AllowedGrantsSchema,
  allowedBucketsFromGrants,
  type InternalReadProxyKnownService,
  type InternalReadProxyRevocationReason,
  type InternalReadProxyManageResult,
  type InternalReadProxyTokenSummary,
  type InternalReadProxyR2Bucket,
  type InternalReadProxyR2Grant,
  type InternalReadProxyTtlDays,
} from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../drizzle.token-ledger/migrations';
import {
  AUDIT_PRUNE_INTERVAL_MS,
  AUDIT_RELAY_DELAY_MS,
  AUDIT_RELAY_RETRY_MS,
  AuditOutbox,
} from './audit-outbox';
import { verifyDoRpcAuth, type DoRpcAuthResult } from './do-rpc-auth';
import { readConfig, type Env, type ProxyConfig } from './env';
import { DB_MAX_HARD_BUDGET_MS } from './db/query';
import * as schema from './token-ledger/sqlite-schema';

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const TOKEN_RETENTION_MS = 30 * DAY_MS;
const RATE_WINDOW_RETENTION_MS = 2 * MINUTE_MS;
const SERVICE_KEY = 'ledger-service';
const WATERMARK_PRUNE_CUTOFF_KEY = 'watermark-prune-cutoff';
const WATERMARK_PRUNE_BATCH_SIZE = 500;
export const RETENTION_DELETE_BATCH_SIZE = 500;
// Ordered by `expires_at` so `idx_read_proxy_token_expires_at` drives the bounded range scan
// instead of scanning the table in rowid order or sorting every matching row before LIMIT.
export const RETENTION_TOKEN_DELETE_SQL = `DELETE FROM read_proxy_token
  WHERE rowid IN (
    SELECT rowid FROM read_proxy_token
    WHERE expires_at <= ?
    ORDER BY expires_at
    LIMIT ?
  )
  RETURNING token_id`;
const RETENTION_PRUNE_PENDING_KEY = 'retention-prune-pending';
const HISTORY_SCAN_BATCH_SIZE = 100;
// A ledger full of obsolete null-summary rows must not turn one list() into an unbounded
// history scan: at most this many history rows are scanned per list() call (8 queries).
const MAX_HISTORY_SCAN_ROWS = INTERNAL_READ_PROXY_MAX_TOKEN_HISTORY * 4;
// Bound in-flight DB queries/explains per subject (across all tokens) so one principal can never
// saturate the shared 5-connection Hyperdrive origin pool. Each service runs its own ledger
// (`ledger:<service>`), so a limit set here only ever bounds that service's own executions:
// Axiom queries are one bounded HTTPS fetch each and never touch the pool, so the Axiom ledger
// admits more of them at once without exposing any database connection.
const MAX_IN_FLIGHT_PER_SUBJECT = 2;
const MAX_AXIOM_IN_FLIGHT_PER_SUBJECT = 8;
// The hard transport deadline fires this long before lease expiry so an in-flight query always
// has time to tear down and release its concurrency slot while the lease is still live.
export const LEASE_HARD_DEADLINE_MARGIN_MS = 2_000;
// Headroom above the worst-case DB hard budget + deadline margin so an active max-timeout query
// can never outlive its concurrency lease.
const LEASE_TTL_HEADROOM_MS = 5_000;
// Derived from max DB connect + statement timeout + driver teardown + deadline margin + headroom
// (45s under current contract defaults).
export const IN_FLIGHT_LEASE_TTL_MS =
  DB_MAX_HARD_BUDGET_MS + LEASE_HARD_DEADLINE_MARGIN_MS + LEASE_TTL_HEADROOM_MS;
// Strictly below UTS's 70-minute `revoked_before` feed retention window so any unobserved coverage
// gap fails closed instead of letting an aged-out UTS cutoff resurrect a dormant token.
export const MAX_FEED_COVERAGE_GAP_MS = 60 * 60 * 1000;
// Bound how often hot-path admission writes informational `last_used_at` and KV feed watermarks.
// Both coalescing intervals sit well inside MAX_FEED_COVERAGE_GAP_MS so fail-closed gap checks
// and watermark cleanup keep their full coverage guarantee.
const LAST_USED_AT_UPDATE_INTERVAL_MS = MINUTE_MS;
const FEED_WATERMARK_WRITE_INTERVAL_MS = MINUTE_MS;
const ENCODER = new TextEncoder();
const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0')
);
function feedVerifiedKey(tokenId: string): string {
  return `feed_verified:${tokenId}`;
}
type LedgerDb = DrizzleSqliteDODatabase<typeof schema>;
type TokenRow = typeof schema.readProxyToken.$inferSelect;

/**
 * Builds the exact keyset-paged history batch query used by `TokenLedgerDO.list`.
 * Exported so the query-plan regression test can `EXPLAIN QUERY PLAN` the production Drizzle query.
 */
export function buildTokenHistoryBatchQuery(
  db: LedgerDb,
  input: {
    subject: string;
    service?: InternalReadProxyKnownService;
    now: number;
    cursor: { createdAt: number; tokenId: string } | null;
    batchSize: number;
  }
) {
  const t = schema.readProxyToken;
  const scoped =
    input.service === undefined
      ? eq(t.subject, input.subject)
      : and(eq(t.subject, input.subject), eq(t.service, input.service));
  return db
    .select()
    .from(t)
    .where(
      and(
        scoped,
        or(isNotNull(t.revokedAt), lte(t.expiresAt, input.now)),
        input.cursor === null
          ? undefined
          : sql`(${t.createdAt}, ${t.tokenId}) < (${input.cursor.createdAt}, ${input.cursor.tokenId})`
      )
    )
    .orderBy(desc(t.createdAt), desc(t.tokenId))
    .limit(input.batchSize);
}
/**
 * Builds the exact active-token sweep query used by
 * `TokenLedgerDO.listActiveTokensForRevocationSweep`.
 * Exported so the query-plan regression test can `EXPLAIN QUERY PLAN` the production Drizzle query.
 */
export function buildActiveTokensForRevocationSweepQuery(db: LedgerDb, now: number) {
  // Pin the partial active-token index: SQLite otherwise prefers the wider
  // non-partial (revoked_at, expires_at) index because it constrains two columns,
  // even though that index also retains all revoked history.
  return db
    .select({
      tokenId: sql<string>`"read_proxy_token"."token_id"`.as('token_id'),
      subject: sql<string>`"read_proxy_token"."subject"`.as('subject'),
      service: sql<string>`"read_proxy_token"."service"`.as('service'),
      createdAt: sql<number>`"read_proxy_token"."created_at"`.as('created_at'),
    })
    .from(sql`"read_proxy_token" INDEXED BY idx_read_proxy_token_active_expires_at`)
    .where(
      sql`"read_proxy_token"."revoked_at" IS NULL AND "read_proxy_token"."expires_at" > ${now}`
    );
}
const sweepTokenColumns = {
  tokenId: schema.readProxyToken.tokenId,
  subject: schema.readProxyToken.subject,
  permissionGeneration: schema.readProxyToken.permissionGeneration,
  createdAt: schema.readProxyToken.createdAt,
  expiresAt: schema.readProxyToken.expiresAt,
  revokedAt: schema.readProxyToken.revokedAt,
};
type SweepTokenRow = Pick<TokenRow, keyof typeof sweepTokenColumns>;

export type MintLedgerInput = {
  subject: string;
  service: InternalReadProxyKnownService;
  name: string;
  ttlDays: InternalReadProxyTtlDays;
  permissionGeneration: number;
  allowedBuckets?: InternalReadProxyR2Bucket[];
  allowedGrants?: InternalReadProxyR2Grant[];
  nowMs?: number;
};

export type RevokeSubjectLedgerInput = {
  operationId: string;
  subject: string;
  maxGeneration: number;
  reason: InternalReadProxyRevocationReason;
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
      expiresAt: number;
      allowedBuckets?: InternalReadProxyR2Bucket[];
      allowedGrants?: InternalReadProxyR2Grant[];
    }
  | { status: 'unauthorized' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

/** Atomic pre-execution admission: token revalidation, feed watermark, lease, and optional audit in one transaction. */
export type AdmitExecutionOutcome =
  | { status: 'acquired'; leaseId: string; expiresAtMs: number; admittedRecorded?: true }
  | { status: 'unauthorized' }
  | { status: 'revoked_coverage_gap' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

/** Workload (STS JWT) admission on the service ledger: expiry check, per-workload rate window, lease, and optional audit. */
export type AdmitWorkloadExecutionOutcome =
  | { status: 'acquired'; leaseId: string; expiresAtMs: number; admittedRecorded?: true }
  | { status: 'expired' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

/** Combined warm-path auth + rate consume + watermark advance + lease + admitted audit in one transaction. */
export type AuthenticateAdmitOutcome =
  | {
      status: 'acquired';
      leaseId: string;
      expiresAtMs: number;
      admittedRecorded?: true;
      token: Extract<AuthenticateTokenOutcome, { status: 'ok' }>;
    }
  | { status: 'unauthorized' }
  | { status: 'revoked_coverage_gap' }
  | { status: 'rate_limited'; retryAfterSeconds: number; windowResetAtMs?: number };

/** Batched feed-sweep update for one service ledger. */
export type FeedSweepCheckItem =
  | { tokenId: string; kind: 'ok'; verifiedAtMs?: number }
  | { tokenId: string; kind: 'revoked_session' };

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', ENCODER.encode(value));
  const bytes = new Uint8Array(digest);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += HEX_TABLE[bytes[i]];
  }
  return out;
}

const R2AllowedGrantsEnvelopeSchema = z.strictObject({
  v: z.literal(2),
  grants: InternalReadProxyR2AllowedGrantsSchema,
});

type StoredR2Binding =
  | { version: 1; grants: InternalReadProxyR2Grant[] }
  | { version: 2; grants: InternalReadProxyR2Grant[] };

/**
 * Boundary parser for the `allowed_resources` TEXT column: v1 rows hold a bare JSON array of
 * bucket names (whole-bucket grants); v2 rows hold `{ v: 2, grants }`. Anything else — corrupt
 * JSON, unknown versions, restricted or duplicate buckets, invalid prefixes — fails closed with
 * `undefined` so callers refuse the token instead of widening its scope.
 */
function parseStoredR2Binding(raw: string | null): StoredR2Binding | undefined {
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (Array.isArray(parsed)) {
    const buckets = InternalReadProxyR2AllowedBucketsSchema.safeParse(parsed);
    if (!buckets.success) return undefined;
    return {
      version: 1,
      grants: buckets.data.map(bucket => ({ bucket, prefixes: [''] })),
    };
  }
  const envelope = R2AllowedGrantsEnvelopeSchema.safeParse(parsed);
  if (!envelope.success) return undefined;
  return { version: 2, grants: envelope.data.grants };
}

export function readAllowedGrants(raw: string | null): InternalReadProxyR2Grant[] | undefined {
  return parseStoredR2Binding(raw)?.grants;
}

function readStoredR2Binding(row: TokenRow): StoredR2Binding | undefined {
  if (row.service !== 'r2') return undefined;
  return parseStoredR2Binding(row.allowedResources);
}

function readAllowedBuckets(row: TokenRow): InternalReadProxyR2Bucket[] | undefined {
  const binding = readStoredR2Binding(row);
  return binding === undefined ? undefined : allowedBucketsFromGrants(binding.grants);
}

/**
 * Returns `null` for rows with an unknown service or a legacy R2 binding whose buckets are no
 * longer allowed (matching `auth`'s all-or-nothing binding check and keeping every
 * emitted summary strictly valid under `InternalReadProxyTokenSummarySchema`).
 */
function toSummary(row: TokenRow): InternalReadProxyTokenSummary | null {
  const service = InternalReadProxyKnownServiceSchema.safeParse(row.service);
  if (!service.success) return null;
  const binding = readStoredR2Binding(row);
  if (service.data === 'r2' && binding === undefined) return null;
  const allowedBuckets =
    binding === undefined ? undefined : allowedBucketsFromGrants(binding.grants);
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
    ...(binding !== undefined && binding.version === 2 ? { allowedGrants: binding.grants } : {}),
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

  async #authorizeRpc(method: string, auth?: string): Promise<DoRpcAuthResult> {
    return await verifyDoRpcAuth(this.env, {
      className: 'TokenLedgerDO',
      method,
      objectIdentity: this.ctx.id.toString(),
      ...(auth === undefined ? {} : { auth }),
    });
  }

  #transactionSync<T>(write: () => T): T {
    try {
      return this.ctx.storage.transactionSync(write);
    } catch (error) {
      this.#outbox.invalidateCaches();
      throw error;
    }
  }

  #scheduleRelay(now: number): void {
    // All callers have already committed the audit rows. The 5-minute sweep re-arms on failure.
    this.ctx.waitUntil(
      this.#outbox.scheduleAlarm(now + AUDIT_RELAY_DELAY_MS, now).catch(() => undefined)
    );
  }

  async mint(input: MintLedgerInput, auth?: string): Promise<InternalReadProxyManageResult> {
    const authz = await this.#authorizeRpc('mint', auth);
    if (authz.mode === 'refused') return { status: 'forbidden', reason: 'do_rpc_auth_refused' };
    if (authz.mode === 'unavailable') return { status: 'unavailable', retryAfterSeconds: 10 };
    const bucketsBinding = InternalReadProxyR2AllowedBucketsSchema.optional().safeParse(
      input.allowedBuckets
    );
    const grantsBinding = InternalReadProxyR2AllowedGrantsSchema.optional().safeParse(
      input.allowedGrants
    );
    const hasBinding =
      (bucketsBinding.success && bucketsBinding.data !== undefined) ||
      (grantsBinding.success && grantsBinding.data !== undefined);
    if (
      !bucketsBinding.success ||
      !grantsBinding.success ||
      (bucketsBinding.data !== undefined && grantsBinding.data !== undefined) ||
      (input.service === 'r2') !== hasBinding
    ) {
      return { status: 'invalid_request', message: 'invalid R2 bucket binding' };
    }
    const grants: InternalReadProxyR2Grant[] | undefined =
      grantsBinding.data ??
      (bucketsBinding.data === undefined
        ? undefined
        : bucketsBinding.data.map(bucket => ({ bucket, prefixes: [''] })));
    const bucketAttrs: {
      allowedBuckets?: InternalReadProxyR2Bucket[];
      allowedGrantSpecs?: string[];
    } =
      grants === undefined
        ? {}
        : {
            allowedBuckets: allowedBucketsFromGrants(grants),
            ...(grantsBinding.data === undefined
              ? {}
              : {
                  allowedGrantSpecs: grants.flatMap(g =>
                    g.prefixes.map(prefix => `${g.bucket}:${prefix}`)
                  ),
                }),
          };
    const storedAllowedResources =
      grantsBinding.data !== undefined
        ? JSON.stringify({ v: 2, grants })
        : bucketsBinding.data === undefined
          ? null
          : JSON.stringify(bucketsBinding.data);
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

    const outcome = this.#transactionSync(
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
          .select()
          .from(schema.readProxyToken)
          .where(
            and(
              eq(schema.readProxyToken.subject, input.subject),
              eq(schema.readProxyToken.service, input.service),
              isNull(schema.readProxyToken.revokedAt),
              gt(schema.readProxyToken.expiresAt, now)
            )
          )
          .all()
          .filter(row => row.service !== 'r2' || readAllowedBuckets(row) !== undefined);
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
            allowedResources: storedAllowedResources,
          })
          .run();
        this.#bindStream(input.service);
        this.#outbox.appendSync(event);
        return 'minted';
      }
    );

    if (outcome === 'stale_permission_generation') {
      this.#scheduleRelay(now);
      return { status: 'forbidden', reason: 'stale_permission_generation' };
    }
    if (outcome === 'limit_reached') {
      return { status: 'limit_reached', maxActive: INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE };
    }

    this.#scheduleRelay(now);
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
        ...(bucketAttrs.allowedBuckets === undefined
          ? {}
          : { allowedBuckets: bucketAttrs.allowedBuckets }),
        ...(grantsBinding.data === undefined ? {} : { allowedGrants: grants }),
      },
    };
  }

  async list(
    input: {
      subject: string;
      service?: InternalReadProxyKnownService;
      limit?: number;
    },
    auth?: string
  ): Promise<InternalReadProxyManageResult> {
    const authz = await this.#authorizeRpc('list', auth);
    if (authz.mode === 'refused') return { status: 'forbidden', reason: 'do_rpc_auth_refused' };
    if (authz.mode === 'unavailable') return { status: 'unavailable', retryAfterSeconds: 10 };
    const limit = Math.min(
      Math.max(1, Math.floor(input.limit ?? INTERNAL_READ_PROXY_MAX_TOKEN_HISTORY)),
      INTERNAL_READ_PROXY_MAX_TOKEN_HISTORY
    );
    const now = Date.now();
    const t = schema.readProxyToken;
    const scoped =
      input.service === undefined
        ? eq(t.subject, input.subject)
        : and(eq(t.subject, input.subject), eq(t.service, input.service));
    // Active tokens first, always: a page capped at the newest rows would hide an older
    // active token behind more than `limit` revoked/expired history rows, stranding it
    // unrevocable in the UI while it occupies an active slot. History fills only the budget
    // the active rows leave. Rows whose summary is null (unknown service) never displace an
    // active row either, so the page is topped up from further history when one is dropped.
    const activeRows = this.#db
      .select()
      .from(t)
      .where(and(scoped, isNull(t.revokedAt), gt(t.expiresAt, now)))
      .orderBy(desc(t.createdAt))
      .all();
    const activeSummaries = activeRows.flatMap(row => {
      const summary = toSummary(row);
      return summary === null ? [] : [summary];
    });
    const tokens = activeSummaries.slice(0, limit);
    // Page through history by keyset cursor in fixed-size batches until the page fills, a
    // batch comes back short, or the total scan budget runs out: a single newest-first
    // batch would let null-summary rows (unknown service, legacy restricted R2) crowd
    // valid older history out of the page, while OFFSET paging with a caller-sized limit
    // re-sorts the whole history on every iteration. The cursor orders by
    // (createdAt, tokenId) descending, so tied timestamps paginate deterministically.
    // The row-value comparison seeks the composite (subject, [service,] createdAt,
    // tokenId) indexes directly; the equivalent OR form scans in index order from the
    // newest row and filters, re-reading already-passed history on every batch.
    let scanned = 0;
    let cursor: { createdAt: number; tokenId: string } | null = null;
    while (tokens.length < limit && scanned < MAX_HISTORY_SCAN_ROWS) {
      const batchSize = Math.min(HISTORY_SCAN_BATCH_SIZE, MAX_HISTORY_SCAN_ROWS - scanned);
      const historyRows: TokenRow[] = buildTokenHistoryBatchQuery(this.#db, {
        subject: input.subject,
        service: input.service,
        now,
        cursor,
        batchSize,
      }).all();
      if (historyRows.length === 0) break;
      scanned += historyRows.length;
      for (const row of historyRows) {
        if (tokens.length >= limit) break;
        const summary = toSummary(row);
        if (summary !== null) tokens.push(summary);
      }
      const last = historyRows[historyRows.length - 1];
      cursor = { createdAt: last.createdAt, tokenId: last.tokenId };
      if (historyRows.length < batchSize) break;
    }
    return { status: 'listed', tokens };
  }

  async revoke(
    input: {
      subject: string;
      tokenId: string;
      service: InternalReadProxyKnownService;
      nowMs?: number;
    },
    auth?: string
  ): Promise<InternalReadProxyManageResult> {
    const authz = await this.#authorizeRpc('revoke', auth);
    if (authz.mode === 'refused') return { status: 'forbidden', reason: 'do_rpc_auth_refused' };
    if (authz.mode === 'unavailable') return { status: 'unavailable', retryAfterSeconds: 10 };
    const now = input.nowMs ?? Date.now();
    const outcome = this.#transactionSync(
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
    this.#scheduleRelay(now);
    return { status: 'revoked', revokedCount: 1 };
  }

  async revokeSubject(
    service: InternalReadProxyKnownService,
    input: RevokeSubjectLedgerInput,
    auth?: string
  ): Promise<InternalReadProxyManageResult> {
    const authz = await this.#authorizeRpc('revokeSubject', auth);
    if (authz.mode === 'refused') return { status: 'forbidden', reason: 'do_rpc_auth_refused' };
    if (authz.mode === 'unavailable') return { status: 'unavailable', retryAfterSeconds: 10 };
    const now = input.nowMs ?? Date.now();

    // Perform idempotency check, binding validation, floor raise, revocation, AND audit insert
    // atomically inside one synchronous SQLite transaction so state and audit never diverge.
    const txOutcome = this.#transactionSync(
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

    this.#scheduleRelay(now);
    return { status: 'revoked', revokedCount: txOutcome.revokedCount };
  }

  /**
   * Durably records a refused mint (`ai.kilo.internal_read_proxy.token.denied`) on this service's
   * ledger audit stream and returns the matching `forbidden` management result.
   */
  async denyMint(
    input: {
      subject: string;
      service: InternalReadProxyKnownService;
      reason: string;
      nowMs?: number;
    },
    auth?: string
  ): Promise<InternalReadProxyManageResult> {
    const authz = await this.#authorizeRpc('denyMint', auth);
    if (authz.mode === 'refused') return { status: 'forbidden', reason: 'do_rpc_auth_refused' };
    if (authz.mode === 'unavailable') return { status: 'unavailable', retryAfterSeconds: 10 };
    const now = input.nowMs ?? Date.now();
    this.#transactionSync(() => {
      this.#appendDeniedMintSync(input.subject, input.service, input.reason, now);
    });
    this.#scheduleRelay(now);
    return { status: 'forbidden', reason: input.reason };
  }

  async listActiveTokensForRevocationSweep(
    input: { nowMs?: number } = {},
    auth?: string
  ): Promise<
    Array<{
      tokenId: string;
      subject: string;
      service: InternalReadProxyKnownService;
      createdAt: number;
    }>
  > {
    const authz = await this.#authorizeRpc('listActiveTokensForRevocationSweep', auth);
    if (authz.mode === 'refused') throw new Error('do_rpc_auth_refused');
    if (authz.mode === 'unavailable') throw new Error('do_rpc_auth_unavailable');
    const now = input.nowMs ?? Date.now();
    // Recover any pending outbox rows whose initial post-commit alarm scheduling failed (including
    // on otherwise idle ledgers) on the 5-minute cron sweep.
    if (this.#outbox.hasPending()) this.#scheduleRelay(now);
    const rows = buildActiveTokensForRevocationSweepQuery(this.#db, now).all();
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

  async revokeTokenFromFeed(
    input: {
      tokenId: string;
      service: InternalReadProxyKnownService;
      reason: 'revoked_session';
      nowMs?: number;
      deniedEvent?: AuditEvent;
    },
    auth?: string
  ): Promise<{
    revoked: boolean;
    deniedRecorded?: true;
    authFailure?: 'refused' | 'unavailable';
  }> {
    const authz = await this.#authorizeRpc('revokeTokenFromFeed', auth);
    if (authz.mode === 'refused' || authz.mode === 'unavailable') {
      // Distinct from the legitimate missing/already-revoked no-op: the caller must log this
      // and must not present it as a completed revocation; the next authority check retries.
      return { revoked: false, authFailure: authz.mode };
    }
    const now = input.nowMs ?? Date.now();
    let deniedRecorded = false;
    const revoked = this.#transactionSync((): boolean => {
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
      let didRevoke = false;
      if (!row || row.revokedAt !== null || row.expiresAt <= now) {
        if (row) this.ctx.storage.kv.delete(feedVerifiedKey(row.tokenId));
      } else {
        this.#revokeTokenFromFeedSync(row, input.service, input.reason, now);
        didRevoke = true;
      }
      if (input.deniedEvent !== undefined) {
        this.#outbox.appendSync(input.deniedEvent);
        deniedRecorded = true;
      }
      return didRevoke;
    });
    if (revoked || deniedRecorded) this.#scheduleRelay(now);
    return deniedRecorded ? { revoked, deniedRecorded: true } : { revoked };
  }

  /** Applies a service's feed checks together; isolates individual records only on rollback. */
  async applyFeedSweepBatch(
    input: {
      service: InternalReadProxyKnownService;
      checks: readonly FeedSweepCheckItem[];
      nowMs?: number;
    },
    auth?: string
  ): Promise<{ revoked: number; authFailure?: 'refused' | 'unavailable' }> {
    const authz = await this.#authorizeRpc('applyFeedSweepBatch', auth);
    if (authz.mode === 'refused' || authz.mode === 'unavailable') {
      // Distinct from a legitimate empty sweep: the caller logs it and retries next sweep.
      return { revoked: 0, authFailure: authz.mode };
    }
    if (input.checks.length === 0) return { revoked: 0 };
    const { service, checks } = input;
    const now = input.nowMs ?? Date.now();
    this.#bindStream(service);
    let revoked = 0;
    try {
      revoked = this.#transactionSync(() => {
        const rows = this.#db
          .select(sweepTokenColumns)
          .from(schema.readProxyToken)
          .where(
            and(
              eq(schema.readProxyToken.service, service),
              inArray(
                schema.readProxyToken.tokenId,
                checks.map(item => item.tokenId)
              )
            )
          )
          .all();
        const tokens = new Map(rows.map(row => [row.tokenId, row]));
        const floors = new Map<string, number>();
        if (rows.length > 0) {
          const subjects = [...new Set(rows.map(row => row.subject))];
          const floorRows = this.#db
            .select({
              subject: schema.subjectRevocationFloor.subject,
              minGeneration: schema.subjectRevocationFloor.minGeneration,
            })
            .from(schema.subjectRevocationFloor)
            .where(inArray(schema.subjectRevocationFloor.subject, subjects))
            .all();
          for (const floor of floorRows) floors.set(floor.subject, floor.minGeneration);
        }
        let count = 0;
        for (const item of checks) {
          const row = tokens.get(item.tokenId);
          if (
            row !== undefined &&
            this.#applyFeedSweepCheckSync(item, row, floors.get(row.subject), service, now)
          ) {
            count += 1;
          }
        }
        return count;
      });
    } catch {
      // The batch rolled back, including watermarks and audit rows. Replay in the same order so
      // an exceptional item cannot block updates for the rest of the ledger.
      for (const item of checks) {
        try {
          const didRevoke = this.#transactionSync(() => {
            const row = this.#db
              .select(sweepTokenColumns)
              .from(schema.readProxyToken)
              .where(
                and(
                  eq(schema.readProxyToken.tokenId, item.tokenId),
                  eq(schema.readProxyToken.service, service)
                )
              )
              .get();
            if (row === undefined) return false;
            const floor =
              item.kind === 'ok'
                ? this.#db
                    .select({ minGeneration: schema.subjectRevocationFloor.minGeneration })
                    .from(schema.subjectRevocationFloor)
                    .where(eq(schema.subjectRevocationFloor.subject, row.subject))
                    .get()
                : undefined;
            return this.#applyFeedSweepCheckSync(item, row, floor?.minGeneration, service, now);
          });
          if (didRevoke) revoked += 1;
        } catch (error) {
          console.warn(
            JSON.stringify({
              event: 'internal_read_proxy.revocation_sweep_token_failed',
              service,
              error: error instanceof Error ? error.name : 'Error',
            })
          );
        }
      }
    }
    if (revoked > 0) this.#scheduleRelay(now);
    return { revoked };
  }

  #applyFeedSweepCheckSync(
    item: FeedSweepCheckItem,
    row: SweepTokenRow,
    minGeneration: number | undefined,
    service: InternalReadProxyKnownService,
    now: number
  ): boolean {
    if (row.revokedAt !== null || row.expiresAt <= now) {
      if (item.kind === 'revoked_session') this.ctx.storage.kv.delete(feedVerifiedKey(row.tokenId));
      return false;
    }
    if (item.kind === 'ok') {
      if (minGeneration !== undefined && row.permissionGeneration < minGeneration) return false;
      if (this.#advanceFeedWatermarkSync(row, item.verifiedAtMs ?? now, now)) return false;
    }
    this.#revokeTokenFromFeedSync(
      row,
      service,
      item.kind === 'ok' ? 'coverage_gap' : 'revoked_session',
      now
    );
    row.revokedAt = now;
    return true;
  }

  /**
   * Atomically revalidates the token, records the signed feed watermark, acquires the per-subject
   * concurrency lease, and (when supplied) appends the `query.admitted` audit event in ONE
   * synchronous transaction.
   */
  async admitExecution(
    input: {
      tokenId: string;
      subject: string;
      service: InternalReadProxyKnownService;
      verifiedPermissionGeneration: number;
      verifiedAtMs?: number;
      nowMs?: number;
      admittedEvent?: AuditEvent;
    },
    auth?: string
  ): Promise<AdmitExecutionOutcome> {
    const authz = await this.#authorizeRpc('admitExecution', auth);
    if (authz.mode === 'refused') return { status: 'unauthorized' };
    if (authz.mode === 'unavailable') throw new Error('do_rpc_auth_unavailable');
    const now = input.nowMs ?? Date.now();
    const verifiedAt = input.verifiedAtMs ?? now;
    let needsAlarm = false;
    const outcome = this.#transactionSync((): AdmitExecutionOutcome => {
      this.#bindStream(input.service);
      const row = this.#liveTokenSync(
        { by: 'id', tokenId: input.tokenId, service: input.service },
        { subject: input.subject, permissionGeneration: input.verifiedPermissionGeneration },
        now
      );
      if (row === undefined) return { status: 'unauthorized' };
      if (!this.#advanceFeedWatermarkSync(row, verifiedAt, now)) {
        this.#revokeTokenFromFeedSync(row, input.service, 'coverage_gap', now);
        needsAlarm = true;
        return { status: 'revoked_coverage_gap' };
      }
      const lease = this.#acquireLeaseSync(
        `inflight:${input.subject}`,
        now,
        input.service === 'axiom' ? MAX_AXIOM_IN_FLIGHT_PER_SUBJECT : MAX_IN_FLIGHT_PER_SUBJECT
      );
      if (lease === null) return { status: 'rate_limited', retryAfterSeconds: 2 };
      if (input.admittedEvent !== undefined) {
        this.#outbox.appendSync(input.admittedEvent);
        needsAlarm = true;
        return { status: 'acquired', ...lease, admittedRecorded: true };
      }
      return { status: 'acquired', ...lease };
    });
    if (needsAlarm) this.#scheduleRelay(now);
    return outcome;
  }

  /**
   * Warm-path atomic pre-dispatch RPC: validates the live token by hash against the immutable
   * isolate metadata hint, enforces revocation floor/coverage gap/rate limit, advances the signed
   * feed watermark, acquires the per-subject concurrency lease, and commits `admittedEvent` in
   * ONE synchronous transaction (collapsing 3 serial DO RPCs into 1).
   */
  async authenticateAdmitAndConfirm(
    input: {
      tokenHash: string;
      service: InternalReadProxyKnownService;
      expectedTokenId: string;
      expectedSubject: string;
      expectedPermissionGeneration: number;
      verifiedPermissionGeneration: number;
      verifiedAtMs?: number;
      nowMs?: number;
      admittedEvent?: AuditEvent;
    },
    auth?: string
  ): Promise<AuthenticateAdmitOutcome> {
    const authz = await this.#authorizeRpc('authenticateAdmitAndConfirm', auth);
    if (authz.mode === 'refused') return { status: 'unauthorized' };
    if (authz.mode === 'unavailable') throw new Error('do_rpc_auth_unavailable');
    const now = input.nowMs ?? Date.now();
    const verifiedAt = input.verifiedAtMs ?? now;
    let needsAlarm = false;
    const outcome = this.#transactionSync((): AuthenticateAdmitOutcome => {
      const row = this.#liveTokenSync(
        { by: 'hash', tokenHash: input.tokenHash, service: input.service },
        {
          subject: input.expectedSubject,
          permissionGeneration: input.expectedPermissionGeneration,
        },
        now
      );
      if (
        row === undefined ||
        row.tokenId !== input.expectedTokenId ||
        row.permissionGeneration !== input.verifiedPermissionGeneration
      ) {
        return { status: 'unauthorized' };
      }
      const checked = this.#authorizeLiveRowSync(row, input.service, verifiedAt, now, true);
      if (checked.status === 'revoked_coverage_gap') needsAlarm = true;
      if (checked.status !== 'ok') return checked;

      const lease = this.#acquireLeaseSync(
        `inflight:${row.subject}`,
        now,
        input.service === 'axiom' ? MAX_AXIOM_IN_FLIGHT_PER_SUBJECT : MAX_IN_FLIGHT_PER_SUBJECT
      );
      if (lease === null) return { status: 'rate_limited', retryAfterSeconds: 2 };

      this.#touchLastUsedAtSync(row, now);
      const token = this.#tokenOutcome(row, input.service, checked.storedBinding);
      if (input.admittedEvent !== undefined) {
        this.#outbox.appendSync(input.admittedEvent);
        needsAlarm = true;
        return { status: 'acquired', ...lease, admittedRecorded: true, token };
      }
      return { status: 'acquired', ...lease, token };
    });
    if (needsAlarm) this.#scheduleRelay(now);
    return outcome;
  }

  async authenticateAndConsumeRate(
    input: {
      tokenHash: string;
      service: InternalReadProxyKnownService;
      nowMs?: number;
    },
    auth?: string
  ): Promise<AuthenticateTokenOutcome> {
    const authz = await this.#authorizeRpc('authenticateAndConsumeRate', auth);
    if (authz.mode === 'refused') return { status: 'unauthorized' };
    if (authz.mode === 'unavailable') throw new Error('do_rpc_auth_unavailable');
    const now = input.nowMs ?? Date.now();
    let revokedForGap = false;
    const outcome = this.#transactionSync((): AuthenticateTokenOutcome => {
      const row = this.#liveTokenSync(
        { by: 'hash', tokenHash: input.tokenHash, service: input.service },
        {},
        now
      );
      if (row === undefined) return { status: 'unauthorized' };
      const checked = this.#authorizeLiveRowSync(row, input.service, now, now, false);
      if (checked.status === 'revoked_coverage_gap') revokedForGap = true;
      if (checked.status !== 'ok') {
        return checked.status === 'rate_limited'
          ? { status: 'rate_limited', retryAfterSeconds: checked.retryAfterSeconds }
          : { status: 'unauthorized' };
      }

      this.#touchLastUsedAtSync(row, now);
      return this.#tokenOutcome(row, input.service, checked.storedBinding);
    });
    if (revokedForGap) this.#scheduleRelay(now);
    return outcome;
  }

  async releaseConcurrencyLease(
    input: {
      subject: string;
      leaseId: string;
      service?: InternalReadProxyKnownService;
      outcomeEvent?: AuditEvent;
      // Optional delivery fence (backward-compatible: omitting it keeps the legacy answer):
      // when supplied, completion re-checks live token/generation state and the caller must
      // refuse the output unless `live` is true.
      tokenId?: string;
      permissionGeneration?: number;
      // Keep the concurrency slot held (for example while transport teardown drains) while still
      // recording the outcome atomically. A follow-up release with no outcome frees the slot.
      retainLease?: boolean;
      nowMs?: number;
    },
    auth?: string
  ): Promise<{ outcomeRecorded: boolean; live?: boolean }> {
    const authz = await this.#authorizeRpc('releaseConcurrencyLease', auth);
    if (authz.mode === 'refused' || authz.mode === 'unavailable') {
      // `live: false` is load-bearing: callers deliver unless `live === false`, so omitting it
      // here would fail open and deliver output for a token revoked mid-query.
      return { outcomeRecorded: false, live: false };
    }
    const { service, outcomeEvent, leaseId, retainLease } = input;
    const kvKey = `inflight:${input.subject}`;
    const isLive = (): boolean | undefined => {
      if (input.tokenId === undefined || service === undefined) return undefined;
      const row = this.#liveTokenSync(
        { by: 'id', tokenId: input.tokenId, service },
        {
          subject: input.subject,
          ...(input.permissionGeneration === undefined
            ? {}
            : { permissionGeneration: input.permissionGeneration }),
        },
        input.nowMs ?? Date.now()
      );
      return row !== undefined;
    };
    if (outcomeEvent === undefined || service === undefined) {
      if (retainLease !== true) this.#deleteLeaseSync(kvKey, leaseId);
      const live = isLive();
      return live === undefined ? { outcomeRecorded: false } : { outcomeRecorded: false, live };
    }
    let live: boolean | undefined;
    try {
      this.#transactionSync(() => {
        if (retainLease !== true) this.#deleteLeaseSync(kvKey, leaseId);
        this.#bindStream(service);
        this.#outbox.appendSync(outcomeEvent);
        live = isLive();
      });
    } catch {
      // Retain the concurrency lease until the caller writes the fallback outcome audit and
      // issues a follow-up release (or until lease TTL expiry), preserving audit-before-release.
      return { outcomeRecorded: false };
    }
    this.#scheduleRelay(input.nowMs ?? Date.now());
    return live === undefined ? { outcomeRecorded: true } : { outcomeRecorded: true, live };
  }

  /**
   * Admits an STS workload execution on this service's ledger: expiry check, per-workload rate
   * window (`workload:<name>:<service>`), concurrency lease (`workload-inflight:<name>`; one
   * active lease for `perf-profile`, up to `MAX_AXIOM_IN_FLIGHT_PER_SUBJECT` for Axiom and
   * `MAX_IN_FLIGHT_PER_SUBJECT` for other services), and
   * optional `admittedEvent` outbox append in ONE synchronous transaction.
   */
  async admitWorkloadExecution(
    input: {
      workload: string;
      service: 'axiom' | 'billing' | 'db' | 'perf-profile' | 'posthog' | 'pylon' | 'sentry';
      notAfterMs?: number;
      admittedEvent?: AuditEvent;
      nowMs?: number;
    },
    auth?: string
  ): Promise<AdmitWorkloadExecutionOutcome> {
    const authz = await this.#authorizeRpc('admitWorkloadExecution', auth);
    if (authz.mode === 'refused') throw new Error('do_rpc_auth_refused');
    if (authz.mode === 'unavailable') throw new Error('do_rpc_auth_unavailable');
    const now = input.nowMs ?? Date.now();
    let needsAlarm = false;
    const outcome = this.#transactionSync((): AdmitWorkloadExecutionOutcome => {
      if (input.notAfterMs !== undefined && now >= input.notAfterMs) {
        return { status: 'expired' };
      }
      this.#bindStream(input.service);
      const rateLimit = this.#consumeRateWindowSync(
        `workload:${input.workload}:${input.service}`,
        now
      );
      if (rateLimit !== null) {
        return { status: 'rate_limited', retryAfterSeconds: rateLimit.retryAfterSeconds };
      }
      const lease = this.#acquireLeaseSync(
        `workload-inflight:${input.workload}`,
        now,
        input.service === 'perf-profile'
          ? 1
          : input.service === 'axiom'
            ? MAX_AXIOM_IN_FLIGHT_PER_SUBJECT
            : MAX_IN_FLIGHT_PER_SUBJECT
      );
      if (lease === null) return { status: 'rate_limited', retryAfterSeconds: 2 };
      if (input.admittedEvent !== undefined) {
        this.#outbox.appendSync(input.admittedEvent);
        needsAlarm = true;
        return { status: 'acquired', ...lease, admittedRecorded: true };
      }
      return { status: 'acquired', ...lease };
    });
    if (needsAlarm) this.#scheduleRelay(now);
    return outcome;
  }

  async releaseWorkloadLease(
    input: {
      workload: string;
      leaseId: string;
      service?: 'axiom' | 'billing' | 'db' | 'perf-profile' | 'posthog' | 'pylon' | 'sentry';

      outcomeEvent?: AuditEvent;
      notAfterMs?: number;
      retainLease?: boolean;
      nowMs?: number;
    },
    auth?: string
  ): Promise<{ outcomeRecorded: boolean; live?: boolean }> {
    const authz = await this.#authorizeRpc('releaseWorkloadLease', auth);
    if (authz.mode === 'refused' || authz.mode === 'unavailable') {
      return { outcomeRecorded: false, live: false };
    }
    const { service, outcomeEvent, leaseId, retainLease } = input;
    const kvKey = `workload-inflight:${input.workload}`;
    const now = input.nowMs ?? Date.now();
    const live = input.notAfterMs === undefined ? undefined : now < input.notAfterMs;
    if (outcomeEvent === undefined || service === undefined) {
      if (retainLease !== true) this.#deleteLeaseSync(kvKey, leaseId);
      return live === undefined ? { outcomeRecorded: false } : { outcomeRecorded: false, live };
    }
    try {
      this.#transactionSync(() => {
        if (retainLease !== true) this.#deleteLeaseSync(kvKey, leaseId);
        this.#bindStream(service);
        this.#outbox.appendSync(outcomeEvent);
      });
    } catch {
      return { outcomeRecorded: false };
    }
    this.#scheduleRelay(now);
    return live === undefined ? { outcomeRecorded: true } : { outcomeRecorded: true, live };
  }

  /**
   * Records a pre-admission denied query audit event directly on this service ledger (avoiding a
   * cold AuditDO shard wake-up on authority denials).
   */
  async recordQueryAudit(
    input: {
      service: InternalReadProxyKnownService;
      event: AuditEvent;
      nowMs?: number;
    },
    auth?: string
  ): Promise<{ ok: true }> {
    const authz = await this.#authorizeRpc('recordQueryAudit', auth);
    if (authz.mode === 'refused') throw new Error('do_rpc_auth_refused');
    if (authz.mode === 'unavailable') throw new Error('do_rpc_auth_unavailable');
    const now = input.nowMs ?? Date.now();
    this.#transactionSync(() => {
      this.#bindStream(input.service);
      this.#outbox.appendSync(input.event);
    });
    this.#scheduleRelay(now);
    return { ok: true };
  }

  override async alarm(): Promise<void> {
    this.#outbox.clearScheduledAlarm();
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
    let retentionPrunePending =
      this.ctx.storage.kv.get<boolean>(RETENTION_PRUNE_PENDING_KEY) === true;
    // Reuse the outbox's hourly prune gate so frequent 2s audit relay alarms triggered by query
    // traffic do not scan expired tokens and rate windows on every tick. A previous bounded pass
    // that hit a batch limit leaves `retention-prune-pending` set so its follow-up alarm keeps
    // draining remaining rows before the next hourly outbox prune interval.
    if ((pruneResult.due && !pruneResult.moreToPruneNow) || retentionPrunePending) {
      const pruneBefore = now - TOKEN_RETENTION_MS;
      this.ctx.storage.transactionSync(() => {
        let moreRetentionWork = false;
        // Periodically clean up coverage watermarks of expired tokens alongside 30-day row
        // retention so watermark keys never outlive their token lifecycle.
        // Clean up watermarks in bounded batches ordered by `expiresAt` (never unbounded on first
        // run), advancing the cutoff only through the processed batch, and also delete any
        // watermark keys belonging to rows purged by the 30-day retention delete below.
        const lastWatermarkCutoff = this.ctx.storage.kv.get<number>(WATERMARK_PRUNE_CUTOFF_KEY);
        const staleWatermarks = this.#db
          .select({
            tokenId: schema.readProxyToken.tokenId,
            expiresAt: schema.readProxyToken.expiresAt,
          })
          .from(schema.readProxyToken)
          .where(
            lastWatermarkCutoff === undefined
              ? lte(schema.readProxyToken.expiresAt, now)
              : and(
                  gt(schema.readProxyToken.expiresAt, lastWatermarkCutoff),
                  lte(schema.readProxyToken.expiresAt, now)
                )
          )
          .orderBy(asc(schema.readProxyToken.expiresAt))
          .limit(WATERMARK_PRUNE_BATCH_SIZE)
          .all();
        for (const row of staleWatermarks) {
          this.ctx.storage.kv.delete(feedVerifiedKey(row.tokenId));
        }
        const nextCutoff =
          staleWatermarks.length > 0
            ? staleWatermarks[staleWatermarks.length - 1].expiresAt
            : undefined;
        const cutoffChanged = nextCutoff !== undefined && lastWatermarkCutoff !== nextCutoff;
        if (cutoffChanged) {
          this.ctx.storage.kv.put(WATERMARK_PRUNE_CUTOFF_KEY, nextCutoff);
        }
        if (staleWatermarks.length >= WATERMARK_PRUNE_BATCH_SIZE && cutoffChanged) {
          moreRetentionWork = true;
        }
        const deletedTokens = this.ctx.storage.sql
          .exec<{ token_id: string }>(
            RETENTION_TOKEN_DELETE_SQL,
            pruneBefore,
            RETENTION_DELETE_BATCH_SIZE
          )
          .toArray();
        for (const row of deletedTokens) {
          this.ctx.storage.kv.delete(feedVerifiedKey(row.token_id));
        }
        if (deletedTokens.length >= RETENTION_DELETE_BATCH_SIZE) {
          moreRetentionWork = true;
        }
        const deletedOperations = this.ctx.storage.sql
          .exec<{ operation_id: string }>(
            `DELETE FROM revocation_operation
             WHERE rowid IN (
               SELECT rowid FROM revocation_operation
               WHERE applied_at <= ?
               ORDER BY rowid
               LIMIT ?
             )
             RETURNING operation_id`,
            pruneBefore,
            RETENTION_DELETE_BATCH_SIZE
          )
          .toArray();
        if (deletedOperations.length >= RETENTION_DELETE_BATCH_SIZE) {
          moreRetentionWork = true;
        }
        const deletedRateWindows = this.ctx.storage.sql
          .exec<{ token_id: string }>(
            `DELETE FROM token_rate_window
             WHERE rowid IN (
               SELECT rowid FROM token_rate_window
               WHERE window_start_ms <= ?
               ORDER BY rowid
               LIMIT ?
             )
             RETURNING token_id`,
            now - RATE_WINDOW_RETENTION_MS,
            RETENTION_DELETE_BATCH_SIZE
          )
          .toArray();
        if (deletedRateWindows.length >= RETENTION_DELETE_BATCH_SIZE) {
          moreRetentionWork = true;
        }
        if (moreRetentionWork) {
          this.ctx.storage.kv.put(RETENTION_PRUNE_PENDING_KEY, true);
        } else if (retentionPrunePending) {
          this.ctx.storage.kv.delete(RETENTION_PRUNE_PENDING_KEY);
        }
        retentionPrunePending = moreRetentionWork;
      });
    }

    if (
      failed ||
      this.#outbox.hasPending() ||
      pruneResult.moreToPruneNow ||
      retentionPrunePending
    ) {
      await this.#outbox.scheduleAlarm(now + AUDIT_RELAY_RETRY_MS, now);
      return;
    }

    const hasRemainingData =
      this.#outbox.oldestCreatedAt() !== null ||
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
      await this.#outbox.scheduleAlarm(now + AUDIT_PRUNE_INTERVAL_MS, now);
    }
  }

  /** Shared tail after resolving a live hash token: R2 fail-closed, stream bind, coverage, rate. */
  #authorizeLiveRowSync(
    row: TokenRow,
    service: InternalReadProxyKnownService,
    verifiedAt: number,
    now: number,
    writeWatermark: boolean
  ):
    | { status: 'ok'; storedBinding: StoredR2Binding | undefined }
    | { status: 'unauthorized' }
    | { status: 'revoked_coverage_gap' }
    | { status: 'rate_limited'; retryAfterSeconds: number; windowResetAtMs: number } {
    const storedBinding = readStoredR2Binding(row);
    // Fail closed: an R2 token without a parseable binding (hence without grants) is refused.
    if (row.service === 'r2' && storedBinding === undefined) return { status: 'unauthorized' };
    // Bind before this transaction writes anything, so a mismatch commits nothing.
    this.#bindStream(service);
    if (!this.#advanceFeedWatermarkSync(row, verifiedAt, now, writeWatermark)) {
      this.#revokeTokenFromFeedSync(row, service, 'coverage_gap', now);
      return { status: 'revoked_coverage_gap' };
    }
    // Persistent per-subject+service window: rotating to a fresh token must not reset the
    // sustained query quota (the window row lives in the token_id column by design).
    const rateLimit = this.#consumeRateWindowSync(`${row.subject}:${row.service}`, now);
    return rateLimit ?? { status: 'ok', storedBinding };
  }

  #tokenOutcome(
    row: TokenRow,
    service: InternalReadProxyKnownService,
    storedBinding: StoredR2Binding | undefined
  ): Extract<AuthenticateTokenOutcome, { status: 'ok' }> {
    const allowedBuckets = readAllowedBuckets(row);
    return {
      status: 'ok',
      tokenId: row.tokenId,
      subject: row.subject,
      service,
      permissionGeneration: row.permissionGeneration,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      ...(allowedBuckets === undefined ? {} : { allowedBuckets }),
      ...(storedBinding === undefined ? {} : { allowedGrants: storedBinding.grants }),
    };
  }

  #consumeRateWindowSync(
    rateKey: string,
    now: number
  ): { status: 'rate_limited'; retryAfterSeconds: number; windowResetAtMs: number } | null {
    const cutoff = now - MINUTE_MS;
    const updated = this.ctx.storage.sql
      .exec(
        `INSERT INTO token_rate_window (token_id, window_start_ms, count) VALUES (?, ?, 1)
         ON CONFLICT (token_id) DO UPDATE SET
           window_start_ms = CASE WHEN window_start_ms <= ? THEN excluded.window_start_ms ELSE window_start_ms END,
           count = CASE WHEN window_start_ms <= ? THEN 1 ELSE count + 1 END
         WHERE window_start_ms <= ? OR count < ?
         RETURNING token_id`,
        rateKey,
        now,
        cutoff,
        cutoff,
        cutoff,
        INTERNAL_READ_PROXY_RATE_LIMIT_PER_MINUTE
      )
      .toArray();
    if (updated.length !== 0) return null;

    // The limit was already reached. Read the original deadline without rewriting the window.
    const { window_start_ms: windowStartMs } = this.ctx.storage.sql
      .exec<{ window_start_ms: number }>(
        'SELECT window_start_ms FROM token_rate_window WHERE token_id = ?',
        rateKey
      )
      .one();
    const windowResetAtMs = windowStartMs + MINUTE_MS;
    return {
      status: 'rate_limited',
      retryAfterSeconds: Math.max(1, Math.ceil((windowResetAtMs - now) / 1000)),
      windowResetAtMs,
    };
  }

  #acquireLeaseSync(
    leaseKey: string,
    now: number,
    maxActive = MAX_IN_FLIGHT_PER_SUBJECT
  ): { leaseId: string; expiresAtMs: number } | null {
    const stored = this.ctx.storage.kv.get<Record<string, number>>(leaseKey) ?? {};
    const active: Record<string, number> = {};
    let activeCount = 0;
    let pruned = false;
    for (const [id, expiresAt] of Object.entries(stored)) {
      if (expiresAt > now) {
        active[id] = expiresAt;
        activeCount += 1;
      } else {
        pruned = true;
      }
    }
    if (activeCount >= maxActive) {
      if (pruned) this.ctx.storage.kv.put(leaseKey, active);
      return null;
    }
    const leaseId = crypto.randomUUID();
    const expiresAtMs = now + IN_FLIGHT_LEASE_TTL_MS;
    active[leaseId] = expiresAtMs;
    this.ctx.storage.kv.put(leaseKey, active);
    return { leaseId, expiresAtMs };
  }

  #deleteLeaseSync(kvKey: string, leaseId: string): void {
    const stored = this.ctx.storage.kv.get<Record<string, number>>(kvKey);
    if (!stored || !(leaseId in stored)) return;
    delete stored[leaseId];
    if (Object.keys(stored).length === 0) {
      this.ctx.storage.kv.delete(kvKey);
    } else {
      this.ctx.storage.kv.put(kvKey, stored);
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
    const stored = this.ctx.storage.kv.get<number>(kvKey);
    const lastVerifiedAt = stored ?? row.createdAt;
    if (
      verifiedAt - lastVerifiedAt > MAX_FEED_COVERAGE_GAP_MS ||
      now - lastVerifiedAt > MAX_FEED_COVERAGE_GAP_MS
    ) {
      return false;
    }
    if (
      write &&
      verifiedAt > lastVerifiedAt &&
      (stored === undefined || verifiedAt - stored >= FEED_WATERMARK_WRITE_INTERVAL_MS)
    ) {
      this.ctx.storage.kv.put(kvKey, verifiedAt);
    }
    return true;
  }

  /**
   * Persists informational `last_used_at` at most once per interval, while still recording the
   * first authenticated use immediately.
   */
  #touchLastUsedAtSync(row: { tokenId: string; lastUsedAt: number | null }, now: number): void {
    if (row.lastUsedAt !== null && now - row.lastUsedAt < LAST_USED_AT_UPDATE_INTERVAL_MS) {
      return;
    }
    this.#db
      .update(schema.readProxyToken)
      .set({ lastUsedAt: now })
      .where(eq(schema.readProxyToken.tokenId, row.tokenId))
      .run();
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
    type: InternalReadProxyAuditEventType,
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
      source: internalReadProxyAuditSource(this.#config.environment),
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
