import { createCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { db, Pool, pool } from '@kilocode/web-shared/lib/drizzle';
import {
  cli_sessions_v2,
  cloud_agent_session_runs,
  cloud_agent_sessions,
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { User } from '@kilocode/db/schema';
import {
  CLOUD_AGENT_CONNECTION_ID,
  activeSessionsRouter,
  resolveActiveSessionStatus,
} from './active-sessions-router';
import { resolveCloudCandidateStatus } from '@/lib/active-sessions-list';

jest.mock('@kilocode/web-shared/lib/config.server', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@kilocode/web-shared/lib/config.server'
  );
  return {
    ...actual,
    SESSION_INGEST_WORKER_URL: 'https://test-ingest.example.com',
  };
});

let regularUser: User;

function mockWorkerSessions(sessions: Array<Record<string, unknown>>): jest.SpyInstance {
  return jest.spyOn(global, 'fetch').mockImplementation(() =>
    Promise.resolve(
      new Response(JSON.stringify({ sessions }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )
  );
}

function mockWorkerFailure(): jest.SpyInstance {
  return jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(new Response('upstream failed', { status: 502 }));
}

function minutesAgoIso(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

const PREFIX = `asr-cloud-${Date.now()}`;
let seq = 0;

function nextId(label: string): string {
  return `${PREFIX}-${label}-${seq++}`;
}

type SeedRun = {
  terminalAt: string | null;
  status?: 'queued' | 'accepted' | 'completed' | 'failed' | 'interrupted';
  queuedAt?: string;
};

type SeedCloudArgs = {
  sessionId: string;
  cloudAgentSessionId: string;
  kiloUserId: string;
  organizationId?: string | null;
  parentSessionId?: string | null;
  status?: string | null;
  statusUpdatedAt?: string | null;
  title?: string | null;
  gitUrl?: string | null;
  gitBranch?: string | null;
  lastActivityAt?: string | null;
  createdOnPlatform?: string;
  createdAt?: string;
  /** null = no run row; object = insert one run */
  run?: {
    terminalAt: string | null;
    status?: 'queued' | 'accepted' | 'completed' | 'failed' | 'interrupted';
  } | null;
  /** Multiple run rows for the session; takes precedence over `run`. */
  runs?: SeedRun[];
};

const seededCloudAgentIds: string[] = [];
const seededSessionIds: string[] = [];

async function seedCloudSession(args: SeedCloudArgs): Promise<void> {
  const createdAt = args.createdAt ?? new Date().toISOString();
  await db.insert(cloud_agent_sessions).values({
    cloud_agent_session_id: args.cloudAgentSessionId,
    kilo_session_id: args.sessionId,
    initial_message_id: `${args.cloudAgentSessionId}-init`,
    created_at: createdAt,
  });
  seededCloudAgentIds.push(args.cloudAgentSessionId);

  await db.insert(cli_sessions_v2).values({
    session_id: args.sessionId,
    kilo_user_id: args.kiloUserId,
    cloud_agent_session_id: args.cloudAgentSessionId,
    parent_session_id: args.parentSessionId ?? null,
    organization_id: args.organizationId === undefined ? null : args.organizationId,
    status: args.status ?? null,
    status_updated_at: args.statusUpdatedAt ?? null,
    title: args.title ?? null,
    git_url: args.gitUrl ?? null,
    git_branch: args.gitBranch ?? null,
    last_activity_at: args.lastActivityAt ?? null,
    created_on_platform: args.createdOnPlatform ?? 'cloud-agent-web',
    created_at: createdAt,
  });
  seededSessionIds.push(args.sessionId);

  if (args.runs !== undefined && args.runs.length > 0) {
    await db.insert(cloud_agent_session_runs).values(
      args.runs.map((run, index) => ({
        cloud_agent_session_id: args.cloudAgentSessionId,
        message_id: `${args.cloudAgentSessionId}-msg-${index}`,
        status: run.status ?? (run.terminalAt ? 'completed' : 'accepted'),
        queued_at: run.queuedAt ?? createdAt,
        terminal_at: run.terminalAt,
      }))
    );
  } else if (args.run !== null && args.run !== undefined) {
    const queuedAt = createdAt;
    await db.insert(cloud_agent_session_runs).values({
      cloud_agent_session_id: args.cloudAgentSessionId,
      message_id: `${args.cloudAgentSessionId}-msg`,
      status: args.run.status ?? (args.run.terminalAt ? 'completed' : 'accepted'),
      queued_at: queuedAt,
      terminal_at: args.run.terminalAt,
    });
  }
}

type CapturedPoolQuery = { text: string; params: unknown[] };

function capturePoolQueries() {
  const queries: CapturedPoolQuery[] = [];
  const original = Pool.prototype.query;
  const spy = jest.spyOn(Pool.prototype, 'query').mockImplementation(function (
    this: unknown,
    ...args: unknown[]
  ) {
    const [config, values] = args;
    let text = '';
    let params: unknown[] = [];
    if (typeof config === 'string') {
      text = config;
      if (Array.isArray(values)) params = values;
    } else {
      const queryConfig = config as { text?: string; values?: unknown[] } | undefined;
      text = queryConfig?.text ?? '';
      params = Array.isArray(values) ? values : (queryConfig?.values ?? []);
    }
    queries.push({ text, params });
    return (original as unknown as (...a: unknown[]) => unknown).apply(this, args);
  } as unknown as typeof Pool.prototype.query);
  return { queries, restore: () => spy.mockRestore() };
}

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
};

async function explainNodes(query: CapturedPoolQuery): Promise<PlanNode[]> {
  const result = await pool.query({
    text: `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${query.text}`,
    values: query.params,
  });
  const raw = (result.rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN'];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const root = (parsed as [{ Plan: PlanNode }])[0].Plan;
  const nodes: PlanNode[] = [];
  const visit = (node: PlanNode) => {
    nodes.push(node);
    node.Plans?.forEach(visit);
  };
  visit(root);
  return nodes;
}

async function cleanupSeeds(): Promise<void> {
  if (seededSessionIds.length > 0) {
    await db
      .delete(cli_sessions_v2)
      .where(inArray(cli_sessions_v2.session_id, [...seededSessionIds]));
    seededSessionIds.length = 0;
  }
  if (seededCloudAgentIds.length > 0) {
    await db
      .delete(cloud_agent_sessions)
      .where(inArray(cloud_agent_sessions.cloud_agent_session_id, [...seededCloudAgentIds]));
    seededCloudAgentIds.length = 0;
  }
}

describe('active-sessions-router.list cloud merge', () => {
  beforeAll(async () => {
    regularUser = await insertTestUser({
      google_user_email: 'active-sessions-cloud-merge@example.com',
      google_user_name: 'Active Sessions Cloud Merge',
      is_admin: false,
    });
  });

  let fetchSpy: jest.SpyInstance;

  afterEach(async () => {
    fetchSpy?.mockRestore();
    await cleanupSeeds();
  });

  it('flag absent: live cloud rows in DB are not returned (regression guard)', async () => {
    const sessionId = nextId('flag-off');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'busy',
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerSessions([
      {
        id: 'ses_heartbeat_only',
        status: 'busy',
        title: 'cli',
        connectionId: 'conn-1',
      },
    ]);

    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list();

    expect(result.sessions.map(s => s.id)).toEqual(['ses_heartbeat_only']);
    expect(result.sessions.every(s => s.connectionId !== CLOUD_AGENT_CONNECTION_ID)).toBe(true);
  });

  it('flag on + non-terminal run → cloud row included', async () => {
    const sessionId = nextId('running');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'busy',
      title: 'Cloud running',
      gitUrl: 'https://github.com/kilo/cloud',
      gitBranch: 'feat',
      lastActivityAt: '2026-07-15 12:00:00+00',
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerSessions([]);

    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions).toHaveLength(1);
    const row = result.sessions[0]!;
    expect(row).toMatchObject({
      id: sessionId,
      status: 'busy',
      title: 'Cloud running',
      connectionId: CLOUD_AGENT_CONNECTION_ID,
      gitUrl: 'https://github.com/kilo/cloud',
      gitBranch: 'feat',
      lastActivityAt: '2026-07-15 12:00:00+00',
      organizationId: null,
      createdOnPlatform: 'cloud-agent-web',
    });
    expect(row).not.toHaveProperty('capabilities');
    expect(row).not.toHaveProperty('platform');
  });

  it('flag on + terminal run + fresh idle → included', async () => {
    const sessionId = nextId('warm-idle');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'idle',
      statusUpdatedAt: minutesAgoIso(5),
      title: 'Warm idle',
      run: { terminalAt: minutesAgoIso(5), status: 'completed' },
    });

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions.map(s => s.id)).toEqual([sessionId]);
    expect(result.sessions[0]?.status).toBe('idle');
  });

  it('flag on + open run + stored idle → reported busy (run-open wins)', async () => {
    // The stored status syncs asynchronously and reads `idle` while the agent
    // works. The open run is the repo's proof the session is working, so the
    // row must report busy — never the stale idle.
    const sessionId = nextId('run-open-idle');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'idle',
      title: 'Working, status not yet synced',
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions.map(s => s.id)).toEqual([sessionId]);
    expect(result.sessions[0]?.status).toBe('busy');
  });

  it('mixed run histories: one open-run lookup preserves membership, multiplicity and status', async () => {
    const multipleOpenId = nextId('multi-open');
    const nullTerminalNonQueuedId = nextId('null-terminal-completed');
    const freshIdleTerminalAcceptedId = nextId('fresh-idle-terminal-accepted');
    const staleIdleTerminalAcceptedId = nextId('stale-idle-terminal-accepted');

    await seedCloudSession({
      sessionId: multipleOpenId,
      cloudAgentSessionId: nextId('cas'),
      kiloUserId: regularUser.id,
      status: 'idle',
      statusUpdatedAt: minutesAgoIso(30),
      lastActivityAt: minutesAgoIso(30),
      createdAt: minutesAgoIso(1),
      runs: [
        { status: 'completed', queuedAt: minutesAgoIso(3), terminalAt: minutesAgoIso(2) },
        { status: 'accepted', queuedAt: minutesAgoIso(10), terminalAt: null },
        { status: 'completed', queuedAt: minutesAgoIso(11), terminalAt: null },
      ],
    });
    await seedCloudSession({
      sessionId: nullTerminalNonQueuedId,
      cloudAgentSessionId: nextId('cas'),
      kiloUserId: regularUser.id,
      status: 'idle',
      statusUpdatedAt: minutesAgoIso(30),
      lastActivityAt: minutesAgoIso(30),
      createdAt: minutesAgoIso(2),
      runs: [{ status: 'completed', queuedAt: minutesAgoIso(4), terminalAt: null }],
    });
    await seedCloudSession({
      sessionId: freshIdleTerminalAcceptedId,
      cloudAgentSessionId: nextId('cas'),
      kiloUserId: regularUser.id,
      status: 'idle',
      statusUpdatedAt: minutesAgoIso(5),
      lastActivityAt: minutesAgoIso(30),
      createdAt: minutesAgoIso(3),
      runs: [{ status: 'accepted', queuedAt: minutesAgoIso(25), terminalAt: minutesAgoIso(20) }],
    });
    await seedCloudSession({
      sessionId: staleIdleTerminalAcceptedId,
      cloudAgentSessionId: nextId('cas'),
      kiloUserId: regularUser.id,
      status: 'idle',
      statusUpdatedAt: minutesAgoIso(20),
      lastActivityAt: minutesAgoIso(30),
      createdAt: minutesAgoIso(4),
      runs: [{ status: 'accepted', queuedAt: minutesAgoIso(25), terminalAt: minutesAgoIso(20) }],
    });

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions).toHaveLength(3);
    expect(result.sessions.map(session => session.id)).toEqual([
      multipleOpenId,
      nullTerminalNonQueuedId,
      freshIdleTerminalAcceptedId,
    ]);
    expect(result.sessions.map(session => session.status)).toEqual(['busy', 'busy', 'idle']);
  });

  it('executes one bounded run-table lookup on an analyzed mixed-history fixture', async () => {
    const eligibleOuterSessions = 15;
    for (let i = 0; i < 12; i++) {
      await seedCloudSession({
        sessionId: nextId(`plan-stale-${i}`),
        cloudAgentSessionId: nextId('cas'),
        kiloUserId: regularUser.id,
        status: 'idle',
        statusUpdatedAt: minutesAgoIso(60),
        lastActivityAt: minutesAgoIso(60),
        createdAt: minutesAgoIso(60 + i),
        runs: Array.from({ length: 200 }, (_value, runIndex) => ({
          status: 'completed' as const,
          queuedAt: minutesAgoIso(120 + runIndex),
          terminalAt: minutesAgoIso(119 + runIndex),
        })),
      });
    }
    const liveOpenId = nextId('plan-live-open');
    const multiOpenId = nextId('plan-multi-open');
    const freshIdleId = nextId('plan-fresh-idle');
    await seedCloudSession({
      sessionId: liveOpenId,
      cloudAgentSessionId: nextId('cas'),
      kiloUserId: regularUser.id,
      status: 'idle',
      statusUpdatedAt: minutesAgoIso(60),
      lastActivityAt: minutesAgoIso(60),
      createdAt: minutesAgoIso(1),
      runs: [
        ...Array.from({ length: 5 }, (_value, runIndex) => ({
          status: 'completed' as const,
          queuedAt: minutesAgoIso(100 + runIndex),
          terminalAt: minutesAgoIso(99 + runIndex),
        })),
        { status: 'accepted' as const, queuedAt: minutesAgoIso(10), terminalAt: null },
      ],
    });
    await seedCloudSession({
      sessionId: multiOpenId,
      cloudAgentSessionId: nextId('cas'),
      kiloUserId: regularUser.id,
      status: 'idle',
      statusUpdatedAt: minutesAgoIso(60),
      lastActivityAt: minutesAgoIso(60),
      createdAt: minutesAgoIso(2),
      runs: [
        { status: 'completed' as const, queuedAt: minutesAgoIso(4), terminalAt: minutesAgoIso(3) },
        { status: 'accepted' as const, queuedAt: minutesAgoIso(12), terminalAt: null },
        { status: 'accepted' as const, queuedAt: minutesAgoIso(13), terminalAt: null },
      ],
    });
    await seedCloudSession({
      sessionId: freshIdleId,
      cloudAgentSessionId: nextId('cas'),
      kiloUserId: regularUser.id,
      status: 'idle',
      statusUpdatedAt: minutesAgoIso(5),
      lastActivityAt: minutesAgoIso(60),
      createdAt: minutesAgoIso(3),
      runs: [
        { status: 'accepted' as const, queuedAt: minutesAgoIso(30), terminalAt: minutesAgoIso(25) },
      ],
    });

    await db.execute(sql.raw('ANALYZE cli_sessions_v2'));
    await db.execute(sql.raw('ANALYZE cloud_agent_session_runs'));

    fetchSpy = mockWorkerSessions([]);
    const capture = capturePoolQueries();
    let resolvedIds: string[] = [];
    let resolvedStatuses: string[] = [];
    try {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });
      resolvedIds = result.sessions.map(session => session.id);
      resolvedStatuses = result.sessions.map(session => session.status);
    } finally {
      capture.restore();
    }

    expect(resolvedIds).toEqual([liveOpenId, multiOpenId, freshIdleId]);
    expect(resolvedStatuses).toEqual(['busy', 'busy', 'idle']);

    const candidateQuery = capture.queries.find(
      query =>
        query.text.includes('from "cli_sessions_v2"') &&
        query.text.includes('"cloud_agent_session_runs"')
    );
    expect(candidateQuery).toBeDefined();

    const nodes = await explainNodes(candidateQuery!);
    const runNodes = nodes.filter(node => node['Relation Name'] === 'cloud_agent_session_runs');
    expect(runNodes).toHaveLength(1);
    const runNode = runNodes[0]!;
    expect(runNode['Actual Loops'] ?? 0).toBeLessThanOrEqual(eligibleOuterSessions);
    expect(runNode['Rows Removed by Filter'] ?? 0).toBe(0);
  });

  it('flag on + terminal run + stale idle → excluded', async () => {
    const sessionId = nextId('stale-idle');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'idle',
      statusUpdatedAt: minutesAgoIso(20),
      run: { terminalAt: minutesAgoIso(20), status: 'completed' },
    });

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions).toEqual([]);
  });

  it('flag on + busy turn with no run row + fresh activity → included', async () => {
    // A session between message turns — or one whose current turn wrote no run
    // row — keeps a non-idle status with no open run, so neither the open-run
    // nor the warm-idle proof applies while the agent is demonstrably working.
    // Recorded session activity is the only proof of life; without it the tray
    // dropped the row until the session went idle, which made it appear only
    // "temporarily when finished".
    const sessionId = nextId('busy-activity');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'busy',
      statusUpdatedAt: minutesAgoIso(30),
      lastActivityAt: minutesAgoIso(1),
      title: 'Working without a run row',
      run: null,
    });

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions.map(s => s.id)).toEqual([sessionId]);
    expect(result.sessions[0]).toMatchObject({
      status: 'busy',
      connectionId: CLOUD_AGENT_CONNECTION_ID,
      title: 'Working without a run row',
    });
  });

  it('flag on + attention status with no run row + fresh activity → included as attention', async () => {
    // A session waiting on the user is the one case the tray must never hide:
    // the fleet badge and the needs-input notification read this set.
    const sessionId = nextId('question-activity');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'question',
      statusUpdatedAt: minutesAgoIso(20),
      lastActivityAt: minutesAgoIso(2),
      run: null,
    });

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions.map(s => s.id)).toEqual([sessionId]);
    expect(result.sessions[0]?.status).toBe('question');
  });

  it('flag on + busy status with no run row + stale activity → excluded', async () => {
    // The recency window keeps abandoned `busy` rows (a runner that died
    // without writing a terminal run) out of the tray.
    const sessionId = nextId('stale-busy');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'busy',
      statusUpdatedAt: minutesAgoIso(40),
      lastActivityAt: minutesAgoIso(30),
      run: null,
    });

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions).toEqual([]);
  });

  it('excludes child cloud rows (parent_session_id set)', async () => {
    const parentId = nextId('parent');
    const parentCas = nextId('cas-p');
    const childId = nextId('child');
    const childCas = nextId('cas-c');

    await seedCloudSession({
      sessionId: parentId,
      cloudAgentSessionId: parentCas,
      kiloUserId: regularUser.id,
      status: 'busy',
      run: { terminalAt: null },
    });
    await seedCloudSession({
      sessionId: childId,
      cloudAgentSessionId: childCas,
      kiloUserId: regularUser.id,
      parentSessionId: parentId,
      status: 'busy',
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions.map(s => s.id)).toEqual([parentId]);
  });

  it('dedupes: heartbeat id wins over cloud candidate (worker connectionId kept)', async () => {
    const sessionId = nextId('adopted');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'idle',
      title: 'db title',
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerSessions([
      {
        id: sessionId,
        status: 'busy',
        title: 'wire title',
        connectionId: 'conn-real-cli',
        gitUrl: 'https://github.com/wire/repo',
        gitBranch: 'wire-branch',
      },
    ]);

    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      id: sessionId,
      connectionId: 'conn-real-cli',
      status: 'busy',
      gitUrl: 'https://github.com/wire/repo',
      gitBranch: 'wire-branch',
    });
  });

  it('org contexts: personal / org / unfiltered see the right cloud rows', async () => {
    const organization = await createTestOrganization('Cloud Merge Org Context', regularUser.id, 0);
    const personalId = nextId('org-personal');
    const orgId = nextId('org-org');
    const personalCas = nextId('cas-p');
    const orgCas = nextId('cas-o');

    await seedCloudSession({
      sessionId: personalId,
      cloudAgentSessionId: personalCas,
      kiloUserId: regularUser.id,
      organizationId: null,
      status: 'busy',
      createdAt: minutesAgoIso(1),
      run: { terminalAt: null },
    });
    await seedCloudSession({
      sessionId: orgId,
      cloudAgentSessionId: orgCas,
      kiloUserId: regularUser.id,
      organizationId: organization.id,
      status: 'busy',
      createdAt: minutesAgoIso(2),
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);

    const personal = await caller.activeSessions.list({
      includeCloudAgentSessions: true,
      organizationId: null,
    });
    expect(personal.sessions.map(s => s.id)).toEqual([personalId]);
    expect(personal.sessions[0]).toHaveProperty('organizationId', null);

    const orgOnly = await caller.activeSessions.list({
      includeCloudAgentSessions: true,
      organizationId: organization.id,
    });
    expect(orgOnly.sessions.map(s => s.id)).toEqual([orgId]);
    expect(orgOnly.sessions[0]).toHaveProperty('organizationId', organization.id);

    const unfiltered = await caller.activeSessions.list({ includeCloudAgentSessions: true });
    expect(unfiltered.sessions.map(s => s.id).sort()).toEqual([personalId, orgId].sort());
  });

  it('unfiltered list filters cloud rows from an SSO-required organization by caller SSO proof', async () => {
    const ssoOrganization = await createTestOrganization(
      `Cloud SSO Filter ${PREFIX}`,
      regularUser.id,
      0
    );
    await db.insert(organization_sso_domains).values({
      organization_id: ssoOrganization.id,
      domain: `cloud-sso-${PREFIX}.example`,
    });
    const personalId = nextId('sso-personal');
    const orgId = nextId('sso-org');
    await seedCloudSession({
      sessionId: personalId,
      cloudAgentSessionId: nextId('cas'),
      kiloUserId: regularUser.id,
      organizationId: null,
      status: 'busy',
      createdAt: minutesAgoIso(1),
      run: { terminalAt: null },
    });
    await seedCloudSession({
      sessionId: orgId,
      cloudAgentSessionId: nextId('cas'),
      kiloUserId: regularUser.id,
      organizationId: ssoOrganization.id,
      status: 'busy',
      createdAt: minutesAgoIso(2),
      run: { terminalAt: null },
    });

    try {
      fetchSpy = mockWorkerSessions([]);
      const nonSsoCaller = await createCallerForUser(regularUser.id);
      const nonSso = await nonSsoCaller.activeSessions.list({
        includeCloudAgentSessions: true,
      });
      expect(nonSso.sessions.map(session => session.id)).toEqual([personalId]);

      const ssoCaller = activeSessionsRouter.createCaller({
        user: regularUser,
        browserSso: { ssoOrganizationId: ssoOrganization.id },
      });
      const sso = await ssoCaller.list({ includeCloudAgentSessions: true });
      expect(sso.sessions.map(session => session.id).sort()).toEqual([personalId, orgId].sort());
    } finally {
      await db
        .delete(organization_sso_domains)
        .where(eq(organization_sso_domains.organization_id, ssoOrganization.id));
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, ssoOrganization.id));
      await db.delete(organizations).where(eq(organizations.id, ssoOrganization.id));
    }
  });

  it('unfiltered list keeps only cloud rows of organizations the caller can still access', async () => {
    const kept = await createTestOrganization(`Cloud Access Kept ${PREFIX}`, regularUser.id, 0);
    const removed = await createTestOrganization(
      `Cloud Access Removed ${PREFIX}`,
      regularUser.id,
      0
    );
    const deleted = await createTestOrganization(
      `Cloud Access Deleted ${PREFIX}`,
      regularUser.id,
      0
    );

    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, removed.id),
          eq(organization_memberships.kilo_user_id, regularUser.id)
        )
      );
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, deleted.id));

    const keptId = nextId('access-kept');
    const removedId = nextId('access-removed');
    const deletedId = nextId('access-deleted');
    for (const [sessionId, organizationId] of [
      [keptId, kept.id],
      [removedId, removed.id],
      [deletedId, deleted.id],
    ] as const) {
      await seedCloudSession({
        sessionId,
        cloudAgentSessionId: nextId('cas'),
        kiloUserId: regularUser.id,
        organizationId,
        status: 'busy',
        createdAt: minutesAgoIso(3),
        run: { terminalAt: null },
      });
    }

    try {
      fetchSpy = mockWorkerSessions([]);
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

      expect(result.sessions.map(session => session.id)).toEqual([keptId]);
    } finally {
      await db
        .update(organizations)
        .set({ deleted_at: null })
        .where(eq(organizations.id, deleted.id));
      await db
        .delete(organization_memberships)
        .where(
          inArray(organization_memberships.organization_id, [kept.id, removed.id, deleted.id])
        );
      await db
        .delete(organizations)
        .where(inArray(organizations.id, [kept.id, removed.id, deleted.id]));
    }
  });

  it('NULL-org cloud row always emits organizationId: null', async () => {
    const sessionId = nextId('null-org');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      organizationId: null,
      status: 'busy',
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({
      includeCloudAgentSessions: true,
      organizationId: null,
    });

    expect(result.sessions).toHaveLength(1);
    expect(Object.prototype.hasOwnProperty.call(result.sessions[0], 'organizationId')).toBe(true);
    expect(result.sessions[0]?.organizationId).toBeNull();
  });

  it('heartbeat enrichment keeps wire git fields when DB differs; cloud takes DB git', async () => {
    const hbId = nextId('hb-git');
    const cloudId = nextId('cloud-git');
    const casId = nextId('cas');

    await db.insert(cli_sessions_v2).values({
      session_id: hbId,
      kilo_user_id: regularUser.id,
      created_on_platform: 'cli',
      git_url: 'https://github.com/db/different',
      git_branch: 'db-branch',
    });
    seededSessionIds.push(hbId);

    await seedCloudSession({
      sessionId: cloudId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'busy',
      gitUrl: 'https://github.com/cloud/repo',
      gitBranch: 'cloud-branch',
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerSessions([
      {
        id: hbId,
        status: 'busy',
        title: 'hb',
        connectionId: 'conn-hb',
        gitUrl: 'https://github.com/wire/repo',
        gitBranch: 'wire-branch',
      },
    ]);

    try {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });
      const byId = new Map(result.sessions.map(s => [s.id, s]));

      expect(byId.get(hbId)).toMatchObject({
        gitUrl: 'https://github.com/wire/repo',
        gitBranch: 'wire-branch',
      });
      expect(byId.get(cloudId)).toMatchObject({
        gitUrl: 'https://github.com/cloud/repo',
        gitBranch: 'cloud-branch',
      });
    } finally {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, hbId));
      seededSessionIds.splice(seededSessionIds.indexOf(hbId), 1);
    }
  });

  it('lastActivityAt passthrough on both row kinds; key omitted when NULL', async () => {
    const hbId = nextId('hb-act');
    const cloudWith = nextId('cloud-act');
    const cloudNull = nextId('cloud-null-act');
    const casWith = nextId('cas-w');
    const casNull = nextId('cas-n');
    const activity = '2026-07-20 08:00:00+00';

    await db.insert(cli_sessions_v2).values({
      session_id: hbId,
      kilo_user_id: regularUser.id,
      created_on_platform: 'cli',
      last_activity_at: activity,
    });
    seededSessionIds.push(hbId);

    await seedCloudSession({
      sessionId: cloudWith,
      cloudAgentSessionId: casWith,
      kiloUserId: regularUser.id,
      status: 'busy',
      lastActivityAt: activity,
      createdAt: minutesAgoIso(1),
      run: { terminalAt: null },
    });
    await seedCloudSession({
      sessionId: cloudNull,
      cloudAgentSessionId: casNull,
      kiloUserId: regularUser.id,
      status: 'busy',
      lastActivityAt: null,
      createdAt: minutesAgoIso(2),
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerSessions([{ id: hbId, status: 'busy', title: 'hb', connectionId: 'c1' }]);

    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });
    const byId = new Map(result.sessions.map(s => [s.id, s]));

    expect(byId.get(hbId)?.lastActivityAt).toBe(activity);
    expect(byId.get(cloudWith)?.lastActivityAt).toBe(activity);
    expect(byId.get(cloudNull)).not.toHaveProperty('lastActivityAt');
  });

  it('NULL title maps to empty string; NULL status with an open run reads busy', async () => {
    const sessionId = nextId('null-fields');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: null,
      title: null,
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions[0]).toMatchObject({ status: 'busy', title: '' });
  });

  it('cloud rows are not run through resolveActiveSessionStatus', async () => {
    // Stored status is "question"; without a live wire status the cloud path
    // must emit the raw DB value, not the overlay helper's opinion.
    const sessionId = nextId('no-overlay');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'question',
      run: { terminalAt: null },
    });

    // Sanity: the overlay would keep "question" over a live "busy", but for
    // cloud there is no live input — we assert the raw stored value only.
    expect(resolveActiveSessionStatus('busy', 'question')).toBe('question');

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions[0]?.status).toBe('question');
  });

  it('worker fetch failure + flag on → a user with live rows still gets them', async () => {
    // The merged answer is what decides: with a live cloud row the read is
    // complete enough to return, so the tray keeps the row the DB can prove.
    const sessionId = nextId('worker-fail');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'busy',
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerFailure();
    const caller = await createCallerForUser(regularUser.id);

    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });
    expect(result.sessions.map(s => s.id)).toEqual([sessionId]);
  });

  it('worker fetch failure + flag on → nothing provable reads as a retryable failure', async () => {
    // An unreadable worker answers "no live rows", which the wire cannot tell
    // from a user with nothing running and the app would report a live CLI
    // session as gone across a worker restart. Fail the answer instead.
    fetchSpy = mockWorkerFailure();
    const caller = await createCallerForUser(regularUser.id);

    await expect(
      caller.activeSessions.list({ includeCloudAgentSessions: true })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('worker fetch failure without the cloud flag is reported as unavailable', async () => {
    fetchSpy = mockWorkerFailure();
    const caller = await createCallerForUser(regularUser.id);

    await expect(caller.activeSessions.list({})).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  it('flag on + no heartbeat ids → cloud-only response (no empty inArray)', async () => {
    const sessionId = nextId('cloud-only');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'busy',
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerSessions([]);
    const selectSpy = jest.spyOn(db, 'select');

    try {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

      expect(result.sessions.map(s => s.id)).toEqual([sessionId]);
      // Exactly one select (cloud candidates) — enrichment skipped when ids empty.
      expect(selectSpy).toHaveBeenCalledTimes(1);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('enrichment fails + cloud healthy → unfiltered still gets cloud rows', async () => {
    const hbId = nextId('hb-enrich-fail');
    const cloudId = nextId('cloud-ok');
    const casId = nextId('cas');

    await seedCloudSession({
      sessionId: cloudId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'busy',
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerSessions([{ id: hbId, status: 'busy', title: 'hb', connectionId: 'c1' }]);

    // First select = enrichment (inArray on heartbeat ids); fail it.
    // Second select = cloud candidates; pass through.
    const originalSelect = db.select.bind(db);
    let selectCount = 0;
    const selectSpy = jest.spyOn(db, 'select').mockImplementation((fields?: unknown) => {
      selectCount += 1;
      if (selectCount === 1) {
        throw new Error('synthetic enrichment failure');
      }
      return Reflect.apply(originalSelect, db, fields === undefined ? [] : [fields]);
    });

    try {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

      const ids = result.sessions.map(s => s.id).sort();
      expect(ids).toEqual([cloudId, hbId].sort());
      // Heartbeat unenriched (no organizationId enrichment path — passthrough).
      const hb = result.sessions.find(s => s.id === hbId)!;
      expect(hb.connectionId).toBe('c1');
      expect(hb).not.toHaveProperty('createdOnPlatform');
      const cloud = result.sessions.find(s => s.id === cloudId)!;
      expect(cloud.connectionId).toBe(CLOUD_AGENT_CONNECTION_ID);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('cloud fails + enrichment healthy → unfiltered keeps heartbeat; filtered throws', async () => {
    const hbId = nextId('hb-ok');
    await db.insert(cli_sessions_v2).values({
      session_id: hbId,
      kilo_user_id: regularUser.id,
      created_on_platform: 'cli',
      title: 'enriched',
    });
    seededSessionIds.push(hbId);

    fetchSpy = mockWorkerSessions([
      { id: hbId, status: 'busy', title: 'wire', connectionId: 'c1' },
    ]);

    const originalSelect = db.select.bind(db);
    const caller = await createCallerForUser(regularUser.id);

    // Unfiltered: enrichment succeeds (1st select), cloud fails (2nd).
    let selectCount = 0;
    const unfilteredSpy = jest.spyOn(db, 'select').mockImplementation((fields?: unknown) => {
      selectCount += 1;
      if (selectCount === 2) {
        throw new Error('synthetic cloud query failure');
      }
      return Reflect.apply(originalSelect, db, fields === undefined ? [] : [fields]);
    });
    try {
      const unfiltered = await caller.activeSessions.list({ includeCloudAgentSessions: true });
      expect(unfiltered.sessions).toHaveLength(1);
      expect(unfiltered.sessions[0]).toMatchObject({
        id: hbId,
        title: 'enriched',
        connectionId: 'c1',
      });
    } finally {
      unfilteredSpy.mockRestore();
    }

    // Filtered personal: enrichment ok, cloud fails → TRPCError.
    selectCount = 0;
    const filteredSpy = jest.spyOn(db, 'select').mockImplementation((fields?: unknown) => {
      selectCount += 1;
      if (selectCount === 2) {
        throw new Error('synthetic cloud query failure filtered');
      }
      return Reflect.apply(originalSelect, db, fields === undefined ? [] : [fields]);
    });
    try {
      await expect(
        caller.activeSessions.list({
          includeCloudAgentSessions: true,
          organizationId: null,
        })
      ).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to resolve the organization context for active sessions',
      });
    } finally {
      filteredSpy.mockRestore();
    }
  });

  it('appends cloud rows after heartbeat rows (no server re-sort)', async () => {
    const hbId = nextId('hb-order');
    const cloudId = nextId('cloud-order');
    const casId = nextId('cas');

    // Cloud created more recently than a typical heartbeat would imply —
    // still must appear after heartbeat rows.
    await seedCloudSession({
      sessionId: cloudId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'busy',
      createdAt: new Date().toISOString(),
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerSessions([{ id: hbId, status: 'busy', title: 'hb', connectionId: 'c1' }]);

    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions.map(s => s.id)).toEqual([hbId, cloudId]);
  });

  it('enriches totalCostMicrodollars on cloud rows when DB value is present', async () => {
    const sessionId = nextId('cloud-cost');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'busy',
      run: { terminalAt: null },
    });

    // Set total_cost_microdollars after seeding (seed helper doesn't take it).
    await db
      .update(cli_sessions_v2)
      .set({ total_cost_microdollars: 8_500_000 })
      .where(eq(cli_sessions_v2.session_id, sessionId));

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]?.totalCostMicrodollars).toBe(8_500_000);
  });

  it('omits totalCostMicrodollars on cloud rows when DB value is null', async () => {
    const sessionId = nextId('cloud-cost-null');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'busy',
      run: { terminalAt: null },
    });

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).not.toHaveProperty('totalCostMicrodollars');
  });

  it('passes zero totalCostMicrodollars on cloud row wire', async () => {
    const sessionId = nextId('cloud-cost-zero');
    const casId = nextId('cas');
    await seedCloudSession({
      sessionId,
      cloudAgentSessionId: casId,
      kiloUserId: regularUser.id,
      status: 'busy',
      run: { terminalAt: null },
    });

    await db
      .update(cli_sessions_v2)
      .set({ total_cost_microdollars: 0 })
      .where(eq(cli_sessions_v2.session_id, sessionId));

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]?.totalCostMicrodollars).toBe(0);
  });

  it('returns all 60 live cloud candidates (no 50-row cap)', async () => {
    // The query must not drop the 60 live agents the tray shows: a
    // `.limit(50)` here hid the 51st+ agent from the tray (the jank report's
    // 100-agent measurement). `CLOUD_AGENT_CANDIDATE_LIMIT` (500) is a backstop
    // far above that set, not a promise about the unbounded open-run branch.
    const oldestSessionId = nextId('cap-oldest');
    for (let i = 0; i < 60; i++) {
      await seedCloudSession({
        sessionId: i === 0 ? oldestSessionId : nextId(`cap-${i}`),
        cloudAgentSessionId: nextId('cas'),
        kiloUserId: regularUser.id,
        status: 'busy',
        statusUpdatedAt: minutesAgoIso(1),
        createdAt: minutesAgoIso(60 - i),
        run: { terminalAt: null },
      });
    }

    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list({ includeCloudAgentSessions: true });

    expect(result.sessions).toHaveLength(60);
    expect(result.sessions.map(s => s.id)).toContain(oldestSessionId);
  });
});

describe('resolveCloudCandidateStatus', () => {
  it('reports a non-attention stored status as busy while the run is open', () => {
    expect(resolveCloudCandidateStatus('idle', true)).toBe('busy');
    expect(resolveCloudCandidateStatus('busy', true)).toBe('busy');
    expect(resolveCloudCandidateStatus('starting', true)).toBe('busy');
  });

  it('reports an unknown or empty stored status as busy while the run is open', () => {
    expect(resolveCloudCandidateStatus(null, true)).toBe('busy');
    expect(resolveCloudCandidateStatus('', true)).toBe('busy');
  });

  it('passes attention statuses through unchanged while the run is open', () => {
    expect(resolveCloudCandidateStatus('question', true)).toBe('question');
    expect(resolveCloudCandidateStatus('permission', true)).toBe('permission');
    expect(resolveCloudCandidateStatus('retry', true)).toBe('retry');
  });

  it('keeps the stored status when no run is open (warm-idle window)', () => {
    expect(resolveCloudCandidateStatus('idle', false)).toBe('idle');
    expect(resolveCloudCandidateStatus(null, false)).toBe('');
  });
});
