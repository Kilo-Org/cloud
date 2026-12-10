import {
  INTERNAL_READ_PROXY_AUDIT_STREAMS,
  INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE,
  INTERNAL_READ_PROXY_RATE_LIMIT_PER_MINUTE,
  INTERNAL_READ_PROXY_TOKEN_PREFIX,
  OCSF_API_ACTIVITY,
  OCSF_CLASS,
  type AuditEvent,
  type InternalReadProxyManageResult,
  type InternalReadProxyService,
  type InternalReadProxyTokenSummary,
  type InternalReadProxyTtlDays,
} from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { and, desc, eq, gt, isNull, lte } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../drizzle.token-ledger/migrations';
import {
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
const SERVICE_KEY = 'ledger-service';

type LedgerDb = DrizzleSqliteDODatabase<typeof schema>;
type TokenRow = typeof schema.readProxyToken.$inferSelect;

export type MintLedgerInput = {
  subject: string;
  service: InternalReadProxyService;
  name: string;
  ttlDays: InternalReadProxyTtlDays;
  permissionGeneration: number;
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
      service: InternalReadProxyService;
      permissionGeneration: number;
    }
  | { status: 'unauthorized' }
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

function toSummary(row: TokenRow): InternalReadProxyTokenSummary {
  return {
    tokenId: row.tokenId,
    service: row.service as InternalReadProxyService,
    name: row.name,
    lastFour: row.lastFour,
    createdAt: new Date(row.createdAt).toISOString(),
    expiresAt: new Date(row.expiresAt).toISOString(),
    lastUsedAt: row.lastUsedAt === null ? null : new Date(row.lastUsedAt).toISOString(),
    revokedAt: row.revokedAt === null ? null : new Date(row.revokedAt).toISOString(),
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
    const now = input.nowMs ?? Date.now();
    const stream = this.#streamFor(input.service);

    const floor = this.#db
      .select({ minGeneration: schema.subjectRevocationFloor.minGeneration })
      .from(schema.subjectRevocationFloor)
      .where(eq(schema.subjectRevocationFloor.subject, input.subject))
      .get();
    if (floor !== undefined && input.permissionGeneration < floor.minGeneration) {
      const deniedEvent = this.#buildEvent(
        'ai.kilo.internal_read_proxy.token.denied',
        OCSF_CLASS.accountChange,
        OCSF_API_ACTIVITY.create,
        'denied',
        { kind: 'user', id: input.subject },
        { service: input.service, reason: 'stale_permission_generation' },
        now
      );
      await this.#outbox.append(stream, deniedEvent);
      await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
      return { status: 'forbidden', reason: 'stale_permission_generation' };
    }

    const activeRows = this.#db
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

    if (activeRows.length >= INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE) {
      return { status: 'limit_reached', maxActive: INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE };
    }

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
      },
      now
    );

    const commitAudit = await this.#outbox.prepareAppend(stream, [event]);
    this.ctx.storage.transactionSync(() => {
      // Re-check active count inside the synchronous SQLite transaction to eliminate mint races.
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
        throw new Error('LIMIT_REACHED');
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
        })
        .run();
      commitAudit();
    });

    await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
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
      },
    };
  }

  async list(input: {
    subject: string;
    service?: InternalReadProxyService;
  }): Promise<InternalReadProxyManageResult> {
    const cond =
      input.service === undefined
        ? eq(schema.readProxyToken.subject, input.subject)
        : and(
            eq(schema.readProxyToken.subject, input.subject),
            eq(schema.readProxyToken.service, input.service)
          );
    const rows = this.#db
      .select()
      .from(schema.readProxyToken)
      .where(cond)
      .orderBy(desc(schema.readProxyToken.createdAt))
      .limit(50)
      .all();
    return { status: 'listed', tokens: rows.map(toSummary) };
  }

  async revoke(input: {
    subject: string;
    tokenId: string;
    service: InternalReadProxyService;
    nowMs?: number;
  }): Promise<InternalReadProxyManageResult> {
    const now = input.nowMs ?? Date.now();
    const row = this.#db
      .select()
      .from(schema.readProxyToken)
      .where(eq(schema.readProxyToken.tokenId, input.tokenId))
      .get();
    if (row === undefined || row.subject !== input.subject) {
      return { status: 'not_found' };
    }
    if (row.revokedAt !== null) {
      return { status: 'revoked', revokedCount: 0 };
    }
    const stream = this.#streamFor(input.service);
    const event = this.#buildEvent(
      'ai.kilo.internal_read_proxy.token.revoked',
      OCSF_CLASS.accountChange,
      OCSF_API_ACTIVITY.delete,
      'success',
      { kind: 'user', id: input.subject },
      { service: row.service, tokenId: row.tokenId, reason: 'caller' },
      now
    );
    const commitAudit = await this.#outbox.prepareAppend(stream, [event]);
    this.ctx.storage.transactionSync(() => {
      this.#db
        .update(schema.readProxyToken)
        .set({ revokedAt: now, revokedReason: 'caller' })
        .where(
          and(
            eq(schema.readProxyToken.tokenId, input.tokenId),
            eq(schema.readProxyToken.subject, input.subject),
            isNull(schema.readProxyToken.revokedAt)
          )
        )
        .run();
      commitAudit();
    });
    await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
    return { status: 'revoked', revokedCount: 1 };
  }

  async revokeAll(input: {
    subject: string;
    service: InternalReadProxyService;
    nowMs?: number;
  }): Promise<InternalReadProxyManageResult> {
    const now = input.nowMs ?? Date.now();
    const active = this.#db
      .select({ tokenId: schema.readProxyToken.tokenId })
      .from(schema.readProxyToken)
      .where(
        and(
          eq(schema.readProxyToken.subject, input.subject),
          eq(schema.readProxyToken.service, input.service),
          isNull(schema.readProxyToken.revokedAt)
        )
      )
      .all();
    if (active.length === 0) return { status: 'revoked', revokedCount: 0 };

    const stream = this.#streamFor(input.service);
    const event = this.#buildEvent(
      'ai.kilo.internal_read_proxy.token.revoked',
      OCSF_CLASS.accountChange,
      OCSF_API_ACTIVITY.delete,
      'success',
      { kind: 'user', id: input.subject },
      { service: input.service, revokedCount: active.length, reason: 'caller_all' },
      now
    );
    const commitAudit = await this.#outbox.prepareAppend(stream, [event]);
    this.ctx.storage.transactionSync(() => {
      this.#db
        .update(schema.readProxyToken)
        .set({ revokedAt: now, revokedReason: 'caller_all' })
        .where(
          and(
            eq(schema.readProxyToken.subject, input.subject),
            eq(schema.readProxyToken.service, input.service),
            isNull(schema.readProxyToken.revokedAt)
          )
        )
        .run();
      commitAudit();
    });
    await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
    return { status: 'revoked', revokedCount: active.length };
  }

  async revokeSubject(
    service: InternalReadProxyService,
    input: RevokeSubjectLedgerInput
  ): Promise<InternalReadProxyManageResult> {
    const now = input.nowMs ?? Date.now();
    const seen = this.#db
      .select({ operationId: schema.revocationOperation.operationId })
      .from(schema.revocationOperation)
      .where(eq(schema.revocationOperation.operationId, input.operationId))
      .get();
    if (seen !== undefined) {
      return { status: 'revoked', revokedCount: 0 };
    }

    const toRevoke = this.#db
      .select({ tokenId: schema.readProxyToken.tokenId })
      .from(schema.readProxyToken)
      .where(
        and(
          eq(schema.readProxyToken.subject, input.subject),
          isNull(schema.readProxyToken.revokedAt),
          lte(schema.readProxyToken.permissionGeneration, input.maxGeneration)
        )
      )
      .all();

    const stream = this.#streamFor(service);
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
        revokedCount: toRevoke.length,
        reason: input.reason,
      },
      now
    );
    const commitAudit = await this.#outbox.prepareAppend(stream, [event]);
    this.ctx.storage.transactionSync(() => {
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

      this.#db
        .update(schema.readProxyToken)
        .set({ revokedAt: now, revokedReason: input.reason })
        .where(
          and(
            eq(schema.readProxyToken.subject, input.subject),
            isNull(schema.readProxyToken.revokedAt),
            lte(schema.readProxyToken.permissionGeneration, input.maxGeneration)
          )
        )
        .run();

      this.#db
        .insert(schema.revocationOperation)
        .values({
          operationId: input.operationId,
          subject: input.subject,
          maxGeneration: input.maxGeneration,
          appliedAt: now,
        })
        .run();

      commitAudit();
    });
    await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_DELAY_MS);
    return { status: 'revoked', revokedCount: toRevoke.length };
  }

  async authenticateAndConsumeRate(input: {
    tokenHash: string;
    service: InternalReadProxyService;
    nowMs?: number;
  }): Promise<AuthenticateTokenOutcome> {
    const now = input.nowMs ?? Date.now();
    return this.ctx.storage.transactionSync((): AuthenticateTokenOutcome => {
      const row = this.#db
        .select()
        .from(schema.readProxyToken)
        .where(eq(schema.readProxyToken.tokenHash, input.tokenHash))
        .get();
      if (
        row === undefined ||
        row.service !== input.service ||
        row.revokedAt !== null ||
        row.expiresAt <= now
      ) {
        return { status: 'unauthorized' };
      }
      const floor = this.#db
        .select({ minGeneration: schema.subjectRevocationFloor.minGeneration })
        .from(schema.subjectRevocationFloor)
        .where(eq(schema.subjectRevocationFloor.subject, row.subject))
        .get();
      if (floor !== undefined && row.permissionGeneration < floor.minGeneration) {
        return { status: 'unauthorized' };
      }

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
        service: row.service as InternalReadProxyService,
        permissionGeneration: row.permissionGeneration,
      };
    });
  }

  override async alarm(): Promise<void> {
    const service = this.ctx.storage.kv.get<InternalReadProxyService>(SERVICE_KEY) ?? 'db';
    const stream = this.#streamFor(service);
    let failed = false;
    try {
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
    this.#outbox.pruneIfDue(now);
    const pruneBefore = now - TOKEN_RETENTION_MS;
    this.#db
      .delete(schema.readProxyToken)
      .where(lte(schema.readProxyToken.expiresAt, pruneBefore))
      .run();
    this.#db
      .delete(schema.revocationOperation)
      .where(lte(schema.revocationOperation.appliedAt, pruneBefore))
      .run();
    if (failed || this.#outbox.hasPending()) {
      await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_RETRY_MS);
    }
  }

  #streamFor(service: InternalReadProxyService): string {
    this.ctx.storage.kv.put(SERVICE_KEY, service);
    return INTERNAL_READ_PROXY_AUDIT_STREAMS.ledger(this.#config.environment, service);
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
      data: { classUid, activityId, outcome, actor, attributes },
    };
  }
}
