import { afterEach, describe, expect, it } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { cloudCandidateQuery } from './active-sessions-list';

type PlanNode = {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
};

function collectPlanNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(collectPlanNodes)];
}

function parsePlan(rows: { 'QUERY PLAN': unknown }[]): PlanNode {
  const raw = rows[0]?.['QUERY PLAN'];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const plan = (parsed as [{ Plan: PlanNode }] | undefined)?.[0]?.Plan;
  if (!plan) throw new Error('Missing EXPLAIN plan');
  return plan;
}

type SeededSession = {
  sessionId: string;
  cloudAgentSessionId?: string | null;
  organizationId?: string | null;
  parentSessionId?: string | null;
  status?: string | null;
  lastActivityAt?: string | null;
  statusUpdatedAt?: string | null;
  createdAt: string;
};

async function insertCliSession(
  userId: string,
  session: SeededSession,
  version: number = 0
): Promise<void> {
  await db.execute(sql`
    INSERT INTO cli_sessions_v2 (
      session_id, kilo_user_id, version, cloud_agent_session_id, organization_id,
      parent_session_id, status, status_updated_at, last_activity_at, created_at, updated_at
    ) VALUES (
      ${session.sessionId}, ${userId}, ${version}, ${session.cloudAgentSessionId ?? null},
      ${session.organizationId ?? null}, ${session.parentSessionId ?? null}, ${session.status ?? null},
      ${session.statusUpdatedAt ?? null}, ${session.lastActivityAt ?? null}, ${session.createdAt},
      ${session.createdAt}
    )
  `);
}

type SeededRun = {
  cloudAgentSessionId: string;
  messageId: string;
  status: string;
  terminalAt?: string | null;
  createdAt: string;
};

async function insertCloudSessionAndRun(run: SeededRun): Promise<void> {
  await db.execute(sql`
    INSERT INTO cloud_agent_sessions (cloud_agent_session_id, kilo_session_id, initial_message_id, created_at)
    VALUES (${run.cloudAgentSessionId}, ${`kilo-${run.messageId}`}, ${run.messageId}, ${run.createdAt})
  `);
  await db.execute(sql`
    INSERT INTO cloud_agent_session_runs (cloud_agent_session_id, message_id, status, queued_at, terminal_at)
    VALUES (${run.cloudAgentSessionId}, ${run.messageId}, ${run.status}, ${run.createdAt}, ${run.terminalAt ?? null})
  `);
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function trackCleanup(prefix: string, userIds: string[], orgIds: string[]): void {
  cleanups.push(async () => {
    await db.execute(
      sql`DELETE FROM cloud_agent_session_runs WHERE cloud_agent_session_id LIKE ${`${prefix}%`}`
    );
    await db.execute(
      sql`DELETE FROM cloud_agent_sessions WHERE cloud_agent_session_id LIKE ${`${prefix}%`}`
    );
    const userList = sql.join(
      userIds.map(id => sql`${id}`),
      sql`, `
    );
    await db.execute(sql`DELETE FROM cli_sessions_v2 WHERE kilo_user_id IN (${userList})`);
    await db.execute(sql`DELETE FROM organization_memberships WHERE kilo_user_id IN (${userList})`);
    if (orgIds.length > 0) {
      const orgList = sql.join(
        orgIds.map(id => sql`${id}`),
        sql`, `
      );
      await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgList})`);
    }
    await db.execute(sql`DELETE FROM kilocode_users WHERE id IN (${userList})`);
  });
}

describe('cloudCandidateQuery', () => {
  it('returns exactly the live cloud sessions for each organization scope', async () => {
    const prefix = `it-${crypto.randomUUID()}`;
    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    const org = await createTestOrganization(`${prefix}-org`, user.id, 0);
    const otherOrg = await createTestOrganization(`${prefix}-other-org`, otherUser.id, 0);
    trackCleanup(prefix, [user.id, otherUser.id], [org.id, otherOrg.id]);

    const now = Date.now();
    const at = (offsetMs: number) => new Date(now + offsetMs).toISOString();
    const recent = at(-5 * 60_000);
    const stale = at(-2 * 60 * 60_000);

    const openRunSession = `${prefix}-org-open-run`;
    const idleSession = `${prefix}-org-idle`;
    const busySession = `${prefix}-org-busy`;
    const personalSession = `${prefix}-personal-busy`;
    const staleIdleSession = `${prefix}-stale-idle`;
    const staleBusySession = `${prefix}-stale-busy`;
    const terminalRunSession = `${prefix}-terminal-run`;
    const childSession = `${prefix}-child`;
    const nonCloudSession = `${prefix}-non-cloud`;
    const otherUserSession = `${prefix}-other-user`;
    const otherOrgSession = `${prefix}-other-org`;

    await insertCloudSessionAndRun({
      cloudAgentSessionId: `${prefix}-cloud-open-run`,
      messageId: `${prefix}-msg-open`,
      status: 'accepted',
      terminalAt: null,
      createdAt: at(-4 * 60 * 60_000),
    });
    await insertCliSession(user.id, {
      sessionId: openRunSession,
      cloudAgentSessionId: `${prefix}-cloud-open-run`,
      organizationId: org.id,
      status: 'busy',
      lastActivityAt: stale,
      statusUpdatedAt: stale,
      createdAt: at(-4 * 60 * 60_000),
    });

    await insertCliSession(user.id, {
      sessionId: idleSession,
      cloudAgentSessionId: `${prefix}-cloud-idle`,
      organizationId: org.id,
      status: 'idle',
      statusUpdatedAt: recent,
      lastActivityAt: stale,
      createdAt: at(-3 * 60 * 60_000),
    });

    await insertCliSession(user.id, {
      sessionId: busySession,
      cloudAgentSessionId: `${prefix}-cloud-busy`,
      organizationId: org.id,
      status: 'busy',
      lastActivityAt: recent,
      statusUpdatedAt: stale,
      createdAt: at(-2 * 60 * 60_000),
    });

    await insertCliSession(user.id, {
      sessionId: personalSession,
      cloudAgentSessionId: `${prefix}-cloud-personal`,
      organizationId: null,
      status: 'busy',
      lastActivityAt: recent,
      statusUpdatedAt: stale,
      createdAt: at(-1 * 60 * 60_000),
    });

    await insertCliSession(user.id, {
      sessionId: staleIdleSession,
      cloudAgentSessionId: `${prefix}-cloud-stale-idle`,
      status: 'idle',
      statusUpdatedAt: stale,
      lastActivityAt: stale,
      createdAt: at(-10 * 60_000),
    });

    await insertCliSession(user.id, {
      sessionId: staleBusySession,
      cloudAgentSessionId: `${prefix}-cloud-stale-busy`,
      status: 'busy',
      lastActivityAt: stale,
      statusUpdatedAt: stale,
      createdAt: at(-9 * 60_000),
    });

    await insertCloudSessionAndRun({
      cloudAgentSessionId: `${prefix}-cloud-terminal-run`,
      messageId: `${prefix}-msg-terminal`,
      status: 'completed',
      terminalAt: at(-1 * 60 * 60_000),
      createdAt: at(-8 * 60_000),
    });
    await insertCliSession(user.id, {
      sessionId: terminalRunSession,
      cloudAgentSessionId: `${prefix}-cloud-terminal-run`,
      status: 'busy',
      lastActivityAt: stale,
      statusUpdatedAt: stale,
      createdAt: at(-8 * 60_000),
    });

    await insertCliSession(user.id, {
      sessionId: childSession,
      cloudAgentSessionId: `${prefix}-cloud-child`,
      parentSessionId: personalSession,
      status: 'busy',
      lastActivityAt: recent,
      createdAt: at(-7 * 60_000),
    });

    await insertCliSession(user.id, {
      sessionId: nonCloudSession,
      cloudAgentSessionId: null,
      status: 'busy',
      lastActivityAt: recent,
      createdAt: at(-6 * 60_000),
    });

    await insertCliSession(otherUser.id, {
      sessionId: otherUserSession,
      cloudAgentSessionId: `${prefix}-cloud-other-user`,
      status: 'busy',
      lastActivityAt: recent,
      createdAt: at(-5 * 60_000),
    });

    await insertCliSession(user.id, {
      sessionId: otherOrgSession,
      cloudAgentSessionId: `${prefix}-cloud-other-org`,
      organizationId: otherOrg.id,
      status: 'busy',
      lastActivityAt: recent,
      createdAt: at(-4 * 60_000),
    });

    const idsFor = async (organizationId: string | null | undefined) =>
      (await cloudCandidateQuery({ userId: user.id, organizationId })).map(row => row.session_id);

    expect(await idsFor(null)).toEqual([personalSession]);
    expect(await idsFor(org.id)).toEqual([busySession, idleSession, openRunSession]);
    expect(await idsFor(undefined)).toEqual([
      personalSession,
      busySession,
      idleSession,
      openRunSession,
    ]);
  });

  it('keeps the candidate scan bounded when stale cloud history dwarfs the live rows', async () => {
    const prefix = `it-${crypto.randomUUID()}`;
    const user = await insertTestUser();
    trackCleanup(prefix, [user.id], []);

    const now = Date.now();
    const at = (offsetMs: number) => new Date(now + offsetMs).toISOString();

    await db.execute(sql`
      INSERT INTO cli_sessions_v2 (
        session_id, kilo_user_id, version, cloud_agent_session_id, status,
        status_updated_at, last_activity_at, created_at, updated_at
      )
      SELECT
        ${`${prefix}-stale-`} || g,
        ${user.id},
        0,
        ${`${prefix}-cloud-stale-`} || g,
        'busy',
        now() - interval '3 hours',
        now() - interval '2 hours',
        now() - (g || ' seconds')::interval,
        now() - (g || ' seconds')::interval
      FROM generate_series(1, 20000) AS g
    `);

    await insertCliSession(user.id, {
      sessionId: `${prefix}-live-recency`,
      cloudAgentSessionId: `${prefix}-cloud-live-recency`,
      status: 'busy',
      lastActivityAt: at(-5 * 60_000),
      statusUpdatedAt: at(-2 * 60 * 60_000),
      createdAt: at(-2 * 24 * 60 * 60_000),
    });

    await insertCloudSessionAndRun({
      cloudAgentSessionId: `${prefix}-cloud-live-open`,
      messageId: `${prefix}-msg-live-open`,
      status: 'accepted',
      terminalAt: null,
      createdAt: at(-3 * 24 * 60 * 60_000),
    });
    await insertCliSession(user.id, {
      sessionId: `${prefix}-live-open`,
      cloudAgentSessionId: `${prefix}-cloud-live-open`,
      status: 'busy',
      lastActivityAt: at(-2 * 60 * 60_000),
      statusUpdatedAt: at(-3 * 60 * 60_000),
      createdAt: at(-3 * 24 * 60 * 60_000),
    });

    await db.execute(sql`ANALYZE cli_sessions_v2`);
    await db.execute(sql`ANALYZE cloud_agent_session_runs`);

    const compiled = cloudCandidateQuery({ userId: user.id, organizationId: null }).toSQL();
    const { rows } = await pool.query<{ 'QUERY PLAN': unknown }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${compiled.sql}`,
      compiled.params
    );
    const plan = parsePlan(rows);
    const nodes = collectPlanNodes(plan);
    const sessionScans = nodes.filter(node => node['Relation Name'] === 'cli_sessions_v2');
    const scanned = sessionScans.reduce(
      (total, node) =>
        total +
        ((node['Actual Rows'] ?? 0) +
          (node['Rows Removed by Filter'] ?? 0) +
          (node['Rows Removed by Index Recheck'] ?? 0)) *
          (node['Actual Loops'] ?? 1),
      0
    );

    expect(scanned).toBeLessThanOrEqual(200);
    expect(
      nodes.some(node => node['Index Name'] === 'IDX_cli_sessions_v2_user_cloud_agent_live_recency')
    ).toBe(true);
    expect(plan).toBeDefined();

    // A caller with zero cloud sessions must not scan other tenants' open runs.
    const emptyUser = await insertTestUser();
    trackCleanup(`${prefix}-empty`, [emptyUser.id], []);
    const emptyCompiled = cloudCandidateQuery({
      userId: emptyUser.id,
      organizationId: null,
    }).toSQL();
    const { rows: emptyRows } = await pool.query<{ 'QUERY PLAN': unknown }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${emptyCompiled.sql}`,
      emptyCompiled.params
    );
    const emptyNodes = collectPlanNodes(parsePlan(emptyRows));
    const openRunScanRows = emptyNodes
      .filter(node => node['Relation Name'] === 'cloud_agent_session_runs')
      .reduce(
        (total, node) =>
          total +
          ((node['Actual Rows'] ?? 0) +
            (node['Rows Removed by Filter'] ?? 0) +
            (node['Rows Removed by Index Recheck'] ?? 0)) *
            (node['Actual Loops'] ?? 1),
        0
      );
    expect(openRunScanRows).toBe(0);
  });
});
