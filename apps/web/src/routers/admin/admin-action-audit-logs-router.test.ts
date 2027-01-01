import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { admin_action_audit_logs } from '@kilocode/db/schema';
import { cleanupDbForTest, db, pool } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { adminActionAuditLogsRouter } from './admin-action-audit-logs-router';

const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ actionAuditLogs: adminActionAuditLogsRouter }),
});
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

describe('admin.actionAuditLogs.list', () => {
  afterEach(cleanupDbForTest);

  async function seed() {
    const admin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      google_user_email: `Auditor-${crypto.randomUUID()}@kilocode.ai`,
    });
    await db.insert(admin_action_audit_logs).values([
      {
        action: 'user.api_key.reset',
        actor_id: admin.id,
        actor_email: admin.google_user_email,
        target_type: 'user',
        target_id: 'user-a',
        message: 'Reset API key',
        created_at: minutesAgo(3),
      },
      {
        action: 'user.unblock',
        actor_id: admin.id,
        actor_email: admin.google_user_email,
        target_type: 'user',
        target_id: 'user-b',
        message: 'Unblocked user via bulk unblock',
        created_at: minutesAgo(2),
      },
      {
        action: 'organization.delete',
        actor_id: 'other-admin',
        actor_email: 'other-admin@kilocode.ai',
        target_type: 'organization',
        target_id: 'org-a',
        message: 'Deleted organization',
        created_at: minutesAgo(1),
      },
    ]);
    return admin;
  }

  test('lists newest first and pages with a cursor', async () => {
    const admin = await seed();
    const caller = await createSessionCallerForUser(admin.id);

    const first = await caller.admin.actionAuditLogs.list({ limit: 2 });
    expect(first.rows.map(row => row.action)).toEqual(['organization.delete', 'user.unblock']);
    expect(first.nextCursor).not.toBeNull();

    const second = await caller.admin.actionAuditLogs.list({
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.rows.map(row => row.action)).toEqual(['user.api_key.reset']);
    expect(second.nextCursor).toBeNull();
  });

  test('filters by action, actor email (case-insensitive), target, and message', async () => {
    const admin = await seed();
    const caller = await createSessionCallerForUser(admin.id);

    const byAction = await caller.admin.actionAuditLogs.list({ action: 'user.unblock' });
    expect(byAction.rows.map(row => row.targetId)).toEqual(['user-b']);

    const byActor = await caller.admin.actionAuditLogs.list({
      actorEmail: admin.google_user_email.toUpperCase(),
    });
    expect(byActor.rows).toHaveLength(2);

    const byTarget = await caller.admin.actionAuditLogs.list({
      targetType: 'organization',
      targetId: 'org-a',
    });
    expect(byTarget.rows.map(row => row.action)).toEqual(['organization.delete']);

    const bySearch = await caller.admin.actionAuditLogs.list({ search: 'bulk' });
    expect(bySearch.rows.map(row => row.action)).toEqual(['user.unblock']);
  });

  test('treats LIKE wildcards in search terms literally', async () => {
    const admin = await seed();
    const caller = await createSessionCallerForUser(admin.id);

    const result = await caller.admin.actionAuditLogs.list({ search: '%' });
    expect(result.rows).toHaveLength(0);
  });

  test('matches actorEmail literally and excludes NULL actor emails', async () => {
    const admin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      google_user_email: `Auditor-${crypto.randomUUID()}@example.com`,
    });
    const literalEmail = 'literal%_\\user@example.com';
    await db.insert(admin_action_audit_logs).values([
      {
        action: 'user.unblock',
        actor_id: admin.id,
        actor_email: literalEmail,
        target_type: 'user',
        target_id: 'literal-match',
        message: 'Literal match',
        created_at: minutesAgo(5),
      },
      {
        action: 'user.unblock',
        actor_id: admin.id,
        actor_email: 'literalX_\\user@example.com',
        target_type: 'user',
        target_id: 'percent-wildcard',
        message: 'Percent wildcard',
        created_at: minutesAgo(4),
      },
      {
        action: 'user.unblock',
        actor_id: admin.id,
        actor_email: 'literal%X\\user@example.com',
        target_type: 'user',
        target_id: 'underscore-wildcard',
        message: 'Underscore wildcard',
        created_at: minutesAgo(3),
      },
      {
        action: 'user.unblock',
        actor_id: admin.id,
        actor_email: null,
        target_type: 'user',
        target_id: 'null-email',
        message: 'Null actor email',
        created_at: minutesAgo(2),
      },
    ]);
    const caller = await createSessionCallerForUser(admin.id);

    const exact = await caller.admin.actionAuditLogs.list({
      actorEmail: literalEmail.toUpperCase(),
    });
    expect(exact.rows.map(row => row.targetId)).toEqual(['literal-match']);

    const withoutEmail = await caller.admin.actionAuditLogs.list({
      actorEmail: admin.google_user_email,
    });
    expect(withoutEmail.rows).toHaveLength(0);

    const all = await caller.admin.actionAuditLogs.list({ limit: 10 });
    expect(all.rows.map(row => row.targetId)).toEqual([
      'null-email',
      'underscore-wildcard',
      'percent-wildcard',
      'literal-match',
    ]);
    expect(all.rows.some(row => row.actorEmail === null)).toBe(true);
  });

  test('filters standalone targetId newest first without targetType', async () => {
    const admin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      google_user_email: `Auditor-${crypto.randomUUID()}@example.com`,
    });
    await db.insert(admin_action_audit_logs).values([
      {
        action: 'user.unblock',
        actor_id: admin.id,
        actor_email: admin.google_user_email,
        target_type: 'user',
        target_id: 'shared-target',
        message: 'Older shared target',
        created_at: minutesAgo(4),
      },
      {
        action: 'organization.delete',
        actor_id: admin.id,
        actor_email: admin.google_user_email,
        target_type: 'organization',
        target_id: 'shared-target',
        message: 'Newer shared target',
        created_at: minutesAgo(1),
      },
      {
        action: 'user.api_key.reset',
        actor_id: admin.id,
        actor_email: admin.google_user_email,
        target_type: 'user',
        target_id: 'other-target',
        message: 'Other target',
        created_at: minutesAgo(2),
      },
    ]);
    const caller = await createSessionCallerForUser(admin.id);

    const result = await caller.admin.actionAuditLogs.list({ targetId: 'shared-target' });
    expect(result.rows.map(row => row.action)).toEqual(['organization.delete', 'user.unblock']);
  });

  test('uses indexed lower(actor_email) and target_id equality predicates', async () => {
    const admin = await seed();
    const caller = await createSessionCallerForUser(admin.id);
    type CapturedQuery = { text: string; params: unknown[] };
    type ListInput = Parameters<typeof caller.admin.actionAuditLogs.list>[0];

    async function captureListQuery(input: ListInput): Promise<CapturedQuery> {
      const originalQuery = pool.query.bind(pool);
      const captured: CapturedQuery[] = [];
      const querySpy = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
        const [config, queryValues] = args;
        let text = '';
        let params: unknown[] = [];
        if (typeof config === 'string') {
          text = config;
          if (Array.isArray(queryValues)) params = queryValues;
        } else if (config && typeof config === 'object') {
          const queryConfig = config as { text?: string; values?: unknown[] };
          text = queryConfig.text ?? '';
          params = Array.isArray(queryValues) ? queryValues : (queryConfig.values ?? []);
        }
        captured.push({ text, params });
        return (originalQuery as unknown as (...a: unknown[]) => unknown)(...args);
      }) as unknown as typeof pool.query);

      try {
        await caller.admin.actionAuditLogs.list(input);
      } finally {
        querySpy.mockRestore();
      }

      const query = captured.find(candidate =>
        candidate.text.includes('"admin_action_audit_logs"')
      );
      if (!query) throw new Error('admin action audit log query was not captured');
      return query;
    }

    type PlanNode = {
      'Node Type'?: string;
      'Index Name'?: string;
      Plans?: unknown;
    };
    const collectPlanNodes = (value: unknown, nodes: PlanNode[] = []): PlanNode[] => {
      if (Array.isArray(value)) {
        for (const item of value) collectPlanNodes(item, nodes);
        return nodes;
      }
      if (value === null || typeof value !== 'object') return nodes;
      const record = value as Record<string, unknown>;
      if (typeof record['Node Type'] === 'string') nodes.push(record as PlanNode);
      for (const [key, child] of Object.entries(record)) {
        if (key !== 'Node Type') collectPlanNodes(child, nodes);
      }
      return nodes;
    };
    async function explainIndexNames(query: CapturedQuery): Promise<string[]> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL enable_seqscan = off');
        const explain = await client.query({
          text: `EXPLAIN (FORMAT JSON) ${query.text}`,
          values: query.params,
        });
        await client.query('ROLLBACK');
        const raw = (explain.rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN'];
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return collectPlanNodes(parsed)
          .map(node => node['Index Name'])
          .filter((name): name is string => typeof name === 'string');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }

    const actorEmail = admin.google_user_email.toUpperCase();
    const actorQuery = await captureListQuery({ actorEmail });
    const actorSql = actorQuery.text.replace(/\s+/g, ' ').trim();
    expect(actorSql).not.toMatch(/\bilike\b/i);
    expect(actorSql).toMatch(/lower\("admin_action_audit_logs"\."actor_email"\) = lower\(\$\d+\)/i);
    expect(actorQuery.params).toContain(actorEmail);
    expect(await explainIndexNames(actorQuery)).toContain(
      'IDX_admin_action_audit_logs_lower_actor_email_created_id'
    );

    const targetQuery = await captureListQuery({ targetId: 'user-b' });
    const targetSql = targetQuery.text.replace(/\s+/g, ' ').trim();
    expect(targetSql).toMatch(/"admin_action_audit_logs"\."target_id" = \$\d+/i);
    expect(targetQuery.params).toContain('user-b');
    expect(await explainIndexNames(targetQuery)).toContain(
      'IDX_admin_action_audit_logs_target_id_created_id'
    );
  });

  test.each([
    ['non-admin', { is_admin: false }],
    ['admin without superadmin', { is_admin: true, is_super_admin: false }],
  ])('rejects %s callers', async (_label, flags) => {
    const user = await insertTestUser(flags);
    const caller = await createSessionCallerForUser(user.id);

    await expect(caller.admin.actionAuditLogs.list({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
});
