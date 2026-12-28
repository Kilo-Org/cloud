import { afterEach, describe, expect, it } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { cloudCandidateQuery } from './active-sessions-list';

type PlanNode = {
  'Node Type'?: string;
  'Parent Relationship'?: string;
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
  cloudAgentWorktreeId?: string | null;
  gitUrl?: string | null;
  gitBranch?: string | null;
  prUrl?: string | null;
  prNumber?: number | null;
  prLinkVerifiedAt?: string | null;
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
      parent_session_id, cloud_agent_worktree_id, git_url, git_branch,
      pr_url, pr_number, pr_link_verified_at,
      status, status_updated_at, last_activity_at, created_at, updated_at
    ) VALUES (
      ${session.sessionId}, ${userId}, ${version}, ${session.cloudAgentSessionId ?? null},
      ${session.organizationId ?? null}, ${session.parentSessionId ?? null},
      ${session.cloudAgentWorktreeId ?? null}, ${session.gitUrl ?? null}, ${session.gitBranch ?? null},
      ${session.prUrl ?? null}, ${session.prNumber ?? null}, ${session.prLinkVerifiedAt ?? null},
      ${session.status ?? null},
      ${session.statusUpdatedAt ?? null}, ${session.lastActivityAt ?? null}, ${session.createdAt},
      ${session.createdAt}
    )
  `);
}

async function insertWorktree(input: {
  worktreeId: string;
  userId: string;
  organizationId?: string | null;
  gitUrl: string;
  gitBranch: string;
  deletionStartedAt?: string | null;
}): Promise<void> {
  await db.execute(sql`
    INSERT INTO cloud_agent_worktrees (
      worktree_id, kilo_user_id, organization_id, git_url, git_branch, deletion_started_at
    ) VALUES (
      ${input.worktreeId}, ${input.userId}, ${input.organizationId ?? null},
      ${input.gitUrl}, ${input.gitBranch}, ${input.deletionStartedAt ?? null}
    )
  `);
}

async function insertPullRequest(input: {
  gitUrl: string;
  gitBranch: string;
  ownedByUserId?: string | null;
  ownedByOrganizationId?: string | null;
  prNumber: number;
  prState?: string;
}): Promise<void> {
  const prUrl = `${input.gitUrl}/pull/${input.prNumber}`;
  await db.execute(sql`
    INSERT INTO github_branch_pull_requests (
      git_url, git_branch, owned_by_organization_id, owned_by_user_id,
      pr_url, pr_number, pr_state, pr_title, pr_last_synced_at
    ) VALUES (
      ${input.gitUrl}, ${input.gitBranch},
      ${input.ownedByOrganizationId ?? null}, ${input.ownedByUserId ?? null},
      ${prUrl}, ${input.prNumber}, ${input.prState ?? 'open'}, ${`PR ${input.prNumber}`}, now()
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
    await db.execute(sql`DELETE FROM cloud_agent_worktrees WHERE kilo_user_id IN (${userList})`);
    await db.execute(
      sql`DELETE FROM github_branch_pull_requests WHERE owned_by_user_id IN (${userList})`
    );
    await db.execute(sql`DELETE FROM organization_memberships WHERE kilo_user_id IN (${userList})`);
    if (orgIds.length > 0) {
      const orgList = sql.join(
        orgIds.map(id => sql`${id}`),
        sql`, `
      );
      await db.execute(
        sql`DELETE FROM github_branch_pull_requests WHERE owned_by_organization_id IN (${orgList})`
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

  it('joins the worktree once with the tenant predicate matching the scope', async () => {
    const prefix = `it-${crypto.randomUUID()}`;
    const user = await insertTestUser();
    const org = await createTestOrganization(`${prefix}-org`, user.id, 0);
    trackCleanup(prefix, [user.id], [org.id]);

    const now = new Date().toISOString();
    const gitUrl = `https://github.com/acme/${prefix}`;
    const personalWorktree = `${prefix}-wt-personal`;
    const orgWorktree = `${prefix}-wt-org`;
    await insertWorktree({
      worktreeId: personalWorktree,
      userId: user.id,
      gitUrl,
      gitBranch: 'personal-branch',
    });
    await insertWorktree({
      worktreeId: orgWorktree,
      userId: user.id,
      organizationId: org.id,
      gitUrl,
      gitBranch: 'org-branch',
    });
    await insertPullRequest({
      gitUrl,
      gitBranch: 'personal-branch',
      ownedByUserId: user.id,
      prNumber: 11,
    });
    await insertPullRequest({
      gitUrl,
      gitBranch: 'org-branch',
      ownedByOrganizationId: org.id,
      prNumber: 31,
    });
    await insertCliSession(user.id, {
      sessionId: `${prefix}-personal`,
      cloudAgentSessionId: `${prefix}-cloud-personal`,
      organizationId: null,
      cloudAgentWorktreeId: personalWorktree,
      gitUrl,
      gitBranch: 'personal-branch',
      status: 'busy',
      lastActivityAt: now,
      createdAt: now,
    });
    await insertCliSession(user.id, {
      sessionId: `${prefix}-org`,
      cloudAgentSessionId: `${prefix}-cloud-org`,
      organizationId: org.id,
      cloudAgentWorktreeId: orgWorktree,
      gitUrl,
      gitBranch: 'org-branch',
      status: 'busy',
      lastActivityAt: now,
      createdAt: now,
    });
    await db.execute(sql`ANALYZE cli_sessions_v2`);
    await db.execute(sql`ANALYZE cloud_agent_worktrees`);
    await db.execute(sql`ANALYZE github_branch_pull_requests`);

    const explain = async (compiled: { sql: string; params: unknown[] }) => {
      const { rows } = await pool.query<{ 'QUERY PLAN': unknown }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${compiled.sql}`,
        compiled.params
      );
      return parsePlan(rows);
    };

    const personalCompiled = cloudCandidateQuery({
      userId: user.id,
      organizationId: null,
    }).toSQL();
    expect(personalCompiled.sql).toMatch(/left join "cloud_agent_worktrees"/i);
    expect(personalCompiled.sql).not.toMatch(/from\s+"cloud_agent_worktrees"/i);
    expect(personalCompiled.sql).toContain('"github_branch_pull_requests"."owned_by_user_id"');
    expect(personalCompiled.sql).not.toContain(
      '"github_branch_pull_requests"."owned_by_organization_id"'
    );

    const orgCompiled = cloudCandidateQuery({
      userId: user.id,
      organizationId: org.id,
    }).toSQL();
    expect(orgCompiled.sql).toMatch(/left join "cloud_agent_worktrees"/i);
    expect(orgCompiled.sql).not.toMatch(/from\s+"cloud_agent_worktrees"/i);
    expect(orgCompiled.sql).toContain('"github_branch_pull_requests"."owned_by_organization_id"');
    expect(orgCompiled.sql).not.toContain('"github_branch_pull_requests"."owned_by_user_id"');

    for (const compiled of [personalCompiled, orgCompiled]) {
      const nodes = collectPlanNodes(await explain(compiled));
      const worktreeNodes = nodes.filter(node => node['Relation Name'] === 'cloud_agent_worktrees');
      expect(worktreeNodes).toHaveLength(1);
      expect(
        worktreeNodes.filter(
          node =>
            node['Parent Relationship'] === 'InitPlan' || node['Parent Relationship'] === 'SubPlan'
        )
      ).toEqual([]);
    }
  });

  it('resolves workspace and verified-link pull requests identically across scopes', async () => {
    const prefix = `it-${crypto.randomUUID()}`;
    const user = await insertTestUser();
    const org = await createTestOrganization(`${prefix}-org`, user.id, 0);
    trackCleanup(prefix, [user.id], [org.id]);

    const now = new Date().toISOString();
    const gitUrl = `https://github.com/acme/${prefix}`;
    const personalLiveWorktree = `${prefix}-wt-personal-live`;
    const personalDeletedWorktree = `${prefix}-wt-personal-deleted`;
    const orgLiveWorktree = `${prefix}-wt-org-live`;

    await insertWorktree({
      worktreeId: personalLiveWorktree,
      userId: user.id,
      gitUrl,
      gitBranch: 'personal-live',
    });
    await insertWorktree({
      worktreeId: personalDeletedWorktree,
      userId: user.id,
      gitUrl,
      gitBranch: 'personal-deleted',
      deletionStartedAt: now,
    });
    await insertWorktree({
      worktreeId: orgLiveWorktree,
      userId: user.id,
      organizationId: org.id,
      gitUrl,
      gitBranch: 'org-live',
    });

    // Personal tenant rows, plus an organization decoy on the same branch.
    await insertPullRequest({
      gitUrl,
      gitBranch: 'personal-live',
      ownedByUserId: user.id,
      prNumber: 11,
    });
    await insertPullRequest({
      gitUrl,
      gitBranch: 'personal-live',
      ownedByOrganizationId: org.id,
      prNumber: 99,
    });
    await insertPullRequest({
      gitUrl,
      gitBranch: 'personal-deleted',
      ownedByUserId: user.id,
      prNumber: 12,
    });
    await insertPullRequest({
      gitUrl,
      gitBranch: 'link-13',
      ownedByUserId: user.id,
      prNumber: 13,
    });
    await insertPullRequest({
      gitUrl,
      gitBranch: 'link-14',
      ownedByUserId: user.id,
      prNumber: 14,
    });

    // Organization tenant rows, plus a personal decoy on the same branch.
    await insertPullRequest({
      gitUrl,
      gitBranch: 'org-live',
      ownedByOrganizationId: org.id,
      prNumber: 31,
    });
    await insertPullRequest({
      gitUrl,
      gitBranch: 'org-live',
      ownedByUserId: user.id,
      prNumber: 98,
    });
    await insertPullRequest({
      gitUrl,
      gitBranch: 'link-30',
      ownedByOrganizationId: org.id,
      prNumber: 30,
    });
    await insertPullRequest({
      gitUrl,
      gitBranch: 'link-32',
      ownedByOrganizationId: org.id,
      prNumber: 32,
    });

    const personalLive = `${prefix}-personal-live`;
    const personalDeleted = `${prefix}-personal-deleted`;
    const personalUnverified = `${prefix}-personal-unverified`;
    const orgLive = `${prefix}-org-live`;
    const orgLinkOnly = `${prefix}-org-link-only`;

    await insertCliSession(user.id, {
      sessionId: personalLive,
      cloudAgentSessionId: `${prefix}-cloud-personal-live`,
      organizationId: null,
      cloudAgentWorktreeId: personalLiveWorktree,
      gitUrl,
      gitBranch: 'personal-live',
      status: 'busy',
      lastActivityAt: now,
      createdAt: now,
    });
    await insertCliSession(user.id, {
      sessionId: personalDeleted,
      cloudAgentSessionId: `${prefix}-cloud-personal-deleted`,
      organizationId: null,
      cloudAgentWorktreeId: personalDeletedWorktree,
      gitUrl,
      gitBranch: 'personal-deleted',
      prUrl: `${gitUrl}/pull/13`,
      prNumber: 13,
      prLinkVerifiedAt: now,
      status: 'busy',
      lastActivityAt: now,
      createdAt: now,
    });
    await insertCliSession(user.id, {
      sessionId: personalUnverified,
      cloudAgentSessionId: `${prefix}-cloud-personal-unverified`,
      organizationId: null,
      gitUrl,
      prUrl: `${gitUrl}/pull/14`,
      prNumber: 14,
      prLinkVerifiedAt: null,
      status: 'busy',
      lastActivityAt: now,
      createdAt: now,
    });
    await insertCliSession(user.id, {
      sessionId: orgLive,
      cloudAgentSessionId: `${prefix}-cloud-org-live`,
      organizationId: org.id,
      cloudAgentWorktreeId: orgLiveWorktree,
      gitUrl,
      gitBranch: 'org-live',
      prUrl: `${gitUrl}/pull/30`,
      prNumber: 30,
      prLinkVerifiedAt: now,
      status: 'busy',
      lastActivityAt: now,
      createdAt: now,
    });
    await insertCliSession(user.id, {
      sessionId: orgLinkOnly,
      cloudAgentSessionId: `${prefix}-cloud-org-link-only`,
      organizationId: org.id,
      gitUrl,
      prUrl: `${gitUrl}/pull/32`,
      prNumber: 32,
      prLinkVerifiedAt: now,
      status: 'busy',
      lastActivityAt: now,
      createdAt: now,
    });

    type PrSummary = {
      pr_number: number | null;
      pr_url: string | null;
      pr_from_workspace: boolean | null;
    };
    const summariesFor = async (organizationId: string | null | undefined) => {
      const rows = await cloudCandidateQuery({ userId: user.id, organizationId });
      return new Map<string, PrSummary>(
        rows.map(row => [
          row.session_id,
          {
            pr_number: row.pr_number,
            pr_url: row.pr_url,
            pr_from_workspace: row.pr_from_workspace,
          },
        ])
      );
    };

    const expectPersonal = (summaries: Map<string, PrSummary>) => {
      expect(summaries.get(personalLive)).toEqual({
        pr_number: 11,
        pr_url: `${gitUrl}/pull/11`,
        pr_from_workspace: true,
      });
      expect(summaries.get(personalDeleted)).toEqual({
        pr_number: 13,
        pr_url: `${gitUrl}/pull/13`,
        pr_from_workspace: false,
      });
      expect(summaries.get(personalUnverified)).toEqual({
        pr_number: null,
        pr_url: null,
        pr_from_workspace: null,
      });
    };
    const expectOrg = (summaries: Map<string, PrSummary>) => {
      expect(summaries.get(orgLive)).toEqual({
        pr_number: 31,
        pr_url: `${gitUrl}/pull/31`,
        pr_from_workspace: true,
      });
      expect(summaries.get(orgLinkOnly)).toEqual({
        pr_number: 32,
        pr_url: `${gitUrl}/pull/32`,
        pr_from_workspace: false,
      });
    };

    const personal = await summariesFor(null);
    expectPersonal(personal);
    expect(personal.has(orgLive)).toBe(false);

    const organization = await summariesFor(org.id);
    expectOrg(organization);
    expect(organization.has(personalLive)).toBe(false);

    const unfiltered = await summariesFor(undefined);
    expectPersonal(unfiltered);
    expectOrg(unfiltered);
  });
});
