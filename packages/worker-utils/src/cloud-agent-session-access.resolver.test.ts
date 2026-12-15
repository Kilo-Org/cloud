import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import {
  cli_session_retirements,
  cli_sessions_v2,
  cloud_agent_worktrees,
  operation_ledgers,
  organizations,
} from '@kilocode/db/schema';

import {
  lookupAdminSessionBinding,
  queryRetiringHostedSession,
  resolveHostedSessionAccess,
  type SessionSyncIdentityReader,
} from './cloud-agent-session-access';

const USER = 'user-1';
const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const KILO = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const CHILD = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
const CLOUD = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_CLOUD = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const WORKTREE = 'worktree_11111111-1111-4111-8111-111111111111';

const summary = (overrides: Record<string, unknown> = {}) => ({
  sessionID: KILO,
  tenant: { type: 'user' as const, id: USER },
  title: 'Chat',
  status: 'idle',
  statusUpdatedAt: null,
  createdAt: 1,
  updatedAt: 2,
  lastActivityAt: 3,
  cloudAgentSessionId: CLOUD,
  createdOnPlatform: 'cloud-agent-web',
  ...overrides,
});

function fakeDb(plan: Map<unknown, unknown[][]>, failures: Map<unknown, Error> = new Map()) {
  const tables = new Map<unknown, unknown[][]>();
  for (const [table, queue] of plan) tables.set(table, [...queue]);
  const selected: string[] = [];
  const whereConditions: Array<{ table: string; condition: unknown }> = [];
  const tableName = (table: unknown): string => {
    for (const [name, value] of Object.entries({
      cli_sessions_v2,
      cloud_agent_worktrees,
      cli_session_retirements,
      operation_ledgers,
      organizations,
    })) {
      if (value === table) return name;
    }
    return 'unknown';
  };
  const db = {
    select: vi.fn(() => {
      let table: unknown;
      let tableKey = 'unknown';
      const chain: {
        from: (value: unknown) => typeof chain;
        leftJoin: () => typeof chain;
        where: (condition: unknown) => typeof chain;
        orderBy: () => typeof chain;
        limit: (count: number) => Promise<unknown[]>;
      } = {
        from: value => {
          table = value;
          tableKey = tableName(value);
          selected.push(tableKey);
          return chain;
        },
        leftJoin: () => chain,
        where: condition => {
          whereConditions.push({ table: tableKey, condition });
          return chain;
        },
        orderBy: () => chain,
        limit: async count => {
          const failure = failures.get(table);
          if (failure !== undefined) throw failure;
          const queue = tables.get(table);
          const rows = queue?.shift() ?? [];
          return rows.slice(0, count);
        },
      };
      return chain;
    }),
  };
  return { db, selected, whereConditions };
}

function readerReturning(...responses: unknown[]) {
  const requests: Array<Parameters<SessionSyncIdentityReader>[0]> = [];
  const readSessionSync: SessionSyncIdentityReader = async input => {
    requests.push(input);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    if (response === undefined) return { ok: false, status: null, code: 'transport_error' };
    if (response !== null && typeof response === 'object' && 'ok' in response) {
      return response as Awaited<ReturnType<SessionSyncIdentityReader>>;
    }
    return { ok: true, value: response as never };
  };
  return { readSessionSync, requests };
}

const live = (overrides: Record<string, unknown> = {}, lineage: unknown = { kind: 'hosted' }) => ({
  outcome: 'live',
  summary: summary(overrides),
  lineage,
});

const legacyRow = (overrides: Record<string, unknown> = {}) => ({
  kiloSessionId: KILO,
  kiloUserId: USER,
  organizationId: null,
  cloudAgentSessionId: null,
  cloudAgentSessionScopeId: null,
  cloudAgentWorktreeId: null,
  parentSessionId: null,
  ...overrides,
});

const manifestRow = (overrides: Record<string, unknown> = {}) => ({
  worktree_id: WORKTREE,
  kilo_user_id: USER,
  organization_id: null,
  deletion_started_at: null,
  session_manifest: [
    { sessionId: KILO, cloudAgentSessionId: CLOUD, createdAt: '2026-01-01T00:00:00.000Z' },
  ],
  ...overrides,
});

describe('resolveHostedSessionAccess', () => {
  it('resolves a personal workspace chat from the manifest and matching Session Sync summary', async () => {
    const plan = new Map<unknown, unknown[][]>([[cloud_agent_worktrees, [[manifestRow()]]]]);
    const { db } = fakeDb(plan);
    const { readSessionSync, requests } = readerReturning(live());

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, kiloSessionId: KILO },
      readSessionSync
    );

    expect(result).toMatchObject({
      status: 'resolved',
      source: 'worktree_manifest',
      identity: {
        kiloSessionId: KILO,
        cloudAgentSessionId: CLOUD,
        tenant: { type: 'user', id: USER },
        lineage: { kind: 'workspace', worktreeId: WORKTREE },
      },
    });
    expect(requests).toEqual([{ userID: USER, sessionID: KILO }]);
  });

  it('resolves an organization workspace chat for a live member', async () => {
    const plan = new Map<unknown, unknown[][]>([
      [cloud_agent_worktrees, [[manifestRow({ organization_id: ORG })]]],
      [organizations, [[{ id: ORG }]]],
    ]);
    const { db } = fakeDb(plan);
    const { readSessionSync, requests } = readerReturning(
      live({ tenant: { type: 'organization', id: ORG } })
    );

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, kiloSessionId: KILO, expectedOrganizationId: ORG },
      readSessionSync
    );

    expect(result).toMatchObject({
      status: 'resolved',
      source: 'worktree_manifest',
      identity: { tenant: { type: 'organization', id: ORG } },
    });
    expect(requests).toEqual([
      { userID: USER, sessionID: KILO, tenant: { type: 'organization', id: ORG } },
    ]);
  });

  it('resolves a standalone session from Session Sync without a workspace', async () => {
    const plan = new Map<unknown, unknown[][]>();
    const { db, selected } = fakeDb(plan);
    const { readSessionSync } = readerReturning(live());

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, cloudAgentSessionId: CLOUD },
      readSessionSync
    );

    expect(result).toMatchObject({
      status: 'resolved',
      source: 'session_sync',
      identity: {
        kiloSessionId: KILO,
        cloudAgentSessionId: CLOUD,
        lineage: { kind: 'standalone' },
      },
    });
    expect(selected).not.toContain('cli_sessions_v2');
  });

  it('resolves a standalone organization session after checking live membership', async () => {
    const plan = new Map<unknown, unknown[][]>([[organizations, [[{ id: ORG }]]]]);
    const { db } = fakeDb(plan);
    const { readSessionSync } = readerReturning(
      live({ tenant: { type: 'organization', id: ORG } })
    );

    const result = await resolveHostedSessionAccess(
      db as never,
      {
        kiloUserId: USER,
        cloudAgentSessionId: CLOUD,
        expectedOrganizationId: ORG,
      },
      readSessionSync
    );

    expect(result).toMatchObject({
      status: 'resolved',
      identity: { tenant: { type: 'organization', id: ORG } },
    });
  });

  it('resolves a verified descendant and rejects an unverified CLI parent claim or another root', async () => {
    const proofVerifier = async () => ({
      ok: true as const,
      lineage: { rootKiloSessionId: KILO, rootCloudAgentSessionId: CLOUD },
    });
    const valid = fakeDb(new Map<unknown, unknown[][]>());
    const validReader = readerReturning(
      live({ sessionID: CHILD, cloudAgentSessionId: null }, { kind: 'unknown' }),
      live()
    );
    await expect(
      resolveHostedSessionAccess(
        valid.db as never,
        { kiloUserId: USER, kiloSessionId: CHILD },
        validReader.readSessionSync,
        { verifyHostedDescendantLineage: proofVerifier }
      )
    ).resolves.toMatchObject({
      status: 'resolved',
      source: 'session_sync',
      identity: {
        kiloSessionId: CHILD,
        cloudAgentSessionId: null,
        cloudAgentSessionScopeId: CLOUD,
        lineage: {
          kind: 'descendant',
          rootKiloSessionId: KILO,
          rootCloudAgentSessionId: CLOUD,
        },
      },
    });
    expect(valid.selected).not.toContain('cli_sessions_v2');

    const scoped = fakeDb(new Map<unknown, unknown[][]>());
    const scopedReader = readerReturning(
      live({ sessionID: CHILD, cloudAgentSessionId: null }, { kind: 'unknown' }),
      live()
    );
    await expect(
      resolveHostedSessionAccess(
        scoped.db as never,
        {
          kiloUserId: USER,
          kiloSessionId: CHILD,
          expectedCloudAgentSessionScopeId: CLOUD,
        },
        scopedReader.readSessionSync,
        { verifyHostedDescendantLineage: proofVerifier }
      )
    ).resolves.toMatchObject({
      status: 'resolved',
      identity: {
        kiloSessionId: CHILD,
        cloudAgentSessionScopeId: CLOUD,
        lineage: {
          kind: 'descendant',
          rootKiloSessionId: KILO,
          rootCloudAgentSessionId: CLOUD,
        },
      },
    });

    const otherRoot = fakeDb(new Map<unknown, unknown[][]>());
    const otherRootReader = readerReturning(
      live({ sessionID: CHILD, cloudAgentSessionId: null }, { kind: 'unknown' })
    );
    await expect(
      resolveHostedSessionAccess(
        otherRoot.db as never,
        {
          kiloUserId: USER,
          kiloSessionId: CHILD,
          expectedCloudAgentSessionScopeId: CLOUD,
        },
        otherRootReader.readSessionSync,
        {
          verifyHostedDescendantLineage: async () => ({
            ok: true as const,
            lineage: {
              rootKiloSessionId: KILO,
              rootCloudAgentSessionId: OTHER_CLOUD,
            },
          }),
        }
      )
    ).resolves.toEqual({ status: 'denied', reason: 'conflict' });

    const cliClaim = fakeDb(new Map<unknown, unknown[][]>());
    const cliClaimReader = readerReturning(
      live({ sessionID: CHILD, cloudAgentSessionId: null }, { kind: 'unknown' })
    );
    await expect(
      resolveHostedSessionAccess(
        cliClaim.db as never,
        {
          kiloUserId: USER,
          kiloSessionId: CHILD,
          expectedCloudAgentSessionScopeId: CLOUD,
        },
        cliClaimReader.readSessionSync,
        {
          verifyHostedDescendantLineage: async () => ({ ok: true as const, lineage: null }),
        }
      )
    ).resolves.toEqual({ status: 'denied', reason: 'conflict' });

    const noVerifier = fakeDb(new Map<unknown, unknown[][]>());
    const noVerifierReader = readerReturning(
      live({ sessionID: CHILD, cloudAgentSessionId: null }, { kind: 'unknown' })
    );
    await expect(
      resolveHostedSessionAccess(
        noVerifier.db as never,
        {
          kiloUserId: USER,
          kiloSessionId: CHILD,
          expectedCloudAgentSessionScopeId: CLOUD,
        },
        noVerifierReader.readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'unknown_lineage' });
  });

  it('denies an unscoped cloud-less record without a verifier and never falls back to legacy', async () => {
    const fake = fakeDb(new Map());
    const { readSessionSync } = readerReturning(
      live({ sessionID: CHILD, cloudAgentSessionId: null }, { kind: 'unknown' })
    );
    await expect(
      resolveHostedSessionAccess(
        fake.db as never,
        { kiloUserId: USER, kiloSessionId: CHILD },
        readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'unknown_lineage' });
    expect(fake.selected).not.toContain('cli_sessions_v2');
  });

  it('resolves a confirmed local CLI cloud-less record only when the verifier reports no hosted lineage', async () => {
    const fake = fakeDb(new Map());
    const { readSessionSync } = readerReturning(
      live({ sessionID: CHILD, cloudAgentSessionId: null }, { kind: 'unknown' })
    );
    await expect(
      resolveHostedSessionAccess(
        fake.db as never,
        { kiloUserId: USER, kiloSessionId: CHILD },
        readSessionSync,
        {
          verifyHostedDescendantLineage: async () => ({ ok: true as const, lineage: null }),
        }
      )
    ).resolves.toMatchObject({
      status: 'resolved',
      source: 'session_sync',
      identity: {
        kiloSessionId: CHILD,
        cloudAgentSessionId: null,
        cloudAgentSessionScopeId: null,
        lineage: { kind: 'local_cli' },
      },
    });
  });

  it('denies a verified descendant when its root is deleted or retiring on scoped and unscoped reads', async () => {
    const proofVerifier = async () => ({
      ok: true as const,
      lineage: { rootKiloSessionId: KILO, rootCloudAgentSessionId: CLOUD },
    });
    for (const query of [
      { kiloUserId: USER, kiloSessionId: CHILD },
      {
        kiloUserId: USER,
        kiloSessionId: CHILD,
        expectedCloudAgentSessionScopeId: CLOUD,
      },
    ]) {
      const deleted = fakeDb(
        new Map<unknown, unknown[][]>([[operation_ledgers, [[], [{ id: 'root-delete' }]]]])
      );
      const deletedReader = readerReturning(
        live({ sessionID: CHILD, cloudAgentSessionId: null }, { kind: 'unknown' }),
        live()
      );
      await expect(
        resolveHostedSessionAccess(deleted.db as never, query, deletedReader.readSessionSync, {
          verifyHostedDescendantLineage: proofVerifier,
        })
      ).resolves.toEqual({ status: 'denied', reason: 'deleted' });

      const retiring = fakeDb(
        new Map<unknown, unknown[][]>([[cli_session_retirements, [[], [{ sessionId: KILO }]]]])
      );
      const retiringReader = readerReturning(
        live({ sessionID: CHILD, cloudAgentSessionId: null }, { kind: 'unknown' }),
        live()
      );
      await expect(
        resolveHostedSessionAccess(retiring.db as never, query, retiringReader.readSessionSync, {
          verifyHostedDescendantLineage: proofVerifier,
        })
      ).resolves.toEqual({ status: 'denied', reason: 'retiring' });

      const deletedRoot = fakeDb(new Map<unknown, unknown[][]>());
      const deletedRootReader = readerReturning(
        live({ sessionID: CHILD, cloudAgentSessionId: null }, { kind: 'unknown' }),
        {
          outcome: 'deleted',
          sessionID: KILO,
          tenant: { type: 'user', id: USER },
          deletedAt: 6,
        }
      );
      await expect(
        resolveHostedSessionAccess(
          deletedRoot.db as never,
          query,
          deletedRootReader.readSessionSync,
          { verifyHostedDescendantLineage: proofVerifier }
        )
      ).resolves.toEqual({ status: 'denied', reason: 'deleted' });
    }
  });

  it('fails closed when both identifiers contradict the manifest, Session Sync or legacy row', async () => {
    const manifestConflict = fakeDb(
      new Map<unknown, unknown[][]>([[cloud_agent_worktrees, [[manifestRow()]]]])
    );
    const manifestReader = readerReturning(live());
    await expect(
      resolveHostedSessionAccess(
        manifestConflict.db as never,
        {
          kiloUserId: USER,
          kiloSessionId: KILO,
          cloudAgentSessionId: OTHER_CLOUD,
        },
        manifestReader.readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'conflict' });
    expect(manifestConflict.selected).not.toContain('cli_sessions_v2');

    const syncConflict = fakeDb(new Map<unknown, unknown[][]>());
    const syncReader = readerReturning(live());
    await expect(
      resolveHostedSessionAccess(
        syncConflict.db as never,
        {
          kiloUserId: USER,
          kiloSessionId: KILO,
          cloudAgentSessionId: OTHER_CLOUD,
        },
        syncReader.readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'conflict' });
    expect(syncReader.requests).toEqual([
      {
        userID: USER,
        sessionID: KILO,
        cloudAgentSessionId: OTHER_CLOUD,
      },
    ]);

    const legacyConflict = fakeDb(
      new Map<unknown, unknown[][]>([
        [cli_sessions_v2, [[legacyRow({ cloudAgentSessionId: CLOUD })]]],
      ])
    );
    const legacyReader = readerReturning({ outcome: 'absent' });
    await expect(
      resolveHostedSessionAccess(
        legacyConflict.db as never,
        {
          kiloUserId: USER,
          kiloSessionId: KILO,
          cloudAgentSessionId: OTHER_CLOUD,
        },
        legacyReader.readSessionSync,
        { legacyHistoricalEvidence: true }
      )
    ).resolves.toEqual({ status: 'denied', reason: 'conflict' });
  });

  it.each([
    [
      'deleted',
      { outcome: 'deleted', sessionID: KILO, tenant: { type: 'user', id: USER }, deletedAt: 5 },
      'deleted',
    ],
    ['wrong tenant', { outcome: 'tenant_mismatch' }, 'wrong_tenant'],
    ['revoked', { outcome: 'revoked' }, 'revoked'],
    ['conflicting', { outcome: 'conflict' }, 'conflict'],
    ['unavailable', { ok: false, status: null, code: 'transport_error' }, 'unavailable'],
  ])('fails closed without reading legacy on %s', async (_label, response, reason) => {
    const { db, selected } = fakeDb(new Map());
    const { readSessionSync } = readerReturning(response);

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, kiloSessionId: KILO },
      readSessionSync
    );

    expect(result).toEqual({ status: 'denied', reason });
    expect(selected).not.toContain('cli_sessions_v2');
  });

  it('fails closed when Session Sync throws or returns a contract failure', async () => {
    const { db, selected } = fakeDb(new Map());
    const { readSessionSync } = readerReturning(new Error('offline'));
    await expect(
      resolveHostedSessionAccess(
        db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'unavailable' });
    expect(selected).not.toContain('cli_sessions_v2');
  });

  it('fails closed on a conflicting workspace manifest and summary pairing', async () => {
    const plan = new Map<unknown, unknown[][]>([[cloud_agent_worktrees, [[manifestRow()]]]]);
    const { db } = fakeDb(plan);
    const { readSessionSync } = readerReturning(live({ cloudAgentSessionId: OTHER_CLOUD }));

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, kiloSessionId: KILO },
      readSessionSync
    );

    expect(result).toEqual({ status: 'denied', reason: 'conflict' });
  });

  it('fails closed on a deleting workspace or a retirement ledger row', async () => {
    const deleting = fakeDb(
      new Map<unknown, unknown[][]>([
        [cloud_agent_worktrees, [[], [manifestRow({ deletion_started_at: '2026-01-01' })]]],
      ])
    );
    const { readSessionSync } = readerReturning({ outcome: 'absent' });
    await expect(
      resolveHostedSessionAccess(
        deleting.db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'retiring' });
    expect(deleting.selected).not.toContain('cli_sessions_v2');

    const retired = fakeDb(
      new Map<unknown, unknown[][]>([[cli_session_retirements, [[{ sessionId: KILO }]]]])
    );
    await expect(
      resolveHostedSessionAccess(
        retired.db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'retiring' });
    expect(retired.selected).not.toContain('cli_sessions_v2');
  });

  it('denies a revoked organization membership without legacy fallback', async () => {
    const { db, selected } = fakeDb(new Map());
    const { readSessionSync } = readerReturning(
      live({ tenant: { type: 'organization', id: ORG } })
    );

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, cloudAgentSessionId: CLOUD },
      readSessionSync
    );

    expect(result).toEqual({ status: 'denied', reason: 'revoked' });
    expect(selected).not.toContain('cli_sessions_v2');
  });

  it('allows a confirmed local CLI legacy row after an unknown Session Sync result', async () => {
    const plan = new Map<unknown, unknown[][]>([
      [cli_sessions_v2, [[legacyRow()]]],
      [cli_session_retirements, [[]]],
    ]);
    const { db } = fakeDb(plan);
    const { readSessionSync } = readerReturning({ outcome: 'absent' });

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, kiloSessionId: KILO },
      readSessionSync
    );

    expect(result).toEqual({
      status: 'fallback',
      basis: 'confirmed_local_cli',
      source: 'cli_sessions_v2',
      session: { kiloSessionId: KILO, organizationId: null, cloudAgentSessionScopeId: null },
    });
  });

  it('requires independent historical evidence for an unknown hosted legacy row', async () => {
    const plan = () =>
      new Map<unknown, unknown[][]>([
        [cli_sessions_v2, [[legacyRow({ cloudAgentSessionId: CLOUD })]]],
        [cli_session_retirements, [[]]],
      ]);
    const { readSessionSync } = readerReturning({ outcome: 'absent' }, { outcome: 'absent' });

    const withoutEvidence = fakeDb(plan());
    await expect(
      resolveHostedSessionAccess(
        withoutEvidence.db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'unknown_without_historical_evidence' });

    const withEvidence = fakeDb(plan());
    await expect(
      resolveHostedSessionAccess(
        withEvidence.db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync,
        { legacyHistoricalEvidence: true }
      )
    ).resolves.toMatchObject({
      status: 'fallback',
      basis: 'confirmed_historical',
      source: 'cli_sessions_v2',
    });
  });

  it('fails closed when a matching legacy session is retired or belongs to another creator', async () => {
    const retired = fakeDb(
      new Map<unknown, unknown[][]>([
        [cli_sessions_v2, [[legacyRow({ cloudAgentSessionId: CLOUD })]]],
        [cli_session_retirements, [[{ sessionId: KILO }]]],
      ])
    );
    const { readSessionSync } = readerReturning({ outcome: 'absent' });
    await expect(
      resolveHostedSessionAccess(
        retired.db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync,
        { legacyHistoricalEvidence: true }
      )
    ).resolves.toEqual({ status: 'denied', reason: 'retiring' });

    const foreign = fakeDb(new Map<unknown, unknown[][]>());
    const foreignReader = readerReturning({ outcome: 'absent' });
    await expect(
      resolveHostedSessionAccess(
        foreign.db as never,
        { kiloUserId: USER, kiloSessionId: 'ses_cccccccccccccccccccccccccc' },
        foreignReader.readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'unknown_without_historical_evidence' });
    expect(foreign.selected).toContain('cli_sessions_v2');
  });

  it('treats a mismatched summary tenant as wrong tenant', async () => {
    const { db } = fakeDb(new Map());
    const { readSessionSync } = readerReturning(
      live({ tenant: { type: 'organization', id: ORG } })
    );

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, cloudAgentSessionId: CLOUD, expectedOrganizationId: OTHER_ORG },
      readSessionSync
    );

    expect(result).toEqual({ status: 'denied', reason: 'wrong_tenant' });
  });

  it('fails closed when Session Sync is unavailable even for a manifest chat with historical evidence', async () => {
    const plan = new Map<unknown, unknown[][]>([[cloud_agent_worktrees, [[manifestRow()]]]]);
    const { db, selected } = fakeDb(plan);
    const { readSessionSync } = readerReturning({ ok: false, status: 503, code: 'http_error' });

    await expect(
      resolveHostedSessionAccess(
        db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync,
        { legacyHistoricalEvidence: true }
      )
    ).resolves.toEqual({ status: 'denied', reason: 'unavailable' });
    expect(selected).not.toContain('cli_sessions_v2');
  });

  it('denies a live index entry when a committed hosted delete record exists by either identifier', async () => {
    for (const query of [
      { kiloUserId: USER, kiloSessionId: KILO },
      { kiloUserId: USER, cloudAgentSessionId: CLOUD },
    ]) {
      const fake = fakeDb(
        new Map<unknown, unknown[][]>([[operation_ledgers, [[{ id: 'ledger-1' }]]]])
      );
      const { readSessionSync, requests } = readerReturning(live());
      await expect(
        resolveHostedSessionAccess(fake.db as never, query, readSessionSync)
      ).resolves.toEqual({ status: 'denied', reason: 'deleted' });
      expect(requests).toEqual([]);
      expect(fake.selected).not.toContain('cli_sessions_v2');
      const dialect = new PgDialect();
      const ledgerSql = fake.whereConditions
        .filter(entry => entry.table === 'operation_ledgers')
        .map(entry => dialect.sqlToQuery(entry.condition as never));
      expect(ledgerSql.length).toBeGreaterThan(0);
      expect(ledgerSql.map(entry => entry.sql).join(' ')).toContain(
        '"operation_ledgers"."kilo_user_id" ='
      );
      expect(ledgerSql.flatMap(entry => entry.params)).toContain(USER);
    }
  });

  it('checks the canonical Kilo session retirement after a runtime-id lookup by creator and session', async () => {
    const fake = fakeDb(
      new Map<unknown, unknown[][]>([[cli_session_retirements, [[{ sessionId: KILO }]]]])
    );
    const { readSessionSync } = readerReturning(live());
    await expect(
      resolveHostedSessionAccess(
        fake.db as never,
        { kiloUserId: USER, cloudAgentSessionId: CLOUD },
        readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'retiring' });

    const dialect = new PgDialect();
    const clauses = fake.whereConditions
      .filter(entry => entry.table === 'cli_session_retirements')
      .map(entry => dialect.sqlToQuery(entry.condition as never));
    expect(clauses.length).toBeGreaterThan(0);
    const sqlText = clauses.map(clause => clause.sql).join(' ');
    expect(sqlText).toContain('"cli_session_retirements"."kilo_user_id" =');
    expect(sqlText).toContain('"cli_session_retirements"."session_id" =');
    expect(clauses.flatMap(clause => clause.params)).toEqual(expect.arrayContaining([USER, KILO]));
  });

  it('authorizes an exact-match legacy row for a manifest chat when Session Sync reports absence and evidence is supplied', async () => {
    const plan = () =>
      new Map<unknown, unknown[][]>([
        [cloud_agent_worktrees, [[manifestRow()]]],
        [cli_sessions_v2, [[legacyRow({ cloudAgentSessionId: CLOUD })]]],
      ]);
    const { readSessionSync } = readerReturning({ outcome: 'absent' }, { outcome: 'absent' });

    const withoutEvidence = fakeDb(plan());
    await expect(
      resolveHostedSessionAccess(
        withoutEvidence.db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync
      )
    ).resolves.toMatchObject({
      status: 'resolved',
      source: 'worktree_manifest',
      identity: { kiloSessionId: KILO, cloudAgentSessionId: CLOUD },
    });
    expect(withoutEvidence.selected).not.toContain('cli_sessions_v2');

    const withEvidence = fakeDb(plan());
    await expect(
      resolveHostedSessionAccess(
        withEvidence.db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync,
        { legacyHistoricalEvidence: true }
      )
    ).resolves.toMatchObject({
      status: 'resolved',
      source: 'worktree_manifest',
      legacyFallbackBasis: 'confirmed_historical',
      identity: { kiloSessionId: KILO, cloudAgentSessionId: CLOUD },
    });
  });

  it('logs a countable privacy-safe event when a legacy candidate or retirement lookup fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const legacyFailure = fakeDb(
      new Map(),
      new Map([[cli_sessions_v2, new Error(`secret failure for ${USER} ${KILO}`)]])
    );
    await expect(
      resolveHostedSessionAccess(
        legacyFailure.db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readerReturning({ outcome: 'absent' }).readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'unavailable' });
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0]?.[0]);
    expect(JSON.parse(logged)).toEqual({
      event: 'hosted_session_access_resolution_failed',
      step: 'legacy_candidate',
      reason: 'lookup_failed',
    });
    expect(logged).not.toContain(USER);
    expect(logged).not.toContain(KILO);
    expect(logged).not.toContain('secret');

    warn.mockClear();
    const retirementFailure = fakeDb(
      new Map(),
      new Map([[cli_session_retirements, new Error(`secret failure for ${USER}`)]])
    );
    await expect(
      resolveHostedSessionAccess(
        retirementFailure.db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readerReturning({ outcome: 'absent' }).readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'unavailable' });
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      event: 'hosted_session_access_resolution_failed',
      step: 'retirement',
      reason: 'lookup_failed',
    });
    expect(String(warn.mock.calls[0]?.[0])).not.toContain(USER);
    warn.mockRestore();
  });
});

describe('queryRetiringHostedSession', () => {
  it('reports a retirement row owned by the creator or a deleting workspace that still names the session', async () => {
    const retirement = fakeDb(
      new Map<unknown, unknown[][]>([[cli_session_retirements, [[{ sessionId: KILO }]]]])
    );
    await expect(
      queryRetiringHostedSession(retirement.db as never, {
        kiloUserId: USER,
        kiloSessionId: KILO,
        organizationId: ORG,
      })
    ).resolves.toBe(true);
    const dialect = new PgDialect();
    const retirementQuery = retirement.whereConditions
      .filter(entry => entry.table === 'cli_session_retirements')
      .map(entry => dialect.sqlToQuery(entry.condition as never));
    expect(retirementQuery[0]?.sql).toContain('"cli_session_retirements"."kilo_user_id" =');
    expect(retirementQuery[0]?.sql).toContain('"cli_session_retirements"."session_id" =');

    const workspace = fakeDb(
      new Map<unknown, unknown[][]>([
        [cli_session_retirements, [[]]],
        [cloud_agent_worktrees, [[manifestRow({ deletion_started_at: '2026-01-01' })]]],
      ])
    );
    await expect(
      queryRetiringHostedSession(workspace.db as never, {
        kiloUserId: USER,
        kiloSessionId: KILO,
        organizationId: null,
      })
    ).resolves.toBe(true);
  });
});

const adminRow = (overrides: Record<string, unknown> = {}) => ({
  worktreeId: WORKTREE,
  creatorUserId: USER,
  organizationId: null,
  deletionStartedAt: null,
  deletionCompletedAt: null,
  sessionManifest: [
    { sessionId: KILO, cloudAgentSessionId: CLOUD, createdAt: '2026-01-01T00:00:00.000Z' },
  ],
  ...overrides,
});

describe('lookupAdminSessionBinding', () => {
  it('resolves the creator and tenant from a single session id only', async () => {
    const fake = fakeDb(
      new Map<unknown, unknown[][]>([
        [cloud_agent_worktrees, [[adminRow({ organizationId: ORG })]]],
      ])
    );
    await expect(
      lookupAdminSessionBinding(fake.db as never, { kiloSessionId: KILO })
    ).resolves.toEqual({
      status: 'bound',
      creatorUserId: USER,
      organizationId: ORG,
      worktreeId: WORKTREE,
      kiloSessionId: KILO,
      cloudAgentSessionId: CLOUD,
    });
  });

  it('resolves from the Cloud Agent id and detects a contradictory pair or retiring workspace', async () => {
    const byCloud = fakeDb(
      new Map<unknown, unknown[][]>([[cloud_agent_worktrees, [[adminRow()]]]])
    );
    await expect(
      lookupAdminSessionBinding(byCloud.db as never, { cloudAgentSessionId: CLOUD })
    ).resolves.toMatchObject({ status: 'bound', kiloSessionId: KILO });

    const conflict = fakeDb(
      new Map<unknown, unknown[][]>([[cloud_agent_worktrees, [[adminRow()]]]])
    );
    await expect(
      lookupAdminSessionBinding(conflict.db as never, {
        kiloSessionId: KILO,
        cloudAgentSessionId: OTHER_CLOUD,
      })
    ).resolves.toEqual({ status: 'conflict' });

    const retiring = fakeDb(
      new Map<unknown, unknown[][]>([
        [cloud_agent_worktrees, [[adminRow({ deletionStartedAt: '2026-01-01' })]]],
      ])
    );
    await expect(
      lookupAdminSessionBinding(retiring.db as never, { kiloSessionId: KILO })
    ).resolves.toEqual({ status: 'retiring' });
  });

  it('returns none without a durable binding and conflict for multiple claiming workspaces', async () => {
    const none = fakeDb(new Map());
    await expect(
      lookupAdminSessionBinding(none.db as never, { kiloSessionId: KILO })
    ).resolves.toEqual({ status: 'none' });

    const duplicate = fakeDb(
      new Map<unknown, unknown[][]>([[cloud_agent_worktrees, [[adminRow(), adminRow()]]]])
    );
    await expect(
      lookupAdminSessionBinding(duplicate.db as never, { kiloSessionId: KILO })
    ).resolves.toEqual({ status: 'conflict' });
  });
});
