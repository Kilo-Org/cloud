import { bytesToBase64url, base64urlToBytes } from '@kilocode/worker-utils/base64url';
import type {
  ResolvedSessionScope,
  SessionIdentityLookupResponse,
  SessionIdentityLineage,
  SessionScopesResponse,
  SessionSummary,
} from '@kilocode/worker-utils/session-sync-internal-contract';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';

import migrations from '../../drizzle-tenant/migrations';
import { createdSessions, leases, usage, userErasure } from '../db/tenant-sqlite-schema';
import type { Env } from '../env';
import {
  LIMITS,
  fail,
  ok,
  sessionIDSchema,
  tenantSchema,
  type Result,
  type Tenant,
} from '../protocol';
import * as erasure from './session-sync/user-erasure';
import { toSessionSummary, summaryUpsertInputSchema, target } from './session-sync/summary';

const inputSchema = z.strictObject({
  tenant: tenantSchema,
  sessionID: sessionIDSchema,
  bytes: z
    .number()
    .int()
    .min(0)
    .max(LIMITS.sessionBlobBytes + LIMITS.sessionInlineBytes),
});

const summariesInputSchema = z.strictObject({
  tenant: tenantSchema,
  sessionIds: z.array(sessionIDSchema).min(1).max(200),
});

const listInputSchema = z.strictObject({
  tenant: tenantSchema,
  activeOrRecentSince: z.number().int().nonnegative().optional(),
  search: z.string().min(1).max(256).optional(),
  createdOnPlatform: z.string().min(1).max(64).optional(),
  cloudAgentOnly: z.boolean().optional(),
  cursor: z.string().min(1).max(4096).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const lookupInputSchema = z
  .strictObject({
    sessionID: sessionIDSchema.optional(),
    cloudAgentSessionId: z.string().min(1).max(256).optional(),
  })
  .refine(value => value.sessionID !== undefined || value.cloudAgentSessionId !== undefined, {
    message: 'One of sessionID or cloudAgentSessionId is required',
  });

const identityInputSchema = z
  .strictObject({
    sessionID: sessionIDSchema.optional(),
    cloudAgentSessionId: z.string().min(1).max(256).optional(),
    tenant: tenantSchema.optional(),
  })
  .refine(value => value.sessionID !== undefined || value.cloudAgentSessionId !== undefined, {
    message: 'One of sessionID or cloudAgentSessionId is required',
  });

const scopesInputSchema = z.strictObject({
  sessionIds: z.array(sessionIDSchema).min(1).max(200),
});

const LIST_DEFAULT_LIMIT = 50;
/** Statuses that keep a waiting session visible in an active/recent list. */
const ACTIVE_SESSION_STATUSES = ['busy', 'question', 'permission', 'retry'] as const;
/** 90 IDs plus the two tenant binds stay below the DO SQLite 100-parameter cap. */
const SUMMARY_QUERY_CHUNK = 90;
const cursorTupleSchema = z.tuple([z.number().int().nonnegative(), z.string().max(2048)]);

function encodeCursor(activityAt: number, target: string): string {
  return bytesToBase64url(new TextEncoder().encode(JSON.stringify([activityAt, target])));
}

function decodeCursor(value: string): { activityAt: number; target: string } | undefined {
  try {
    const decoded: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(base64urlToBytes(value))
    );
    const parsed = cursorTupleSchema.safeParse(decoded);
    return parsed.success ? { activityAt: parsed.data[0], target: parsed.data[1] } : undefined;
  } catch {
    return undefined;
  }
}

function configured(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('Invalid tenant quota');
  return parsed;
}

/** Serializes tenant admission; the personal tenant also owns its creator's summary index. */
export class SessionSyncTenantDO extends DurableObject<Env> {
  /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
  static {
    retryable(this.prototype.listCreatedSessions);
    retryable(this.prototype.getSessionSummaries);
    retryable(this.prototype.listSessionSummaries);
    retryable(this.prototype.lookupSession);
    retryable(this.prototype.lookupSessionIdentity);
    retryable(this.prototype.resolveSessionScopes);
  }
  /* oxlint-enable typescript/unbound-method */

  private db;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { logger: false });
    void ctx.blockConcurrencyWhile(async () => {
      await migrate(this.db, migrations);
      this.db.insert(usage).values({ id: 1, sessions: 0, bytes: 0 }).onConflictDoNothing().run();
      await erasure.schedule(this.db, ctx);
    });
  }

  async reserve(input: unknown): Promise<Result<{ bytes: number }>> {
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) return fail('invalid_request', 'Invalid tenant lease');
    const { tenant, sessionID, bytes } = parsed.data;
    const personal = tenant.type === 'user';
    const limits = {
      sessions: configured(
        personal ? this.env.USER_TENANT_SESSIONS : this.env.ORGANIZATION_TENANT_SESSIONS,
        personal ? LIMITS.userTenantSessions : LIMITS.organizationTenantSessions
      ),
      bytes: configured(
        personal ? this.env.USER_TENANT_BYTES : this.env.ORGANIZATION_TENANT_BYTES,
        personal ? LIMITS.userTenantBytes : LIMITS.organizationTenantBytes
      ),
    };
    return this.ctx.storage.transactionSync(() => {
      const prior = this.db.select().from(leases).where(eq(leases.session_id, sessionID)).get();
      const used = this.db.select().from(usage).where(eq(usage.id, 1)).get();
      if (!used) throw new Error('Tenant usage is missing');
      const sessions = used.sessions + (prior ? 0 : 1);
      const total = used.bytes + bytes - (prior?.bytes ?? 0);
      if (
        (!prior && sessions > limits.sessions) ||
        (bytes > (prior?.bytes ?? 0) && total > limits.bytes)
      )
        return fail('tenant_budget_exceeded', 'The tenant storage budget is exhausted', limits);
      this.db
        .insert(leases)
        .values({ session_id: sessionID, bytes })
        .onConflictDoUpdate({ target: leases.session_id, set: { bytes } })
        .run();
      this.db.update(usage).set({ sessions, bytes: total }).where(eq(usage.id, 1)).run();
      return ok({ bytes });
    });
  }

  async release(input: unknown): Promise<Result<null>> {
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) return fail('invalid_request', 'Invalid tenant lease');
    return this.ctx.storage.transactionSync(() => {
      const prior = this.db
        .delete(leases)
        .where(eq(leases.session_id, parsed.data.sessionID))
        .returning()
        .get();
      if (prior) {
        const used = this.db.select().from(usage).where(eq(usage.id, 1)).get();
        if (!used) throw new Error('Tenant usage is missing');
        this.db
          .update(usage)
          .set({ sessions: used.sessions - 1, bytes: used.bytes - prior.bytes })
          .where(eq(usage.id, 1))
          .run();
      }
      return ok(null);
    });
  }

  async trackCreatedSession(input: unknown): Promise<Result<null>> {
    return erasure.track(this.db, input);
  }

  async forgetCreatedSession(input: unknown): Promise<Result<null>> {
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) return fail('invalid_request', 'Invalid creator index entry');
    const { tenant, sessionID } = parsed.data;
    this.db
      .delete(createdSessions)
      .where(eq(createdSessions.target, target(tenant, sessionID)))
      .run();
    return ok(null);
  }

  /**
   * Replaces one created session's summary columns. A stale delivery cannot regress a newer
   * summary: a live update applies only when its `updated_at` is at least the stored value, and a
   * tombstoned row never becomes live again. Only account erasure removes a row, so a deleted
   * session's tombstone survives a delayed live delivery whose snapshot predates the delete.
   */
  async upsertSessionSummary(input: unknown): Promise<Result<null>> {
    const parsed = summaryUpsertInputSchema.safeParse(input);
    if (!parsed.success) return fail('invalid_request', 'Invalid session summary');
    if (this.db.select().from(userErasure).get())
      return fail('session_deleted', 'The account was deleted');
    const { principal, sessionID, summary } = parsed.data;
    const tenant = principal.tenant;
    const values = {
      target: target(tenant, sessionID),
      tenant_type: tenant.type,
      tenant_id: tenant.id,
      session_id: sessionID,
      created_at: Date.now(),
      title: summary.title,
      status: summary.status,
      status_updated_at: summary.statusUpdatedAt,
      updated_at: summary.updatedAt,
      last_activity_at: summary.lastActivityAt,
      cloud_agent_session_id: summary.cloudAgentSessionId,
      created_on_platform: summary.createdOnPlatform,
      deleted_at: summary.deletedAt,
    };
    const set = {
      title: values.title,
      status: values.status,
      status_updated_at: values.status_updated_at,
      updated_at: values.updated_at,
      last_activity_at: values.last_activity_at,
      cloud_agent_session_id: values.cloud_agent_session_id,
      created_on_platform: values.created_on_platform,
      deleted_at: values.deleted_at,
    };
    if (values.deleted_at !== null) {
      this.db
        .update(createdSessions)
        .set(set)
        .where(eq(createdSessions.target, values.target))
        .run();
      return ok(null);
    }
    this.db
      .insert(createdSessions)
      .values(values)
      .onConflictDoUpdate({
        target: createdSessions.target,
        set,
        where: sql`${createdSessions.deleted_at} IS NULL AND excluded.updated_at >= ${createdSessions.updated_at}`,
      })
      .run();
    return ok(null);
  }

  async listCreatedSessions(input: unknown) {
    const parsed = z
      .strictObject({
        limit: z.number().int().min(1).max(100),
        before: z
          .strictObject({
            createdAt: z.number().int().nonnegative(),
            target: z.string().max(2048),
          })
          .optional(),
      })
      .safeParse(input);
    if (!parsed.success) return fail('invalid_request', 'Invalid session list page');
    if (this.db.select().from(userErasure).get()) {
      return ok({ items: [], next: null });
    }
    const { before, limit } = parsed.data;
    const rows = this.db
      .select()
      .from(createdSessions)
      .where(
        and(
          isNull(createdSessions.deleted_at),
          before === undefined
            ? undefined
            : or(
                lt(createdSessions.created_at, before.createdAt),
                and(
                  eq(createdSessions.created_at, before.createdAt),
                  lt(createdSessions.target, before.target)
                )
              )
        )
      )
      .orderBy(desc(createdSessions.created_at), desc(createdSessions.target))
      .limit(limit + 1)
      .all();
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return ok({
      items: items.map(row => ({
        sessionID: row.session_id,
        tenant: { type: row.tenant_type, id: row.tenant_id },
        createdAt: row.created_at,
      })),
      next:
        rows.length > limit && last ? { createdAt: last.created_at, target: last.target } : null,
    });
  }

  /**
   * One batched summary read; the input order is preserved and unknown IDs are omitted. The
   * queries are chunked because Cloudflare DO SQLite caps a statement at 100 bound parameters.
   */
  async getSessionSummaries(input: unknown): Promise<Result<{ summaries: SessionSummary[] }>> {
    const parsed = summariesInputSchema.safeParse(input);
    if (!parsed.success) return fail('invalid_request', 'Invalid session summary lookup');
    if (this.db.select().from(userErasure).get()) return ok({ summaries: [] });
    const { tenant, sessionIds } = parsed.data;
    const ids = [...new Set(sessionIds)];
    const rows: Array<typeof createdSessions.$inferSelect> = [];
    for (let index = 0; index < ids.length; index += SUMMARY_QUERY_CHUNK) {
      const chunk = ids.slice(index, index + SUMMARY_QUERY_CHUNK);
      rows.push(
        ...this.db
          .select()
          .from(createdSessions)
          .where(
            and(
              eq(createdSessions.tenant_type, tenant.type),
              eq(createdSessions.tenant_id, tenant.id),
              inArray(createdSessions.session_id, chunk),
              isNull(createdSessions.deleted_at)
            )
          )
          .all()
      );
    }
    const byID = new Map(rows.map(row => [row.session_id, row]));
    return ok({
      summaries: ids.flatMap(id => {
        const row = byID.get(id);
        return row === undefined ? [] : [toSessionSummary(row)];
      }),
    });
  }

  /** A tenant-scoped, activity-ordered page with an opaque continuation cursor. */
  async listSessionSummaries(
    input: unknown
  ): Promise<Result<{ summaries: SessionSummary[]; nextCursor: string | null }>> {
    const parsed = listInputSchema.safeParse(input);
    if (!parsed.success) return fail('invalid_request', 'Invalid session list request');
    if (this.db.select().from(userErasure).get()) {
      return ok({ summaries: [], nextCursor: null });
    }
    const query = parsed.data;
    const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
    if (query.cursor !== undefined && cursor === undefined) {
      return fail('invalid_request', 'Invalid session list cursor');
    }
    const limit = query.limit ?? LIST_DEFAULT_LIMIT;
    const conditions = [
      eq(createdSessions.tenant_type, query.tenant.type),
      eq(createdSessions.tenant_id, query.tenant.id),
      isNull(createdSessions.deleted_at),
    ];
    if (query.activeOrRecentSince !== undefined) {
      // An active waiting session stays visible even when its last activity is older than the
      // cutoff; an old idle session drops out.
      const activeOrRecent = or(
        gte(createdSessions.last_activity_at, query.activeOrRecentSince),
        inArray(createdSessions.status, [...ACTIVE_SESSION_STATUSES])
      );
      if (activeOrRecent !== undefined) conditions.push(activeOrRecent);
    }
    if (query.search !== undefined) {
      conditions.push(
        sql`instr(lower(${createdSessions.title}), ${query.search.toLowerCase()}) > 0`
      );
    }
    if (query.createdOnPlatform !== undefined) {
      conditions.push(eq(createdSessions.created_on_platform, query.createdOnPlatform));
    }
    if (query.cloudAgentOnly === true) {
      conditions.push(isNotNull(createdSessions.cloud_agent_session_id));
    }
    if (cursor !== undefined) {
      conditions.push(
        sql`(${createdSessions.last_activity_at} < ${cursor.activityAt} OR (${createdSessions.last_activity_at} = ${cursor.activityAt} AND ${createdSessions.target} < ${cursor.target}))`
      );
    }
    const rows = this.db
      .select()
      .from(createdSessions)
      .where(and(...conditions))
      .orderBy(desc(createdSessions.last_activity_at), desc(createdSessions.target))
      .limit(limit + 1)
      .all();
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return ok({
      summaries: page.map(toSessionSummary),
      nextCursor:
        rows.length > limit && last ? encodeCursor(last.last_activity_at, last.target) : null,
    });
  }

  /** Finds one of the user's created sessions by either identifier, across its tenants. */
  async lookupSession(input: unknown): Promise<Result<SessionSummary | null>> {
    const parsed = lookupInputSchema.safeParse(input);
    if (!parsed.success) return fail('invalid_request', 'Invalid session lookup');
    if (this.db.select().from(userErasure).get()) return ok(null);
    const matches = [
      ...(parsed.data.sessionID === undefined
        ? []
        : [eq(createdSessions.session_id, parsed.data.sessionID)]),
      ...(parsed.data.cloudAgentSessionId === undefined
        ? []
        : [eq(createdSessions.cloud_agent_session_id, parsed.data.cloudAgentSessionId)]),
    ];
    const row = this.db
      .select()
      .from(createdSessions)
      .where(and(isNull(createdSessions.deleted_at), or(...matches)))
      .orderBy(desc(createdSessions.last_activity_at), desc(createdSessions.target))
      .limit(1)
      .get();
    return ok(row === undefined ? null : toSessionSummary(row));
  }

  /**
   * Identity lookup that keeps tombstones and identifier conflicts visible. One creator index can
   * hold the same session in one tenant only; two matching rows, or a requested identifier that
   * the matched row does not carry, is a conflict rather than an arbitrary pick.
   */
  async lookupSessionIdentity(input: unknown): Promise<Result<SessionIdentityLookupResponse>> {
    const parsed = identityInputSchema.safeParse(input);
    if (!parsed.success) return fail('invalid_request', 'Invalid session identity lookup');
    if (this.db.select().from(userErasure).get()) return ok({ outcome: 'absent' });
    const { sessionID, cloudAgentSessionId, tenant } = parsed.data;
    const matches = [
      ...(sessionID === undefined ? [] : [eq(createdSessions.session_id, sessionID)]),
      ...(cloudAgentSessionId === undefined
        ? []
        : [eq(createdSessions.cloud_agent_session_id, cloudAgentSessionId)]),
    ];
    const rows = this.db
      .select()
      .from(createdSessions)
      .where(or(...matches))
      .limit(2)
      .all();
    if (rows.length === 0) return ok({ outcome: 'absent' });
    if (rows.length > 1) return ok({ outcome: 'conflict' });
    const row = rows[0];
    if (row === undefined) return ok({ outcome: 'absent' });
    if (
      (sessionID !== undefined && row.session_id !== sessionID) ||
      (cloudAgentSessionId !== undefined && row.cloud_agent_session_id !== cloudAgentSessionId)
    ) {
      return ok({ outcome: 'conflict' });
    }
    const rowTenant: Tenant =
      row.tenant_type === 'user'
        ? { type: 'user', id: row.tenant_id }
        : { type: 'organization', id: row.tenant_id };
    if (tenant !== undefined && (tenant.type !== rowTenant.type || tenant.id !== rowTenant.id)) {
      return ok({ outcome: 'tenant_mismatch' });
    }
    if (row.deleted_at !== null) {
      return ok({
        outcome: 'deleted',
        sessionID: row.session_id,
        tenant: rowTenant,
        deletedAt: row.deleted_at,
      });
    }
    return ok({
      outcome: 'live',
      summary: toSessionSummary(row),
      lineage: { kind: row.cloud_agent_session_id === null ? 'unknown' : 'hosted' },
    });
  }

  /**
   * Exact tenant resolution for a batch of session ids in one creator's index. Deleted tombstones
   * stay visible as `deleted`, unknown ids are `absent`, and duplicate rows are `conflict`; the
   * caller never defaults an unknown session to the personal scope.
   */
  async resolveSessionScopes(input: unknown): Promise<Result<SessionScopesResponse>> {
    const parsed = scopesInputSchema.safeParse(input);
    if (!parsed.success) return fail('invalid_request', 'Invalid session scope request');
    const ids = [...new Set(parsed.data.sessionIds)];
    if (this.db.select().from(userErasure).get()) {
      return ok({
        sessions: ids.map(sessionID => ({ outcome: 'absent' as const, sessionID })),
      });
    }
    const byId = new Map<string, Array<typeof createdSessions.$inferSelect>>();
    for (let index = 0; index < ids.length; index += SUMMARY_QUERY_CHUNK) {
      const chunk = ids.slice(index, index + SUMMARY_QUERY_CHUNK);
      const rows = this.db
        .select()
        .from(createdSessions)
        .where(inArray(createdSessions.session_id, chunk))
        .all();
      for (const row of rows) {
        const list = byId.get(row.session_id) ?? [];
        list.push(row);
        byId.set(row.session_id, list);
      }
    }
    const sessions: ResolvedSessionScope[] = ids.map(sessionID => {
      const rows = byId.get(sessionID) ?? [];
      if (rows.length === 0) return { outcome: 'absent', sessionID };
      if (rows.length > 1) return { outcome: 'conflict', sessionID };
      const row = rows[0];
      if (row === undefined) return { outcome: 'absent', sessionID };
      const tenant: Tenant =
        row.tenant_type === 'user'
          ? { type: 'user', id: row.tenant_id }
          : { type: 'organization', id: row.tenant_id };
      if (row.deleted_at !== null) {
        return { outcome: 'deleted', sessionID, tenant, deletedAt: row.deleted_at };
      }
      const lineage: SessionIdentityLineage =
        row.cloud_agent_session_id === null ? { kind: 'unknown' } : { kind: 'hosted' };
      return { outcome: 'live', sessionID, summary: toSessionSummary(row), lineage };
    });
    return ok({ sessions });
  }

  async eraseUser(input: unknown): Promise<Result<null>> {
    return erasure.begin(this.db, this.ctx, input);
  }

  override async alarm(): Promise<void> {
    await erasure.alarm(this.db, this.ctx, this.env);
  }
}

export function getTenantStub(env: Pick<Env, 'SESSION_SYNC_TENANT_DO'>, tenant: Tenant) {
  const name = JSON.stringify([tenant.type, tenant.id]);
  return env.SESSION_SYNC_TENANT_DO.get(env.SESSION_SYNC_TENANT_DO.idFromName(name));
}
