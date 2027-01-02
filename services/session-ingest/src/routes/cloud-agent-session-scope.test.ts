import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SessionCreationFenceModule from '../services/session-creation-fence';
import type * as LegacyOrganizationSsoModule from '../services/legacy-organization-sso';
import type * as SessionExportModule from '../services/session-export';
import type * as WorkerUtils from '@kilocode/worker-utils';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
}));

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
const connectionInvalidate = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(() => ({ invalidatePersonalRelayLineage: connectionInvalidate })),
}));
vi.mock('../dos/SessionAccessCacheDO', () => ({ getSessionAccessCacheDO: vi.fn() }));
vi.mock('../dos/SessionIngestDO', () => ({
  getSessionIngestDO: vi.fn(() => ({ isRetired: vi.fn(async () => false) })),
}));
vi.mock('../ingest/direct-ingest', () => ({ handleDirectIngestRequest: vi.fn() }));
vi.mock('../services/session-access', () => ({
  resolveAccessibleKiloSession: vi.fn(),
  verifyVerifiedKiloSessionAccess: vi.fn(),
}));
vi.mock('../services/cloud-agent-worktree-scope', async importOriginal => ({
  ...(await importOriginal<typeof CloudAgentWorktreeScopeModule>()),
  resolveScopedChildSession: vi.fn(),
  resolveScopedCreateParent: vi.fn(),
}));
vi.mock('../services/session-export', () => ({ getSessionExport: vi.fn() }));
const legacySso = vi.hoisted(() => ({ checkLegacyOrganizationSso: vi.fn() }));
vi.mock('../services/legacy-organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof LegacyOrganizationSsoModule>()),
  checkLegacyOrganizationSso: legacySso.checkLegacyOrganizationSso,
}));
vi.mock('../services/user-session-admission', () => ({
  canCreateCliSessionForUser: vi.fn(),
}));
vi.mock('../services/session-creation-fence', async importOriginal => ({
  ...(await importOriginal<typeof SessionCreationFenceModule>()),
  readCommittedSessionRetirement: vi.fn(),
}));
vi.mock('../session-events', () => ({
  mapSessionEventRow: vi.fn(row => ({ id: row.session_id, updatedAt: row.updated_at })),
  notifyUserSessionEvent: vi.fn(),
}));

const workerUtils = vi.hoisted(() => ({ hasOrganizationAccess: vi.fn() }));
vi.mock('@kilocode/worker-utils', async importOriginal => ({
  ...(await importOriginal<typeof WorkerUtils>()),
  hasOrganizationAccess: workerUtils.hasOrganizationAccess,
}));

import { getWorkerDb } from '@kilocode/db/client';
import { cli_session_retirements } from '@kilocode/db/schema';
import {
  cloudAgentSessionScopeHeaders,
  cloudAgentSessionScopeV2Headers,
} from '@kilocode/session-ingest-contracts';
import { getSessionAccessCacheDO } from '../dos/SessionAccessCacheDO';
import { getUserConnectionDO } from '../dos/UserConnectionDO';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import { handleDirectIngestRequest } from '../ingest/direct-ingest';
import {
  resolveScopedChildSession,
  resolveScopedCreateParent,
} from '../services/cloud-agent-worktree-scope';
import type * as CloudAgentWorktreeScopeModule from '../services/cloud-agent-worktree-scope';
import { getSessionExport } from '../services/session-export';
import {
  resolveAccessibleKiloSession,
  verifyVerifiedKiloSessionAccess,
} from '../services/session-access';
import { readCommittedSessionRetirement } from '../services/session-creation-fence';
import { canCreateCliSessionForUser } from '../services/user-session-admission';
import { cloudAgentSessionScopeApi } from './cloud-agent-session-scope';

const rootSessionId = 'ses_12345678901234567890123456';
const childSessionId = 'ses_abcdefghijklmnopqrstuvwxyz';
const cloudAgentSessionId = 'cloud-agent-session-1';
const env = { HYPERDRIVE: { connectionString: 'postgres://test' } } as never;

function makeApp(options: { legacyOrganizationId?: string; legacyInteractive?: boolean } = {}) {
  const app = new Hono<{
    Bindings: Record<string, unknown>;
    Variables: {
      user_id: string;
      legacyOrganizationId?: string;
      legacyInteractive?: boolean;
    };
  }>();
  app.use('*', async (c, next) => {
    c.set('user_id', 'usr_test');
    if (options.legacyOrganizationId !== undefined) {
      c.set('legacyOrganizationId', options.legacyOrganizationId);
    }
    if (options.legacyInteractive !== undefined) {
      c.set('legacyInteractive', options.legacyInteractive);
    }
    await next();
  });
  app.route('/', cloudAgentSessionScopeApi);
  return app;
}

function assertionHeaders() {
  return {
    'Content-Type': 'application/json',
    [cloudAgentSessionScopeHeaders.cloudAgentSessionId]: cloudAgentSessionId,
    [cloudAgentSessionScopeHeaders.rootKiloSessionId]: rootSessionId,
    [cloudAgentSessionScopeHeaders.protocolVersion]: '1',
  };
}

function queryOf(condition: SQL) {
  return new PgDialect().sqlToQuery(condition);
}

function persistedRow(overrides: Record<string, unknown> = {}) {
  return {
    session_id: childSessionId,
    kilo_user_id: 'usr_test',
    parent_session_id: rootSessionId,
    organization_id: '11111111-1111-4111-8111-111111111111',
    cloud_agent_session_id: null,
    cloud_agent_session_scope_id: cloudAgentSessionId,
    cloud_agent_worktree_id: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    title: null,
    created_on_platform: 'unknown',
    git_url: null,
    git_branch: null,
    status: null,
    status_updated_at: null,
    ...overrides,
  };
}

function makeDb(
  selectResults: unknown[][],
  insertResult: unknown[],
  updateResult: unknown[] = [],
  options: { afterRetirementRead?: () => void | Promise<void> } = {}
) {
  const updateSets: unknown[] = [];
  const updateConditions: SQL[] = [];
  const forConditions: SQL[] = [];
  const insertedValues: unknown[] = [];
  const selectConditions: SQL[] = [];
  let selectedTable: unknown;

  const select = {
    from: vi.fn((table: unknown) => {
      selectedTable = table;
      return select;
    }),
    where: vi.fn((condition: SQL) => {
      if (selectedTable !== cli_session_retirements) selectConditions.push(condition);
      return select;
    }),
    limit: vi.fn(() => select),
    for: vi.fn(async () => {
      if (selectedTable === cli_session_retirements) {
        await options.afterRetirementRead?.();
        return [];
      }

      const condition = selectConditions.at(-1);
      if (condition) forConditions.push(condition);
      return selectResults.shift() ?? [];
    }),
    then: (resolve: (rows: unknown[]) => unknown) =>
      resolve(selectedTable === cli_session_retirements ? [] : (selectResults.shift() ?? [])),
  };
  const update = {
    set: vi.fn(values => {
      updateSets.push(values);
      return update;
    }),
    where: vi.fn((condition: SQL) => {
      updateConditions.push(condition);
      return update;
    }),
    returning: vi.fn(async () => updateResult),
    then: vi.fn(resolve => resolve(undefined)),
  };
  const insert = {
    values: vi.fn(values => {
      insertedValues.push(values);
      return insert;
    }),
    onConflictDoNothing: vi.fn(() => insert),
    returning: vi.fn(async () => insertResult),
  };
  const tx = {
    execute: vi.fn(),
    select: vi.fn(() => select),
    update: vi.fn(() => update),
    insert: vi.fn(() => insert),
  };
  const db = {
    transaction: vi.fn(async callback => callback(tx)),
    select: vi.fn(() => select),
    update: vi.fn(() => update),
  };
  return { db, tx, insertedValues, updateSets, updateConditions, forConditions, selectConditions };
}

describe('Cloud Agent session scope routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    workerUtils.hasOrganizationAccess.mockResolvedValue(true);
    vi.mocked(canCreateCliSessionForUser).mockResolvedValue(true);
    vi.mocked(getUserConnectionDO).mockReturnValue({
      invalidatePersonalRelayLineage: connectionInvalidate,
    } as never);
    legacySso.checkLegacyOrganizationSso.mockResolvedValue('admitted');
  });

  it('rejects a blocked or missing user before locking the root or inserting a child', async () => {
    const { db, insertedValues } = makeDb([], []);
    vi.mocked(canCreateCliSessionForUser).mockResolvedValueOnce(false);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const putValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated,
    } as never);

    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ sessionId: childSessionId }),
      }),
      env
    );

    expect(response.status).toBe(403);
    expect(insertedValues).toHaveLength(0);
    expect(putValidated).not.toHaveBeenCalled();
    expect(workerUtils.hasOrganizationAccess).not.toHaveBeenCalled();
  });

  it('rejects an incomplete protocol v2 assertion before database access', async () => {
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const headers = assertionHeaders();
    headers[cloudAgentSessionScopeHeaders.protocolVersion] = '2';

    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers,
        body: JSON.stringify({ sessionId: childSessionId }),
      }),
      env
    );

    expect(response.status).toBe(400);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('rejects a late descendant registration when its locked root belongs to a deleting worktree', async () => {
    const { db, insertedValues } = makeDb(
      [
        [
          {
            sessionId: rootSessionId,
            organizationId: null,
            cloudAgentSessionScopeId: cloudAgentSessionId,
            worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
          },
        ],
        [{ started: '2026-08-27 01:00:00+00' }],
      ],
      []
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const putValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated,
    } as never);
    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ sessionId: childSessionId }),
      }),
      env
    );
    expect(response.status).toBe(404);
    expect(insertedValues).toEqual([]);
    expect(putValidated).not.toHaveBeenCalled();
  });

  it.each([undefined, rootSessionId])(
    'creates a new scoped child with untrusted parent %s',
    async parentSessionId => {
      const child = persistedRow();
      const { db, insertedValues, updateSets } = makeDb(
        [
          [
            {
              sessionId: rootSessionId,
              organizationId: child.organization_id,
              cloudAgentSessionScopeId: null,
            },
          ],
        ],
        [child]
      );
      vi.mocked(getWorkerDb).mockReturnValue(db as never);
      const putValidated = vi.fn(async () => undefined);
      vi.mocked(getSessionAccessCacheDO).mockReturnValue({
        getInvalidationEpoch: vi.fn(async () => 3),
        putValidated,
      } as never);

      const response = await makeApp().fetch(
        new Request('http://local/session', {
          method: 'POST',
          headers: assertionHeaders(),
          body: JSON.stringify({ sessionId: childSessionId, parentSessionId }),
        }),
        env
      );

      expect(response.status).toBe(200);
      expect(updateSets).toContainEqual({ cloud_agent_session_scope_id: cloudAgentSessionId });
      expect(insertedValues).toContainEqual(
        expect.objectContaining({
          session_id: childSessionId,
          parent_session_id: rootSessionId,
          cloud_agent_session_scope_id: cloudAgentSessionId,
          cloud_agent_session_id: null,
        })
      );
      expect(putValidated).toHaveBeenCalledWith(
        {
          sessionId: childSessionId,
          organizationId: child.organization_id,
          cloudAgentSessionScopeId: cloudAgentSessionId,
        },
        3
      );
    }
  );

  it.each([
    { organizationId: null, existingOrganizationId: null },
    { organizationId: '11111111-1111-4111-8111-111111111111', existingOrganizationId: null },
    {
      organizationId: '11111111-1111-4111-8111-111111111111',
      existingOrganizationId: '11111111-1111-4111-8111-111111111111',
    },
  ])(
    'adopts a public-sync-first orphan with trusted lineage from $existingOrganizationId into $organizationId',
    async ({ organizationId, existingOrganizationId }) => {
      const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
      const child = persistedRow({
        organization_id: existingOrganizationId,
        parent_session_id: null,
        cloud_agent_session_scope_id: null,
        title: 'Already synced child',
        git_url: 'https://github.com/acme/repo',
        status: 'idle',
      });
      const linked = {
        ...child,
        organization_id: organizationId,
        parent_session_id: rootSessionId,
        cloud_agent_session_scope_id: cloudAgentSessionId,
        cloud_agent_worktree_id: worktreeId,
      };
      const { db, updateSets } = makeDb(
        [
          [
            {
              sessionId: rootSessionId,
              organizationId,
              cloudAgentSessionScopeId: cloudAgentSessionId,
              worktreeId,
            },
          ],
          [],
          [child],
        ],
        [],
        [linked]
      );
      vi.mocked(getWorkerDb).mockReturnValue(db as never);
      const putValidated = vi.fn(async () => undefined);
      vi.mocked(getSessionAccessCacheDO).mockReturnValue({
        getInvalidationEpoch: vi.fn(async () => 4),
        putValidated,
      } as never);

      const response = await makeApp().fetch(
        new Request('http://local/session', {
          method: 'POST',
          headers: {
            ...assertionHeaders(),
            [cloudAgentSessionScopeHeaders.trustedLineage]: '1',
          },
          body: JSON.stringify({ sessionId: childSessionId, parentSessionId: rootSessionId }),
        }),
        env
      );

      expect(response.status).toBe(200);
      expect(updateSets).toEqual([
        {
          parent_session_id: rootSessionId,
          cloud_agent_session_scope_id: cloudAgentSessionId,
          cloud_agent_worktree_id: worktreeId,
          ...(existingOrganizationId !== organizationId ? { organization_id: organizationId } : {}),
        },
      ]);
      expect(putValidated).toHaveBeenCalledWith(
        {
          sessionId: childSessionId,
          organizationId,
          cloudAgentSessionScopeId: cloudAgentSessionId,
        },
        4
      );
      expect(connectionInvalidate).toHaveBeenCalledTimes(1);
    }
  );

  it('adopts a null-organization trusted-lineage orphan under an organization-bound legacy token', async () => {
    const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const child = persistedRow({
      organization_id: null,
      parent_session_id: null,
      cloud_agent_session_scope_id: null,
      cloud_agent_worktree_id: null,
    });
    const { db, updateSets, selectConditions } = makeDb(
      [
        [
          {
            sessionId: rootSessionId,
            organizationId,
            cloudAgentSessionScopeId: cloudAgentSessionId,
            worktreeId,
          },
        ],
        [],
        [child],
      ],
      [],
      [{ ...child, organization_id: organizationId, parent_session_id: rootSessionId }]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const putValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 4),
      putValidated,
    } as never);

    const response = await makeApp({ legacyOrganizationId: organizationId }).fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: {
          ...assertionHeaders(),
          [cloudAgentSessionScopeHeaders.trustedLineage]: '1',
        },
        body: JSON.stringify({ sessionId: childSessionId, parentSessionId: rootSessionId }),
      }),
      env
    );

    expect(response.status).toBe(200);
    const orphanLookup = selectConditions.at(-1);
    if (!orphanLookup) throw new Error('Expected orphan lookup');
    const orphanLookupQuery = queryOf(orphanLookup);
    expect(orphanLookupQuery.sql).toContain('"organization_id" is null');
    expect(orphanLookupQuery.params).toEqual([childSessionId, 'usr_test', organizationId]);
    expect(updateSets).toContainEqual(
      expect.objectContaining({
        parent_session_id: rootSessionId,
        organization_id: organizationId,
      })
    );
    expect(putValidated).toHaveBeenCalledWith(
      {
        sessionId: childSessionId,
        organizationId,
        cloudAgentSessionScopeId: cloudAgentSessionId,
      },
      4
    );
  });

  it('rejects an untrusted null-organization orphan under an organization-bound legacy token', async () => {
    const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const child = persistedRow({
      organization_id: null,
      parent_session_id: null,
      cloud_agent_session_scope_id: null,
      cloud_agent_worktree_id: null,
    });
    const { db, updateSets } = makeDb(
      [
        [
          {
            sessionId: rootSessionId,
            organizationId,
            cloudAgentSessionScopeId: cloudAgentSessionId,
            worktreeId,
          },
        ],
        [],
        [child],
      ],
      []
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const putValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 4),
      putValidated,
    } as never);

    const response = await makeApp({ legacyOrganizationId: organizationId }).fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ sessionId: childSessionId, parentSessionId: rootSessionId }),
      }),
      env
    );

    expect(response.status).toBe(409);
    expect(updateSets).toEqual([]);
    expect(putValidated).not.toHaveBeenCalled();
  });

  it.each([
    { organizationId: null, title: null, status: null },
    {
      organizationId: '11111111-1111-4111-8111-111111111111',
      title: 'Unrelated populated CLI session',
      status: 'idle',
    },
  ])(
    'rejects untrusted adoption with a supplied parent in scope $organizationId',
    async ({ organizationId, title, status }) => {
      const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
      const child = persistedRow({
        organization_id: organizationId,
        parent_session_id: null,
        cloud_agent_session_scope_id: null,
        title,
        status,
      });
      const { db, updateSets } = makeDb(
        [
          [
            {
              sessionId: rootSessionId,
              organizationId,
              cloudAgentSessionScopeId: cloudAgentSessionId,
              worktreeId,
            },
          ],
          [],
          [child],
        ],
        [],
        [{ ...child, parent_session_id: rootSessionId, cloud_agent_worktree_id: worktreeId }]
      );
      vi.mocked(getWorkerDb).mockReturnValue(db as never);
      const putValidated = vi.fn();
      vi.mocked(getSessionAccessCacheDO).mockReturnValue({
        getInvalidationEpoch: vi.fn(async () => 0),
        putValidated,
      } as never);

      const response = await makeApp().fetch(
        new Request('http://local/session', {
          method: 'POST',
          headers: assertionHeaders(),
          body: JSON.stringify({ sessionId: childSessionId, parentSessionId: rootSessionId }),
        }),
        env
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ success: false, error: 'session_scope_conflict' });
      expect(updateSets).toEqual([]);
      expect(putValidated).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['organization', { organization_id: '22222222-2222-4222-8222-222222222222' }],
    ['root scope', { cloud_agent_session_scope_id: 'another-root' }],
    ['worktree', { cloud_agent_worktree_id: 'worktree_22222222-2222-4222-8222-222222222222' }],
    ['cloud root', { cloud_agent_session_id: 'another-root' }],
    ['parent', { parent_session_id: 'ses_cccccccccccccccccccccccccc' }],
  ])('refuses to overwrite established %s when adopting an orphan', async (_name, overrides) => {
    const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const child = persistedRow({
      parent_session_id: null,
      cloud_agent_session_scope_id: null,
      ...overrides,
    });
    const { db, updateSets } = makeDb(
      [
        [
          {
            sessionId: rootSessionId,
            organizationId,
            cloudAgentSessionScopeId: cloudAgentSessionId,
            worktreeId,
          },
        ],
        [],
        [child],
      ],
      []
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const putValidated = vi.fn();
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated,
    } as never);
    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: {
          ...assertionHeaders(),
          [cloudAgentSessionScopeHeaders.trustedLineage]: '1',
        },
        body: JSON.stringify({ sessionId: childSessionId, parentSessionId: rootSessionId }),
      }),
      env
    );
    expect(response.status).toBe(409);
    expect(updateSets).toEqual([]);
    expect(putValidated).not.toHaveBeenCalled();
  });

  it('requires a nested parent in the same authenticated owner, organization, root scope, and worktree', async () => {
    const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const parentSessionId = 'ses_cccccccccccccccccccccccccc';
    const { db, insertedValues, selectConditions } = makeDb(
      [
        [
          {
            sessionId: rootSessionId,
            organizationId,
            cloudAgentSessionScopeId: cloudAgentSessionId,
            worktreeId,
          },
        ],
        [],
        [],
      ],
      []
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ sessionId: childSessionId, parentSessionId }),
      }),
      env
    );
    expect(response.status).toBe(409);
    expect(insertedValues).toEqual([]);
    const condition = selectConditions.at(-1);
    if (!condition) throw new Error('Expected parent authorization');
    const query = new PgDialect().sqlToQuery(condition);
    expect(query.params).toEqual([
      parentSessionId,
      'usr_test',
      cloudAgentSessionId,
      organizationId,
      worktreeId,
    ]);
    expect(query.sql).toContain('"kilo_user_id"');
    expect(query.sql).toContain('"organization_id"');
    expect(query.sql).toContain('"cloud_agent_session_scope_id"');
    expect(query.sql).toContain('"cloud_agent_worktree_id"');
  });

  it('bootstraps a grandchild under an existing parent in the authorized root scope', async () => {
    const grandchildSessionId = 'ses_ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const child = persistedRow();
    const { db, insertedValues, selectConditions } = makeDb(
      [
        [
          {
            sessionId: rootSessionId,
            organizationId: child.organization_id,
            cloudAgentSessionScopeId: cloudAgentSessionId,
          },
        ],
        [{ sessionId: childSessionId }],
      ],
      [persistedRow({ session_id: grandchildSessionId, parent_session_id: childSessionId })]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const putValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 6),
      putValidated,
    } as never);
    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ sessionId: grandchildSessionId, parentSessionId: childSessionId }),
      }),
      env
    );
    expect(response.status).toBe(200);
    expect(insertedValues).toContainEqual(
      expect.objectContaining({
        session_id: grandchildSessionId,
        parent_session_id: childSessionId,
        cloud_agent_session_scope_id: cloudAgentSessionId,
        organization_id: child.organization_id,
        cloud_agent_session_id: null,
      })
    );
    expect(new PgDialect().sqlToQuery(selectConditions[1]).params).toEqual([
      childSessionId,
      'usr_test',
      cloudAgentSessionId,
      child.organization_id,
    ]);
    expect(putValidated).toHaveBeenCalledWith(
      {
        sessionId: grandchildSessionId,
        organizationId: child.organization_id,
        cloudAgentSessionScopeId: cloudAgentSessionId,
      },
      6
    );
  });

  it('overlaps the invalidation epoch read with the transaction and skips a late epoch', async () => {
    const created = persistedRow();
    const epochDeferred = Promise.withResolvers<number>();
    let liveEpoch = 5;
    const getInvalidationEpoch = vi.fn(() => epochDeferred.promise);
    const staleAccessEntries: unknown[] = [];
    const putValidated = vi.fn(async (access: unknown) => {
      staleAccessEntries.push(access);
    });
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch,
      putValidated,
    } as never);
    let invalidatedDuringTransaction = false;
    const { db, insertedValues } = makeDb(
      [
        [
          {
            sessionId: rootSessionId,
            organizationId: created.organization_id,
            cloudAgentSessionScopeId: cloudAgentSessionId,
          },
        ],
      ],
      [created],
      [],
      {
        // The transaction has now performed its first authoritative read. Invalidate
        // the cache and complete the late epoch before the transaction finishes.
        afterRetirementRead: async () => {
          liveEpoch += 1;
          invalidatedDuringTransaction = true;
          epochDeferred.resolve(liveEpoch);
          await Promise.resolve();
        },
      }
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ sessionId: childSessionId }),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(invalidatedDuringTransaction).toBe(true);
    expect(getInvalidationEpoch).toHaveBeenCalledTimes(1);
    expect(getInvalidationEpoch.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(db.transaction).mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
    expect(insertedValues).toHaveLength(1);
    expect(putValidated).not.toHaveBeenCalled();
    expect(staleAccessEntries).toEqual([]);
  });

  it('warms with a pre-transaction epoch and leaves invalidation fencing to the cache', async () => {
    const created = persistedRow();
    const { db, insertedValues } = makeDb(
      [
        [
          {
            sessionId: rootSessionId,
            organizationId: created.organization_id,
            cloudAgentSessionScopeId: cloudAgentSessionId,
          },
        ],
      ],
      [created]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const putValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 7),
      putValidated,
    } as never);

    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ sessionId: childSessionId }),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(insertedValues).toHaveLength(1);
    expect(putValidated).toHaveBeenCalledWith(
      {
        sessionId: childSessionId,
        organizationId: created.organization_id,
        cloudAgentSessionScopeId: cloudAgentSessionId,
      },
      7
    );
  });

  it('schedules V1 cache warming through waitUntil with the captured epoch', async () => {
    const created = persistedRow();
    const { db } = makeDb(
      [
        [
          {
            sessionId: rootSessionId,
            organizationId: created.organization_id,
            cloudAgentSessionScopeId: cloudAgentSessionId,
          },
        ],
      ],
      [created]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const warmDeferred = Promise.withResolvers<void>();
    const putValidated = vi.fn(async (_access: unknown, _expectedEpoch?: number) => {
      await warmDeferred.promise;
    });
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 5),
      putValidated,
    } as never);
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();

    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ sessionId: childSessionId }),
      }),
      env,
      { waitUntil } as unknown as ExecutionContext
    );

    expect(response.status).toBe(200);
    expect(putValidated).toHaveBeenCalledWith(
      {
        sessionId: childSessionId,
        organizationId: created.organization_id,
        cloudAgentSessionScopeId: cloudAgentSessionId,
      },
      5
    );
    expect(waitUntil).toHaveBeenCalledTimes(1);
    const warm = waitUntil.mock.calls[0]?.[0];
    expect(warm).toBeInstanceOf(Promise);

    let settled = false;
    void warm?.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    warmDeferred.resolve();
    await warm;
    expect(settled).toBe(true);
  });

  it('retains a pending epoch read through waitUntil on an SSO refusal', async () => {
    const { db } = makeDb(
      [
        [
          {
            sessionId: rootSessionId,
            organizationId: null,
            cloudAgentSessionScopeId: cloudAgentSessionId,
          },
        ],
      ],
      []
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const epochDeferred = Promise.withResolvers<number>();
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(() => epochDeferred.promise),
      putValidated: vi.fn(),
    } as never);
    legacySso.checkLegacyOrganizationSso.mockResolvedValueOnce('sso_required');
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();

    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ sessionId: childSessionId }),
      }),
      env,
      { waitUntil } as unknown as ExecutionContext
    );

    expect(response.status).toBe(403);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    epochDeferred.resolve(2);
    await waitUntil.mock.calls[0]?.[0];
  });

  it('keeps creating a scoped child when acquiring the cache stub for warm-up fails', async () => {
    const created = persistedRow();
    const { db, insertedValues } = makeDb(
      [
        [
          {
            sessionId: rootSessionId,
            organizationId: created.organization_id,
            cloudAgentSessionScopeId: cloudAgentSessionId,
          },
        ],
      ],
      [created]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    vi.mocked(getSessionAccessCacheDO)
      .mockReturnValueOnce({
        getInvalidationEpoch: vi.fn(async () => 3),
      } as never)
      .mockImplementationOnce(() => {
        throw new Error('cache stub unavailable');
      });

    const response = await makeApp().fetch(
      new Request('https://example.test/session', {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ sessionId: childSessionId }),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(insertedValues).toHaveLength(1);
  });

  it('does not wait for a bounded invalidation epoch read before creating the child', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const created = persistedRow();
      const { db, insertedValues } = makeDb(
        [
          [
            {
              sessionId: rootSessionId,
              organizationId: created.organization_id,
              cloudAgentSessionScopeId: cloudAgentSessionId,
            },
          ],
        ],
        [created]
      );
      vi.mocked(getWorkerDb).mockReturnValue(db as never);
      const epochStarted = Promise.withResolvers<void>();
      const putValidated = vi.fn(async () => undefined);
      vi.mocked(getSessionAccessCacheDO).mockReturnValue({
        getInvalidationEpoch: vi.fn(() => {
          epochStarted.resolve();
          return new Promise<number>(() => undefined);
        }),
        putValidated,
      } as never);

      const pending = makeApp().fetch(
        new Request('http://local/session', {
          method: 'POST',
          headers: assertionHeaders(),
          body: JSON.stringify({ sessionId: childSessionId }),
        }),
        env
      );
      await epochStarted.promise;
      const response = await pending;
      expect(response.status).toBe(200);
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(insertedValues).toHaveLength(1);
      expect(putValidated).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2_000);
      expect(putValidated).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not create a child when the asserted root belongs to another user or root scope', async () => {
    const { db, insertedValues, selectConditions } = makeDb([[]], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ sessionId: childSessionId, parentSessionId: rootSessionId }),
      }),
      env
    );
    expect(response.status).toBe(404);
    expect(insertedValues).toEqual([]);
    const query = new PgDialect().sqlToQuery(selectConditions[0]);
    expect(query.params).toEqual(
      expect.arrayContaining([rootSessionId, 'usr_test', cloudAgentSessionId])
    );
    expect(query.sql).toContain('"kilo_user_id"');
    expect(query.sql).toContain('"cloud_agent_session_id"');
  });

  it('heals missing worktree membership for an already-authorized legacy child without changing its root', async () => {
    const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
    const child = persistedRow({ organization_id: null });
    const { db, updateSets } = makeDb(
      [
        [
          {
            sessionId: rootSessionId,
            organizationId: null,
            cloudAgentSessionScopeId: cloudAgentSessionId,
            worktreeId,
          },
        ],
        [],
        [child],
      ],
      [],
      [{ ...child, cloud_agent_worktree_id: worktreeId }]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      putValidated: async () => undefined,
    } as never);
    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ sessionId: childSessionId }),
      }),
      env
    );
    expect(response.status).toBe(200);
    expect(updateSets).toEqual([{ cloud_agent_worktree_id: worktreeId }]);
  });

  it('does not claim an existing unmarked session', async () => {
    const { db } = makeDb(
      [
        [
          {
            sessionId: rootSessionId,
            organizationId: null,
            cloudAgentSessionScopeId: cloudAgentSessionId,
          },
        ],
        [persistedRow({ cloud_agent_session_scope_id: null })],
      ],
      []
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ sessionId: childSessionId }),
      }),
      env
    );

    expect(response.status).toBe(409);
  });

  it('treats an existing child in the same session scope as an idempotent bootstrap', async () => {
    const existing = persistedRow({ organization_id: null, cloud_agent_worktree_id: null });
    const { db } = makeDb(
      [
        [
          {
            sessionId: rootSessionId,
            organizationId: null,
            cloudAgentSessionScopeId: cloudAgentSessionId,
          },
        ],
        [existing],
      ],
      []
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const putValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated,
    } as never);

    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ sessionId: childSessionId }),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(putValidated).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionScopeId: cloudAgentSessionId }),
      0
    );
  });

  it('denies unrelated sessions through the existing scoped ingest authorization', async () => {
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValue(null);
    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ data: [] }),
      }),
      env
    );
    expect(response.status).toBe(404);
    expect(resolveAccessibleKiloSession).toHaveBeenCalledWith(
      expect.anything(),
      {
        kiloUserId: 'usr_test',
        kiloSessionId: childSessionId,
        expectedCloudAgentSessionScopeId: cloudAgentSessionId,
      },
      undefined
    );
    expect(handleDirectIngestRequest).not.toHaveBeenCalled();
  });

  it.each([childSessionId, 'ses_ABCDEFGHIJKLMNOPQRSTUVWXYZ'])(
    'requires the asserted session scope during descendant %s ingest authorization',
    async sessionId => {
      vi.mocked(resolveAccessibleKiloSession).mockResolvedValue({
        kiloSessionId: sessionId,
        organizationId: null,
        cloudAgentSessionScopeId: cloudAgentSessionId,
      });
      vi.mocked(handleDirectIngestRequest).mockResolvedValue({
        status: 200,
        body: { success: true },
      } as never);

      const response = await makeApp().fetch(
        new Request(`http://local/session/${sessionId}/ingest?v=2`, {
          method: 'POST',
          headers: assertionHeaders(),
          body: JSON.stringify({ data: [] }),
        }),
        env
      );

      expect(response.status).toBe(200);
      expect(resolveAccessibleKiloSession).toHaveBeenCalledWith(
        expect.anything(),
        {
          kiloUserId: 'usr_test',
          kiloSessionId: sessionId,
          expectedCloudAgentSessionScopeId: cloudAgentSessionId,
        },
        undefined
      );
    }
  );

  it('passes validated trace context to v1 ingest and drops malformed trace metadata', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const traceparent = `00-${traceId}-00f067aa0ba902b7-01`;
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValue({
      kiloSessionId: childSessionId,
      organizationId: null,
      cloudAgentSessionScopeId: cloudAgentSessionId,
    });
    vi.mocked(handleDirectIngestRequest).mockResolvedValue({
      status: 200,
      body: { success: true },
    } as never);

    const traced = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
        method: 'POST',
        headers: { ...assertionHeaders(), traceparent, tracestate: 'kilo=test' },
        body: JSON.stringify({ data: [] }),
      }),
      env
    );
    expect(traced.status).toBe(200);
    expect(handleDirectIngestRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        traceContext: { traceparent, tracestate: 'kilo=test', traceId },
      })
    );

    const malformed = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
        method: 'POST',
        headers: {
          ...assertionHeaders(),
          traceparent: `ff-${traceId}-00f067aa0ba902b7-01`,
          tracestate: 'kilo=test',
        },
        body: JSON.stringify({ data: [] }),
      }),
      env
    );
    expect(malformed.status).toBe(200);
    const malformedRequest = vi.mocked(handleDirectIngestRequest).mock.calls.at(-1)?.[0];
    expect(malformedRequest).not.toHaveProperty('traceContext');
  });

  it.each(['sso_required', 'unavailable'] as const)(
    'checks scoped create SSO on the open transaction and rolls back on %s',
    async outcome => {
      const organizationId = '11111111-1111-4111-8111-111111111111';
      const { db, tx, insertedValues } = makeDb(
        [
          [
            {
              sessionId: rootSessionId,
              organizationId,
              cloudAgentSessionScopeId: cloudAgentSessionId,
              worktreeId: null,
            },
          ],
        ],
        []
      );
      vi.mocked(getWorkerDb).mockReturnValue(db as never);
      legacySso.checkLegacyOrganizationSso.mockResolvedValueOnce(outcome);

      const response = await makeApp({ legacyInteractive: true }).fetch(
        new Request('http://local/session', {
          method: 'POST',
          headers: assertionHeaders(),
          body: JSON.stringify({ sessionId: childSessionId }),
        }),
        env
      );

      expect(response.status).toBe(outcome === 'sso_required' ? 403 : 503);
      expect(legacySso.checkLegacyOrganizationSso).toHaveBeenCalledWith(
        expect.objectContaining({
          db: tx,
          kiloUserId: 'usr_test',
          organizationId,
        })
      );
      const ssoParams = legacySso.checkLegacyOrganizationSso.mock.calls[0]?.[0];
      expect(ssoParams).not.toHaveProperty('connectionString');
      expect(insertedValues).toHaveLength(0);
      expect(vi.mocked(getWorkerDb)).toHaveBeenCalledTimes(1);
    }
  );
});

describe('Cloud Agent session scope v2 routes', () => {
  const v2WorktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
  const v2OrganizationId = '550e8400-e29b-41d4-a716-446655440000';
  const memberRootId = rootSessionId;

  function v2Headers(overrides: Record<string, string> = {}) {
    return {
      'Content-Type': 'application/json',
      [cloudAgentSessionScopeHeaders.protocolVersion]: '2',
      [cloudAgentSessionScopeV2Headers.worktreeId]: v2WorktreeId,
      [cloudAgentSessionScopeV2Headers.expectedOrganization]: v2OrganizationId,
      [cloudAgentSessionScopeV2Headers.memberRootKiloSessionIds]: memberRootId,
      ...overrides,
    };
  }

  function createRequest(headers: Record<string, string>, parentSessionId = memberRootId) {
    return new Request('http://local/session', {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId: childSessionId, parentSessionId }),
    });
  }

  function rootParentRow() {
    return {
      sessionId: memberRootId,
      parentSessionId: null,
      organizationId: v2OrganizationId,
      cloudAgentSessionId: 'workspace_root',
      cloudAgentSessionScopeId: null,
      cloudAgentWorktreeId: v2WorktreeId,
    };
  }

  function expectedLockSql(organizationId: string | null): string {
    return organizationId === null
      ? `("cli_sessions_v2"."session_id" = $1 and ("cli_sessions_v2"."kilo_user_id" = $2 and "cli_sessions_v2"."organization_id" is null and "cli_sessions_v2"."cloud_agent_worktree_id" = $3) and "cli_sessions_v2"."parent_session_id" is null)`
      : `("cli_sessions_v2"."session_id" = $1 and ("cli_sessions_v2"."kilo_user_id" = $2 and "cli_sessions_v2"."organization_id" = $3 and "cli_sessions_v2"."cloud_agent_worktree_id" = $4) and "cli_sessions_v2"."parent_session_id" is null)`;
  }

  const serviceAccountExclusion = (membershipTable: string) => `NOT EXISTS (
    SELECT 1 FROM "organization_service_accounts"
    WHERE "organization_service_accounts"."kilo_user_id" = "${membershipTable}"."kilo_user_id"
      AND ("organization_service_accounts"."status" <> 'active'
        OR "organization_service_accounts"."deleted_at" IS NOT NULL)
  )`;

  const expectedOrganizationAccessSql = `(
    "cli_sessions_v2"."organization_id" IS NULL
    OR EXISTS (
      SELECT 1
      FROM "organization_memberships" AS "active_member_membership"
      INNER JOIN "organizations" AS "active_member_organization"
        ON ("active_member_organization"."id" = "active_member_membership"."organization_id" and "active_member_organization"."deleted_at" is null)
      WHERE ("active_member_membership"."organization_id" = "cli_sessions_v2"."organization_id" and "active_member_membership"."kilo_user_id" = $3 and ${serviceAccountExclusion('active_member_membership')})
    )
    OR EXISTS (
      SELECT 1
      FROM "organizations" AS "active_target_organization"
      INNER JOIN "organizations" AS "active_parent_organization"
        ON ("active_parent_organization"."id" = "active_target_organization"."parent_organization_id" and "active_parent_organization"."deleted_at" is null)
      INNER JOIN "organization_memberships" AS "active_parent_membership"
        ON ("active_parent_membership"."organization_id" = "active_target_organization"."parent_organization_id" and "active_parent_membership"."kilo_user_id" = $4 and "active_parent_membership"."role" in ($5, $6, $7) and ${serviceAccountExclusion('active_parent_membership')})
      WHERE ("active_target_organization"."id" = "cli_sessions_v2"."organization_id" and "active_target_organization"."deleted_at" is null)
    )
  )`;

  function expectedTitleWhereSql(organizationId: string | null): string {
    return organizationId === null
      ? `("cli_sessions_v2"."session_id" = $1 and "cli_sessions_v2"."kilo_user_id" = $2 and ${expectedOrganizationAccessSql} and (("cli_sessions_v2"."kilo_user_id" = $8 and "cli_sessions_v2"."organization_id" is null and "cli_sessions_v2"."cloud_agent_worktree_id" = $9) and "cli_sessions_v2"."cloud_agent_session_scope_id" = $10))`
      : `("cli_sessions_v2"."session_id" = $1 and "cli_sessions_v2"."kilo_user_id" = $2 and ${expectedOrganizationAccessSql} and (("cli_sessions_v2"."kilo_user_id" = $8 and "cli_sessions_v2"."organization_id" = $9 and "cli_sessions_v2"."cloud_agent_worktree_id" = $10) and "cli_sessions_v2"."cloud_agent_session_scope_id" = $11))`;
  }

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(canCreateCliSessionForUser).mockResolvedValue(true);
    vi.mocked(readCommittedSessionRetirement).mockResolvedValue(false);
    legacySso.checkLegacyOrganizationSso.mockResolvedValue('admitted');
  });

  it('resolves parent scope before checking user admission and skips admission when denied', async () => {
    vi.mocked(resolveScopedCreateParent).mockResolvedValue({ kind: 'denied' });
    const { db } = makeDb([[]], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(createRequest(v2Headers()), env);

    expect(response.status).toBe(409);
    expect(resolveScopedCreateParent).toHaveBeenCalledTimes(1);
    expect(canCreateCliSessionForUser).not.toHaveBeenCalled();
  });

  it('checks user admission after parent resolution but before locking the member root', async () => {
    vi.mocked(resolveScopedCreateParent).mockResolvedValue({
      kind: 'ok',
      parent: rootParentRow(),
      memberRoot: {
        sessionId: memberRootId,
        parentSessionId: null,
        cloudAgentSessionId: 'workspace_root',
        cloudAgentSessionScopeId: 'workspace_root',
      },
      memberRootScopeId: 'workspace_root',
    });
    const created = persistedRow({
      parent_session_id: memberRootId,
      organization_id: v2OrganizationId,
      cloud_agent_session_scope_id: 'workspace_root',
      cloud_agent_worktree_id: v2WorktreeId,
    });
    const { db, forConditions } = makeDb([[{ sessionId: memberRootId }], []], [created]);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    vi.mocked(canCreateCliSessionForUser).mockImplementation(async () => {
      expect(forConditions).toHaveLength(0);
      return true;
    });
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      putValidated: vi.fn(async () => undefined),
    } as never);

    const response = await makeApp().fetch(createRequest(v2Headers()), env);

    expect(response.status).toBe(200);
    const parentOrder = vi.mocked(resolveScopedCreateParent).mock.invocationCallOrder[0];
    const admissionOrder = vi.mocked(canCreateCliSessionForUser).mock.invocationCallOrder[0];
    expect(admissionOrder).toBeGreaterThan(parentOrder);
    expect(forConditions).toHaveLength(1);
  });

  it('rejects a blocked user with a valid parent before locking the root or inserting', async () => {
    vi.mocked(resolveScopedCreateParent).mockResolvedValue({
      kind: 'ok',
      parent: rootParentRow(),
      memberRoot: {
        sessionId: memberRootId,
        parentSessionId: null,
        cloudAgentSessionId: 'workspace_root',
        cloudAgentSessionScopeId: 'workspace_root',
      },
      memberRootScopeId: 'workspace_root',
    });
    vi.mocked(canCreateCliSessionForUser).mockResolvedValue(false);
    const { db, insertedValues, forConditions } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(createRequest(v2Headers()), env);

    expect(response.status).toBe(403);
    expect(insertedValues).toHaveLength(0);
    expect(forConditions).toHaveLength(0);
  });

  it.each([
    ['worktree id', cloudAgentSessionScopeV2Headers.worktreeId],
    ['expected organization', cloudAgentSessionScopeV2Headers.expectedOrganization],
    ['member roots', cloudAgentSessionScopeV2Headers.memberRootKiloSessionIds],
  ])('rejects protocol v2 missing the %s before database access', async (_label, header) => {
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const headers = v2Headers();
    delete headers[header];

    const response = await makeApp().fetch(createRequest(headers), env);

    expect(response.status).toBe(400);
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('rejects protocol v2 with more than 32 member roots before database access', async () => {
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const roots = Array.from(
      { length: 33 },
      (_, index) => `ses_${String(index).padStart(26, '0')}`
    );

    const response = await makeApp().fetch(
      createRequest(
        v2Headers({ [cloudAgentSessionScopeV2Headers.memberRootKiloSessionIds]: roots.join(',') })
      ),
      env
    );

    expect(response.status).toBe(400);
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('rejects a member-root header over 4096 bytes that de-duplicates to one root before database access', async () => {
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const repeated = Array.from({ length: 140 }, () => memberRootId).join(',');
    expect(repeated.length).toBeGreaterThan(4096);

    const response = await makeApp().fetch(
      createRequest(
        v2Headers({ [cloudAgentSessionScopeV2Headers.memberRootKiloSessionIds]: repeated })
      ),
      env
    );

    expect(response.status).toBe(400);
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('ignores an oversized Cloud Agent session header when the v2 assertion fields are valid', async () => {
    vi.mocked(resolveScopedCreateParent).mockResolvedValue({ kind: 'denied' });
    const { db } = makeDb([[]], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      createRequest(
        v2Headers({
          [cloudAgentSessionScopeHeaders.cloudAgentSessionId]: `workspace_${'a'.repeat(5000)}`,
        })
      ),
      env
    );

    expect(response.status).toBe(409);
    expect(getWorkerDb).toHaveBeenCalled();
  });

  it('rejects protocol v1 assertions on the scoped export and title routes', async () => {
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const exportResponse = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/export`, {
        method: 'GET',
        headers: assertionHeaders(),
      }),
      env
    );
    const titleResponse = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/title`, {
        method: 'POST',
        headers: assertionHeaders(),
        body: JSON.stringify({ title: 'Renamed', generated: false }),
      }),
      env
    );

    expect(exportResponse.status).toBe(400);
    expect(titleResponse.status).toBe(400);
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('matches the bound organization against a v2 assertion in a different UUID case', async () => {
    vi.mocked(resolveScopedCreateParent).mockResolvedValue({ kind: 'denied' });
    const { db } = makeDb([[]], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp({ legacyOrganizationId: v2OrganizationId }).fetch(
      createRequest(
        v2Headers({
          [cloudAgentSessionScopeV2Headers.expectedOrganization]: v2OrganizationId.toUpperCase(),
        })
      ),
      env
    );

    expect(response.status).toBe(409);
    expect(resolveScopedCreateParent).toHaveBeenCalledTimes(1);
  });

  it('accepts a complete protocol v2 assertion and applies the v2 predicate', async () => {
    vi.mocked(resolveScopedCreateParent).mockResolvedValue({ kind: 'denied' });
    const { db } = makeDb([[]], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(createRequest(v2Headers()), env);

    expect(response.status).toBe(409);
    expect(resolveScopedCreateParent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        parentSessionId: memberRootId,
        scope: expect.objectContaining({
          worktreeId: v2WorktreeId,
          organizationId: v2OrganizationId,
          memberRootKiloSessionIds: [memberRootId],
        }),
      })
    );
  });

  it('creates a child under a member-root parent and copies the root scope id', async () => {
    vi.mocked(resolveScopedCreateParent).mockResolvedValue({
      kind: 'ok',
      parent: rootParentRow(),
      memberRoot: {
        sessionId: memberRootId,
        parentSessionId: null,
        cloudAgentSessionId: 'workspace_root',
        cloudAgentSessionScopeId: null,
      },
      memberRootScopeId: 'workspace_root',
    });
    const created = persistedRow({
      parent_session_id: memberRootId,
      organization_id: v2OrganizationId,
      cloud_agent_session_scope_id: 'workspace_root',
      cloud_agent_worktree_id: v2WorktreeId,
    });
    const { db, insertedValues, forConditions } = makeDb(
      [[{ sessionId: memberRootId }], []],
      [created]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const getInvalidationEpoch = vi.fn(async () => 11);
    const putValidated = vi.fn(async () => undefined);
    const putScopedChildValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch,
      putValidated,
      putScopedChildValidated,
    } as never);

    const response = await makeApp().fetch(createRequest(v2Headers()), env);

    expect(response.status).toBe(200);
    expect(getInvalidationEpoch).toHaveBeenCalledTimes(1);
    expect(forConditions).toHaveLength(1);
    expect(queryOf(forConditions[0]).sql).toBe(expectedLockSql(v2OrganizationId));
    expect(queryOf(forConditions[0]).params).toEqual([
      memberRootId,
      'usr_test',
      v2OrganizationId,
      v2WorktreeId,
    ]);
    expect(insertedValues).toContainEqual(
      expect.objectContaining({
        session_id: childSessionId,
        parent_session_id: memberRootId,
        organization_id: v2OrganizationId,
        cloud_agent_session_scope_id: 'workspace_root',
        cloud_agent_worktree_id: v2WorktreeId,
        cloud_agent_session_id: null,
      })
    );
    expect(putValidated).toHaveBeenCalledWith(
      {
        sessionId: childSessionId,
        organizationId: v2OrganizationId,
        cloudAgentSessionScopeId: 'workspace_root',
      },
      11
    );
    expect(putScopedChildValidated).toHaveBeenCalledWith(
      {
        sessionId: childSessionId,
        organizationId: v2OrganizationId,
        cloudAgentSessionScopeId: 'workspace_root',
        cloudAgentWorktreeId: v2WorktreeId,
        memberRootKiloSessionId: memberRootId,
      },
      11
    );
  });

  it('locks the member root before checking worktree deletion', async () => {
    vi.mocked(resolveScopedCreateParent).mockResolvedValue({
      kind: 'ok',
      parent: rootParentRow(),
      memberRoot: {
        sessionId: memberRootId,
        parentSessionId: null,
        cloudAgentSessionId: 'workspace_root',
        cloudAgentSessionScopeId: 'workspace_root',
      },
      memberRootScopeId: 'workspace_root',
    });
    const { db, insertedValues, forConditions, selectConditions } = makeDb(
      [[{ sessionId: memberRootId }], [{ started: '2026-01-01T00:00:00.000Z' }]],
      []
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(createRequest(v2Headers()), env);

    expect(response.status).toBe(404);
    expect(insertedValues).toHaveLength(0);
    expect(forConditions).toHaveLength(1);
    expect(queryOf(forConditions[0]).sql).toBe(expectedLockSql(v2OrganizationId));
    const lockIndex = selectConditions.indexOf(forConditions[0]);
    const deletionIndex = selectConditions.findIndex(condition =>
      queryOf(condition).sql.includes('"cloud_agent_worktrees"')
    );
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(deletionIndex).toBeGreaterThan(lockIndex);
  });

  it('rejects an unmatched existing orphan even with the trusted lineage header', async () => {
    vi.mocked(resolveScopedCreateParent).mockResolvedValue({
      kind: 'ok',
      parent: rootParentRow(),
      memberRoot: {
        sessionId: memberRootId,
        parentSessionId: null,
        cloudAgentSessionId: 'workspace_root',
        cloudAgentSessionScopeId: 'workspace_root',
      },
      memberRootScopeId: 'workspace_root',
    });
    const orphan = persistedRow({
      parent_session_id: null,
      organization_id: null,
      cloud_agent_session_scope_id: null,
      cloud_agent_worktree_id: null,
    });
    const { db, updateSets, updateConditions } = makeDb(
      [[{ sessionId: memberRootId }], [], [orphan]],
      [],
      []
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      createRequest(v2Headers({ [cloudAgentSessionScopeHeaders.trustedLineage]: '1' })),
      env
    );

    expect(response.status).toBe(409);
    expect(updateSets).toHaveLength(0);
    expect(updateConditions).toHaveLength(0);
  });

  it('copies the actual parent child scope, not the serving member', async () => {
    const parentChildId = 'ses_55555555555555555555555555';
    vi.mocked(resolveScopedCreateParent).mockResolvedValue({
      kind: 'ok',
      parent: {
        sessionId: parentChildId,
        parentSessionId: memberRootId,
        organizationId: v2OrganizationId,
        cloudAgentSessionId: null,
        cloudAgentSessionScopeId: 'workspace_A',
        cloudAgentWorktreeId: v2WorktreeId,
      },
      memberRoot: {
        sessionId: memberRootId,
        parentSessionId: null,
        cloudAgentSessionId: 'workspace_A',
        cloudAgentSessionScopeId: 'workspace_A',
      },
      memberRootScopeId: 'workspace_A',
    });
    const created = persistedRow({
      parent_session_id: parentChildId,
      organization_id: v2OrganizationId,
      cloud_agent_session_scope_id: 'workspace_A',
      cloud_agent_worktree_id: v2WorktreeId,
    });
    const { db, insertedValues } = makeDb([[{ sessionId: memberRootId }], []], [created]);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const putValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({ putValidated } as never);

    const response = await makeApp().fetch(
      createRequest(
        v2Headers({
          [cloudAgentSessionScopeHeaders.cloudAgentSessionId]: 'workspace_B',
        }),
        parentChildId
      ),
      env
    );

    expect(response.status).toBe(200);
    expect(resolveScopedCreateParent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        scope: expect.objectContaining({ memberRootKiloSessionIds: [memberRootId] }),
      })
    );
    expect(insertedValues).toContainEqual(
      expect.objectContaining({
        session_id: childSessionId,
        parent_session_id: parentChildId,
        organization_id: v2OrganizationId,
        cloud_agent_session_scope_id: 'workspace_A',
        cloud_agent_worktree_id: v2WorktreeId,
      })
    );
  });

  it('denies v2 create when the parent is outside the asserted scope', async () => {
    vi.mocked(resolveScopedCreateParent).mockResolvedValue({ kind: 'denied' });
    const { db, insertedValues } = makeDb([[]], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(createRequest(v2Headers()), env);

    expect(response.status).toBe(409);
    expect(insertedValues).toHaveLength(0);
  });

  it('allows v2 ingest only after the child predicate passes', async () => {
    vi.mocked(resolveScopedChildSession).mockResolvedValue({
      kind: 'ok',
      rootScopeId: 'workspace_root',
      memberRootSessionId: memberRootId,
    });
    vi.mocked(handleDirectIngestRequest).mockResolvedValue({
      status: 200,
      body: { success: true },
    } as never);
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ data: [] }),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(handleDirectIngestRequest).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: childSessionId, kiloUserId: 'usr_test' })
    );
  });

  it('passes validated trace context to v2 ingest without an oversized tracestate', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const traceparent = `00-${traceId}-00f067aa0ba902b7-01`;
    vi.mocked(resolveScopedChildSession).mockResolvedValue({
      kind: 'ok',
      rootScopeId: 'workspace_root',
      memberRootSessionId: memberRootId,
    });
    vi.mocked(handleDirectIngestRequest).mockResolvedValue({
      status: 200,
      body: { success: true },
    } as never);
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
        method: 'POST',
        headers: { ...v2Headers(), traceparent, tracestate: 'k'.repeat(513) },
        body: JSON.stringify({ data: [] }),
      }),
      env
    );

    expect(response.status).toBe(200);
    const request = vi.mocked(handleDirectIngestRequest).mock.calls.at(-1)?.[0];
    expect(request?.traceContext).toEqual({ traceparent, traceId });
  });

  it('denies v2 ingest when the child predicate fails', async () => {
    vi.mocked(resolveScopedChildSession).mockResolvedValue({ kind: 'denied' });
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ data: [] }),
      }),
      env
    );

    expect(response.status).toBe(404);
    expect(handleDirectIngestRequest).not.toHaveBeenCalled();
  });

  it('serves repeated v2 ingest requests from the cached scoped child resolution', async () => {
    const cached = {
      sessionId: childSessionId,
      organizationId: v2OrganizationId,
      cloudAgentSessionScopeId: 'workspace_root',
      cloudAgentWorktreeId: v2WorktreeId,
      memberRootKiloSessionId: memberRootId,
    };
    const getScopedChildAccessWithEpoch = vi.fn(async () => ({ access: cached, epoch: 3 }));
    const putScopedChildValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getScopedChildAccessWithEpoch,
      putScopedChildValidated,
    } as never);
    vi.mocked(handleDirectIngestRequest).mockResolvedValue({
      status: 200,
      body: { success: true },
    } as never);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await makeApp().fetch(
        new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
          method: 'POST',
          headers: v2Headers(),
          body: JSON.stringify({ data: [] }),
        }),
        env
      );
      expect(response.status).toBe(200);
    }

    expect(getScopedChildAccessWithEpoch).toHaveBeenCalledTimes(2);
    expect(getScopedChildAccessWithEpoch).toHaveBeenCalledWith(childSessionId);
    expect(resolveScopedChildSession).not.toHaveBeenCalled();
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(readCommittedSessionRetirement).toHaveBeenCalledTimes(2);
    expect(readCommittedSessionRetirement).toHaveBeenCalledWith(env, 'usr_test', childSessionId);
    expect(putScopedChildValidated).not.toHaveBeenCalled();
    expect(handleDirectIngestRequest).toHaveBeenCalledTimes(2);
  });

  it('denies v2 ingest from cache when the child session has been retired', async () => {
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getScopedChildAccessWithEpoch: vi.fn(async () => ({
        access: {
          sessionId: childSessionId,
          organizationId: v2OrganizationId,
          cloudAgentSessionScopeId: 'workspace_root',
          cloudAgentWorktreeId: v2WorktreeId,
          memberRootKiloSessionId: memberRootId,
        },
        epoch: 1,
      })),
    } as never);
    vi.mocked(readCommittedSessionRetirement).mockResolvedValue(true);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ data: [] }),
      }),
      env
    );

    expect(response.status).toBe(404);
    expect(resolveScopedChildSession).not.toHaveBeenCalled();
    expect(handleDirectIngestRequest).not.toHaveBeenCalled();
  });

  it('propagates a retirement read failure on a cache hit instead of authorizing', async () => {
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getScopedChildAccessWithEpoch: vi.fn(async () => ({
        access: {
          sessionId: childSessionId,
          organizationId: v2OrganizationId,
          cloudAgentSessionScopeId: 'workspace_root',
          cloudAgentWorktreeId: v2WorktreeId,
          memberRootKiloSessionId: memberRootId,
        },
        epoch: 1,
      })),
    } as never);
    vi.mocked(readCommittedSessionRetirement).mockRejectedValue(new Error('postgres down'));

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ data: [] }),
      }),
      env
    );

    expect(response.status).toBe(500);
    expect(resolveScopedChildSession).not.toHaveBeenCalled();
    expect(handleDirectIngestRequest).not.toHaveBeenCalled();
  });

  const mismatchedScopes: Array<{
    label: string;
    override: Record<string, string>;
  }> = [
    {
      label: 'organization',
      override: { organizationId: '44444444-4444-4444-8444-444444444444' },
    },
    {
      label: 'worktree',
      override: { cloudAgentWorktreeId: 'worktree_22222222-2222-4222-8222-222222222222' },
    },
    {
      label: 'member root',
      override: { memberRootKiloSessionId: 'ses_99999999999999999999999999' },
    },
  ];
  it.each(mismatchedScopes)(
    'falls back to authoritative resolution when a cached $label does not match the asserted scope',
    async ({ override }) => {
      vi.mocked(getSessionAccessCacheDO).mockReturnValue({
        getScopedChildAccessWithEpoch: vi.fn(async () => ({
          access: {
            sessionId: childSessionId,
            organizationId: v2OrganizationId,
            cloudAgentSessionScopeId: 'workspace_root',
            cloudAgentWorktreeId: v2WorktreeId,
            memberRootKiloSessionId: memberRootId,
            ...override,
          },
          epoch: 5,
        })),
        putScopedChildValidated: vi.fn(async () => undefined),
      } as never);
      vi.mocked(resolveScopedChildSession).mockResolvedValue({
        kind: 'ok',
        rootScopeId: 'workspace_root',
        memberRootSessionId: memberRootId,
      });
      vi.mocked(handleDirectIngestRequest).mockResolvedValue({
        status: 200,
        body: { success: true },
      } as never);
      const { db } = makeDb([], []);
      vi.mocked(getWorkerDb).mockReturnValue(db as never);

      const response = await makeApp().fetch(
        new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
          method: 'POST',
          headers: v2Headers(),
          body: JSON.stringify({ data: [] }),
        }),
        env
      );

      expect(response.status).toBe(200);
      expect(resolveScopedChildSession).toHaveBeenCalledTimes(1);
      expect(readCommittedSessionRetirement).toHaveBeenCalledTimes(1);
      expect(handleDirectIngestRequest).toHaveBeenCalledTimes(1);
    }
  );

  it('falls back to authoritative resolution without caching when the cache read fails', async () => {
    const putScopedChildValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getScopedChildAccessWithEpoch: vi.fn(async () => {
        throw new Error('cache unavailable');
      }),
      putScopedChildValidated,
    } as never);
    vi.mocked(resolveScopedChildSession).mockResolvedValue({
      kind: 'ok',
      rootScopeId: 'workspace_root',
      memberRootSessionId: memberRootId,
    });
    vi.mocked(handleDirectIngestRequest).mockResolvedValue({
      status: 200,
      body: { success: true },
    } as never);
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ data: [] }),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(resolveScopedChildSession).toHaveBeenCalledTimes(1);
    expect(putScopedChildValidated).not.toHaveBeenCalled();
  });

  it('caches a v2 ingest resolution with the invalidation epoch observed on cache miss', async () => {
    const putScopedChildValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getScopedChildAccessWithEpoch: vi.fn(async () => ({ access: null, epoch: 9 })),
      putScopedChildValidated,
    } as never);
    vi.mocked(resolveScopedChildSession).mockResolvedValue({
      kind: 'ok',
      rootScopeId: 'workspace_root',
      memberRootSessionId: memberRootId,
    });
    vi.mocked(handleDirectIngestRequest).mockResolvedValue({
      status: 200,
      body: { success: true },
    } as never);
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ data: [] }),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(putScopedChildValidated).toHaveBeenCalledWith(
      {
        sessionId: childSessionId,
        organizationId: v2OrganizationId,
        cloudAgentSessionScopeId: 'workspace_root',
        cloudAgentWorktreeId: v2WorktreeId,
        memberRootKiloSessionId: memberRootId,
      },
      9
    );
  });

  it('does not cache a denied v2 ingest resolution', async () => {
    const putScopedChildValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getScopedChildAccessWithEpoch: vi.fn(async () => ({ access: null, epoch: 1 })),
      putScopedChildValidated,
    } as never);
    vi.mocked(resolveScopedChildSession).mockResolvedValue({ kind: 'denied' });
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ data: [] }),
      }),
      env
    );

    expect(response.status).toBe(404);
    expect(putScopedChildValidated).not.toHaveBeenCalled();
    expect(handleDirectIngestRequest).not.toHaveBeenCalled();
  });

  it('still authorizes v2 ingest when the scoped child cache write fails', async () => {
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getScopedChildAccessWithEpoch: vi.fn(async () => ({ access: null, epoch: 1 })),
      putScopedChildValidated: vi.fn(async () => {
        throw new Error('cache unavailable');
      }),
    } as never);
    vi.mocked(resolveScopedChildSession).mockResolvedValue({
      kind: 'ok',
      rootScopeId: 'workspace_root',
      memberRootSessionId: memberRootId,
    });
    vi.mocked(handleDirectIngestRequest).mockResolvedValue({
      status: 200,
      body: { success: true },
    } as never);
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ data: [] }),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(handleDirectIngestRequest).toHaveBeenCalledTimes(1);
  });

  it('starts the overlapped retirement read before the scoped child cache lookup resolves', async () => {
    const cacheDeferred = Promise.withResolvers<{ access: null; epoch: number }>();
    const getScopedChildAccessWithEpoch = vi.fn(() => cacheDeferred.promise);
    const putScopedChildValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getScopedChildAccessWithEpoch,
      putScopedChildValidated,
    } as never);
    const retirementDeferred = Promise.withResolvers<boolean>();
    vi.mocked(readCommittedSessionRetirement).mockReturnValue(retirementDeferred.promise);
    vi.mocked(resolveScopedChildSession).mockResolvedValue({
      kind: 'ok',
      rootScopeId: 'workspace_root',
      memberRootSessionId: memberRootId,
    });
    vi.mocked(handleDirectIngestRequest).mockResolvedValue({
      status: 200,
      body: { success: true },
    } as never);
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    let settled = false;
    const pending = Promise.resolve(
      makeApp().fetch(
        new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
          method: 'POST',
          headers: v2Headers(),
          body: JSON.stringify({ data: [] }),
        }),
        env
      )
    ).then(response => {
      settled = true;
      return response;
    });

    await vi.waitFor(() => {
      expect(getScopedChildAccessWithEpoch).toHaveBeenCalledTimes(1);
      expect(readCommittedSessionRetirement).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(readCommittedSessionRetirement).mock.invocationCallOrder[0]).toBeLessThan(
      getScopedChildAccessWithEpoch.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );

    cacheDeferred.resolve({ access: null, epoch: 2 });
    await vi.waitFor(() => {
      expect(resolveScopedChildSession).toHaveBeenCalledTimes(1);
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    retirementDeferred.resolve(false);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(putScopedChildValidated).toHaveBeenCalledWith(
      {
        sessionId: childSessionId,
        organizationId: v2OrganizationId,
        cloudAgentSessionScopeId: 'workspace_root',
        cloudAgentWorktreeId: v2WorktreeId,
        memberRootKiloSessionId: memberRootId,
      },
      2
    );
  });

  it('returns authoritative resolution on cache miss when the overlapped retirement read rejects', async () => {
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getScopedChildAccessWithEpoch: vi.fn(async () => ({ access: null, epoch: 2 })),
      putScopedChildValidated: vi.fn(async () => undefined),
    } as never);
    vi.mocked(readCommittedSessionRetirement).mockRejectedValue(
      new Error('retirement unavailable')
    );
    vi.mocked(resolveScopedChildSession).mockResolvedValue({
      kind: 'ok',
      rootScopeId: 'workspace_root',
      memberRootSessionId: memberRootId,
    });
    vi.mocked(handleDirectIngestRequest).mockResolvedValue({
      status: 200,
      body: { success: true },
    } as never);
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ data: [] }),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(resolveScopedChildSession).toHaveBeenCalledTimes(1);
    expect(handleDirectIngestRequest).toHaveBeenCalledTimes(1);
  });

  it('schedules scoped child cache population via waitUntil on a cache miss', async () => {
    const putDeferred = Promise.withResolvers<void>();
    const putScopedChildValidated = vi.fn(() => putDeferred.promise);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getScopedChildAccessWithEpoch: vi.fn(async () => ({ access: null, epoch: 4 })),
      putScopedChildValidated,
    } as never);
    vi.mocked(resolveScopedChildSession).mockResolvedValue({
      kind: 'ok',
      rootScopeId: 'workspace_root',
      memberRootSessionId: memberRootId,
    });
    vi.mocked(handleDirectIngestRequest).mockResolvedValue({
      status: 200,
      body: { success: true },
    } as never);
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/ingest?v=2`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ data: [] }),
      }),
      env,
      { waitUntil } as unknown as ExecutionContext
    );

    expect(response.status).toBe(200);
    expect(putScopedChildValidated).toHaveBeenCalledWith(
      {
        sessionId: childSessionId,
        organizationId: v2OrganizationId,
        cloudAgentSessionScopeId: 'workspace_root',
        cloudAgentWorktreeId: v2WorktreeId,
        memberRootKiloSessionId: memberRootId,
      },
      4
    );
    expect(waitUntil).toHaveBeenCalledTimes(2);
    const warmed = waitUntil.mock.calls[0]?.[0];
    let settled = false;
    void warmed?.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    putDeferred.resolve();
    await warmed;
    expect(settled).toBe(true);
  });

  it.each([
    { name: 'ingest', method: 'POST', suffix: '/ingest', body: JSON.stringify({ data: [] }) },
    { name: 'export', method: 'GET', suffix: '/export', body: undefined },
    {
      name: 'title',
      method: 'POST',
      suffix: '/title',
      body: JSON.stringify({ title: 'Renamed', generated: false }),
    },
  ])(
    'starts the legacy SSO read concurrently with v2 $name scoped resolution and keeps refusal ordering',
    async ({ method, suffix, body }) => {
      const cacheDeferred = Promise.withResolvers<{
        access: {
          sessionId: string;
          organizationId: string;
          cloudAgentSessionScopeId: string;
          cloudAgentWorktreeId: string;
          memberRootKiloSessionId: string;
        };
        epoch: number;
      }>();
      const getScopedChildAccessWithEpoch = vi.fn(() => cacheDeferred.promise);
      vi.mocked(getSessionAccessCacheDO).mockReturnValue({
        getScopedChildAccessWithEpoch,
        putScopedChildValidated: vi.fn(async () => undefined),
      } as never);
      const ssoDeferred = Promise.withResolvers<'sso_required'>();
      legacySso.checkLegacyOrganizationSso.mockReturnValue(ssoDeferred.promise);

      const pending = makeApp().fetch(
        new Request(`http://local/session/${childSessionId}${suffix}`, {
          method,
          headers: v2Headers(),
          ...(body === undefined ? {} : { body }),
        }),
        env
      );
      await vi.waitFor(() => {
        expect(getScopedChildAccessWithEpoch).toHaveBeenCalledTimes(1);
        expect(legacySso.checkLegacyOrganizationSso).toHaveBeenCalledTimes(1);
      });

      cacheDeferred.resolve({
        access: {
          sessionId: childSessionId,
          organizationId: v2OrganizationId,
          cloudAgentSessionScopeId: 'workspace_root',
          cloudAgentWorktreeId: v2WorktreeId,
          memberRootKiloSessionId: memberRootId,
        },
        epoch: 1,
      });
      ssoDeferred.resolve('sso_required');
      const response = await pending;
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ success: false, error: 'sso_required' });
    }
  );

  it.each([
    { name: 'ingest', method: 'POST', suffix: '/ingest', body: JSON.stringify({ data: [] }) },
    { name: 'export', method: 'GET', suffix: '/export', body: undefined },
    {
      name: 'title',
      method: 'POST',
      suffix: '/title',
      body: JSON.stringify({ title: 'Renamed', generated: false }),
    },
  ])(
    'returns 404 for denied v2 $name before surfacing an SSO refusal',
    async ({ method, suffix, body }) => {
      vi.mocked(getSessionAccessCacheDO).mockReturnValue({
        getScopedChildAccessWithEpoch: vi.fn(async () => ({ access: null, epoch: 1 })),
        putScopedChildValidated: vi.fn(async () => undefined),
      } as never);
      vi.mocked(resolveScopedChildSession).mockResolvedValue({ kind: 'denied' });
      legacySso.checkLegacyOrganizationSso.mockResolvedValue('sso_required');

      const response = await makeApp().fetch(
        new Request(`http://local/session/${childSessionId}${suffix}`, {
          method,
          headers: v2Headers(),
          ...(body === undefined ? {} : { body }),
        }),
        env
      );

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({
        success: false,
        error: 'session_not_found',
      });
      expect(legacySso.checkLegacyOrganizationSso).toHaveBeenCalledTimes(1);
    }
  );

  it('reuses the bounded scoped child cache for v2 export without a database resolution', async () => {
    const getScopedChildAccessWithEpoch = vi.fn(async () => ({
      access: {
        sessionId: childSessionId,
        organizationId: v2OrganizationId,
        cloudAgentSessionScopeId: 'workspace_root',
        cloudAgentWorktreeId: v2WorktreeId,
        memberRootKiloSessionId: memberRootId,
      },
      epoch: 3,
    }));
    const putScopedChildValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getScopedChildAccessWithEpoch,
      putScopedChildValidated,
    } as never);
    vi.mocked(getSessionExport).mockResolvedValue({
      status: 'ok',
      stream: new Blob(['{"events":[]}']).stream(),
    });

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/export`, {
        method: 'GET',
        headers: v2Headers(),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(getScopedChildAccessWithEpoch).toHaveBeenCalledTimes(1);
    expect(readCommittedSessionRetirement).toHaveBeenCalledTimes(1);
    expect(resolveScopedChildSession).not.toHaveBeenCalled();
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(getSessionExport).toHaveBeenCalledWith(env, childSessionId, 'usr_test', {
      executionContext: undefined,
      verifiedSession: {
        kiloSessionId: childSessionId,
        organizationId: v2OrganizationId,
        cloudAgentSessionScopeId: 'workspace_root',
      },
    });
    expect(putScopedChildValidated).not.toHaveBeenCalled();
  });

  it('reuses the bounded scoped child cache for v2 title without re-resolving ancestry', async () => {
    const getScopedChildAccessWithEpoch = vi.fn(async () => ({
      access: {
        sessionId: childSessionId,
        organizationId: v2OrganizationId,
        cloudAgentSessionScopeId: 'workspace_root',
        cloudAgentWorktreeId: v2WorktreeId,
        memberRootKiloSessionId: memberRootId,
      },
      epoch: 3,
    }));
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getScopedChildAccessWithEpoch,
      putScopedChildValidated: vi.fn(async () => undefined),
    } as never);
    const existing = persistedRow({
      title: null,
      cloud_agent_worktree_id: v2WorktreeId,
      organization_id: v2OrganizationId,
    });
    const { db, updateSets } = makeDb([[existing]], [], [{ ...existing, title: 'Renamed' }]);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/title`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ title: 'Renamed', generated: false }),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(getScopedChildAccessWithEpoch).toHaveBeenCalledTimes(1);
    expect(readCommittedSessionRetirement).toHaveBeenCalledTimes(1);
    expect(resolveScopedChildSession).not.toHaveBeenCalled();
    expect(updateSets).toContainEqual({ title: 'Renamed', updated_at: existing.updated_at });
  });

  it('skips session access resolution for a verified export session and enforces expected organization matching', async () => {
    const { getSessionExport: actualGetSessionExport } = await vi.importActual<
      typeof SessionExportModule
    >('../services/session-export');
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValue(null);
    const stream = new Blob(['{"events":[]}']).stream();
    const getAllStream = vi.fn(async () => stream);
    vi.mocked(getSessionIngestDO).mockReturnValue({ getAllStream } as never);
    const verifiedSession = {
      kiloSessionId: childSessionId,
      organizationId: v2OrganizationId,
      cloudAgentSessionScopeId: 'workspace_root',
    };
    vi.mocked(verifyVerifiedKiloSessionAccess).mockResolvedValue(verifiedSession);

    await expect(
      actualGetSessionExport(env, childSessionId, 'usr_test', {
        verifiedSession,
        expectedOrganizationId: v2OrganizationId.toUpperCase(),
      })
    ).resolves.toEqual({ status: 'ok', stream });
    expect(resolveAccessibleKiloSession).not.toHaveBeenCalled();
    expect(verifyVerifiedKiloSessionAccess).toHaveBeenCalledWith(env, {
      kiloUserId: 'usr_test',
      sessionId: childSessionId,
      verifiedSession,
    });
    expect(getAllStream).toHaveBeenCalledTimes(1);

    await expect(
      actualGetSessionExport(env, childSessionId, 'usr_test', {
        verifiedSession,
        expectedOrganizationId: '44444444-4444-4444-8444-444444444444',
      })
    ).resolves.toEqual({ status: 'session_not_found' });
    expect(getAllStream).toHaveBeenCalledTimes(1);

    await expect(
      actualGetSessionExport(env, childSessionId, 'usr_test', {
        verifiedSession,
        personalOnly: true,
      })
    ).resolves.toEqual({ status: 'session_not_found' });
    expect(resolveAccessibleKiloSession).toHaveBeenCalledTimes(1);
  });

  it('returns session_not_found when live verification rejects a verified export session', async () => {
    const { getSessionExport: actualGetSessionExport } = await vi.importActual<
      typeof SessionExportModule
    >('../services/session-export');
    vi.mocked(verifyVerifiedKiloSessionAccess).mockResolvedValue(null);
    const getAllStream = vi.fn(async () => new Blob(['{"events":[]}']).stream());
    vi.mocked(getSessionIngestDO).mockReturnValue({ getAllStream } as never);

    await expect(
      actualGetSessionExport(env, childSessionId, 'usr_test', {
        verifiedSession: {
          kiloSessionId: childSessionId,
          organizationId: v2OrganizationId,
          cloudAgentSessionScopeId: 'workspace_root',
        },
      })
    ).resolves.toEqual({ status: 'session_not_found' });
    expect(getAllStream).not.toHaveBeenCalled();
  });

  it('checks legacy SSO concurrently with the create epoch before opening a transaction', async () => {
    const epochDeferred = Promise.withResolvers<number>();
    const getInvalidationEpoch = vi.fn(() => epochDeferred.promise);
    const putValidated = vi.fn(async () => undefined);
    const putScopedChildValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch,
      putValidated,
      putScopedChildValidated,
    } as never);
    const ssoDeferred = Promise.withResolvers<'sso_required'>();
    legacySso.checkLegacyOrganizationSso.mockReturnValue(ssoDeferred.promise);
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const pending = makeApp().fetch(createRequest(v2Headers()), env);
    await vi.waitFor(() => {
      expect(getInvalidationEpoch).toHaveBeenCalledTimes(1);
      expect(legacySso.checkLegacyOrganizationSso).toHaveBeenCalledTimes(1);
    });
    expect(db.transaction).not.toHaveBeenCalled();

    ssoDeferred.resolve('sso_required');
    const response = await pending;
    expect(response.status).toBe(403);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(resolveScopedCreateParent).not.toHaveBeenCalled();
    expect(putValidated).not.toHaveBeenCalled();
    expect(putScopedChildValidated).not.toHaveBeenCalled();
    epochDeferred.resolve(7);
    await Promise.resolve();
  });

  it('creates a v2 child when acquiring the cache stub for warm-up fails', async () => {
    vi.mocked(resolveScopedCreateParent).mockResolvedValue({
      kind: 'ok',
      parent: rootParentRow(),
      memberRoot: {
        sessionId: memberRootId,
        parentSessionId: null,
        cloudAgentSessionId: 'workspace_root',
        cloudAgentSessionScopeId: 'workspace_root',
      },
      memberRootScopeId: 'workspace_root',
    });
    const created = persistedRow({
      parent_session_id: memberRootId,
      organization_id: v2OrganizationId,
      cloud_agent_session_scope_id: 'workspace_root',
      cloud_agent_worktree_id: v2WorktreeId,
    });
    const { db } = makeDb([[{ sessionId: memberRootId }], []], [created]);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    vi.mocked(getSessionAccessCacheDO)
      .mockReturnValueOnce({
        getInvalidationEpoch: vi.fn(async () => 5),
      } as never)
      .mockImplementationOnce(() => {
        throw new Error('cache stub unavailable');
      });

    const response = await makeApp().fetch(createRequest(v2Headers()), env);

    expect(response.status).toBe(200);
  });

  it('runs both post-create cache warm-ups in parallel via executionContext.waitUntil', async () => {
    vi.mocked(resolveScopedCreateParent).mockResolvedValue({
      kind: 'ok',
      parent: rootParentRow(),
      memberRoot: {
        sessionId: memberRootId,
        parentSessionId: null,
        cloudAgentSessionId: 'workspace_root',
        cloudAgentSessionScopeId: 'workspace_root',
      },
      memberRootScopeId: 'workspace_root',
    });
    const created = persistedRow({
      parent_session_id: memberRootId,
      organization_id: v2OrganizationId,
      cloud_agent_session_scope_id: 'workspace_root',
      cloud_agent_worktree_id: v2WorktreeId,
    });
    const { db } = makeDb([[{ sessionId: memberRootId }], []], [created]);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const accessDeferred = Promise.withResolvers<void>();
    const childDeferred = Promise.withResolvers<void>();
    const putValidated = vi.fn(() => accessDeferred.promise);
    const putScopedChildValidated = vi.fn(() => childDeferred.promise);
    const cacheLookup = vi.mocked(getSessionAccessCacheDO);
    cacheLookup.mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 5),
      putValidated,
      putScopedChildValidated,
    } as never);
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();

    const response = await makeApp().fetch(createRequest(v2Headers()), env, {
      waitUntil,
    } as unknown as ExecutionContext);

    expect(response.status).toBe(200);
    expect(putValidated).toHaveBeenCalledWith(
      {
        sessionId: childSessionId,
        organizationId: v2OrganizationId,
        cloudAgentSessionScopeId: 'workspace_root',
      },
      5
    );
    expect(putScopedChildValidated).toHaveBeenCalledWith(
      {
        sessionId: childSessionId,
        organizationId: v2OrganizationId,
        cloudAgentSessionScopeId: 'workspace_root',
        cloudAgentWorktreeId: v2WorktreeId,
        memberRootKiloSessionId: memberRootId,
      },
      5
    );
    expect(cacheLookup).toHaveBeenCalledTimes(2);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    const warm = waitUntil.mock.calls[0]?.[0];
    let settled = false;
    void warm?.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    accessDeferred.resolve();
    childDeferred.resolve();
    await warm;
    expect(settled).toBe(true);
  });

  it('exports a child only after the child predicate passes', async () => {
    vi.mocked(resolveScopedChildSession).mockResolvedValue({
      kind: 'ok',
      rootScopeId: 'workspace_root',
      memberRootSessionId: memberRootId,
    });
    vi.mocked(getSessionExport).mockResolvedValue({
      status: 'ok',
      stream: new Blob(['{"events":[]}']).stream(),
    });
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/export`, {
        method: 'GET',
        headers: v2Headers(),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(getSessionExport).toHaveBeenCalledWith(env, childSessionId, 'usr_test', {
      executionContext: undefined,
      verifiedSession: {
        kiloSessionId: childSessionId,
        organizationId: v2OrganizationId,
        cloudAgentSessionScopeId: 'workspace_root',
      },
    });
  });

  it('denies v2 export when the child predicate fails without reading the export', async () => {
    vi.mocked(resolveScopedChildSession).mockResolvedValue({ kind: 'denied' });
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/export`, {
        method: 'GET',
        headers: v2Headers(),
      }),
      env
    );

    expect(response.status).toBe(404);
    expect(getSessionExport).not.toHaveBeenCalled();
  });

  it('bounds the body the route parses', async () => {
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/title`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ title: 'x'.repeat(2000), generated: false }),
      }),
      env
    );

    expect(response.status).toBe(413);
    expect(resolveScopedChildSession).not.toHaveBeenCalled();
  });

  it('bounds the JSON body on scoped session creation', async () => {
    const { db } = makeDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ sessionId: childSessionId, padding: 'x'.repeat(3000) }),
      }),
      env
    );

    expect(response.status).toBe(413);
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('skips org-scoped post-create cache warm-ups when reading the invalidation epoch fails and rejects stale warm-ups after revocation', async () => {
    vi.mocked(resolveScopedCreateParent).mockResolvedValue({
      kind: 'ok',
      parent: rootParentRow(),
      memberRoot: {
        sessionId: memberRootId,
        parentSessionId: null,
        cloudAgentSessionId: 'workspace_root',
        cloudAgentSessionScopeId: 'workspace_root',
      },
      memberRootScopeId: 'workspace_root',
    });
    const created = persistedRow({
      parent_session_id: memberRootId,
      organization_id: v2OrganizationId,
      cloud_agent_session_scope_id: 'workspace_root',
      cloud_agent_worktree_id: v2WorktreeId,
    });

    // Epoch read failure skips both org-scoped warm-ups.
    const skippedPut = vi.fn(async () => undefined);
    const skippedChildPut = vi.fn(async () => undefined);
    vi.mocked(getWorkerDb).mockReturnValue(
      makeDb([[{ sessionId: memberRootId }], []], [created]).db as never
    );
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => {
        throw new Error('cache DO unavailable');
      }),
      putValidated: skippedPut,
      putScopedChildValidated: skippedChildPut,
    } as never);
    const failRes = await makeApp().fetch(createRequest(v2Headers()), env);
    expect(failRes.status).toBe(200);
    expect(skippedPut).not.toHaveBeenCalled();
    expect(skippedChildPut).not.toHaveBeenCalled();

    // Revocation between pre-create epoch read and post-create warm-up rejects both writes.
    let liveEpoch = 8;
    const cachedAccess = new Map<string, unknown>();
    const cachedChildren = new Map<string, unknown>();
    const { db } = makeDb([[{ sessionId: memberRootId }], []], [created]);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const putValidated = vi.fn(async (entry: { sessionId: string }, expectedEpoch?: number) => {
      if (expectedEpoch !== undefined && expectedEpoch !== liveEpoch) return;
      cachedAccess.set(entry.sessionId, entry);
    });
    const putScopedChildValidated = vi.fn(
      async (entry: { sessionId: string }, expectedEpoch?: number) => {
        if (expectedEpoch !== undefined && expectedEpoch !== liveEpoch) return;
        cachedChildren.set(entry.sessionId, entry);
      }
    );
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => {
        const snapshot = liveEpoch;
        liveEpoch += 1;
        return snapshot;
      }),
      putValidated,
      putScopedChildValidated,
    } as never);

    const revokedRes = await makeApp().fetch(createRequest(v2Headers()), env);
    expect(revokedRes.status).toBe(200);
    expect(putValidated).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: childSessionId }),
      8
    );
    expect(putScopedChildValidated).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: childSessionId }),
      8
    );
    expect(cachedAccess.size).toBe(0);
    expect(cachedChildren.size).toBe(0);
  });

  it('renames a child only after the child predicate passes', async () => {
    vi.mocked(resolveScopedChildSession).mockResolvedValue({
      kind: 'ok',
      rootScopeId: 'workspace_root',
      memberRootSessionId: memberRootId,
    });
    const existing = persistedRow({
      title: null,
      cloud_agent_worktree_id: v2WorktreeId,
      organization_id: v2OrganizationId,
    });
    const { db, updateSets, updateConditions } = makeDb(
      [[existing]],
      [],
      [{ ...existing, title: 'Renamed' }]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/title`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ title: 'Renamed', generated: false }),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(updateSets).toContainEqual({ title: 'Renamed', updated_at: existing.updated_at });
    expect(updateConditions).toHaveLength(1);
    expect(queryOf(updateConditions[0]).sql).toBe(expectedTitleWhereSql(v2OrganizationId));
    expect(queryOf(updateConditions[0]).params).toEqual([
      childSessionId,
      'usr_test',
      'usr_test',
      'usr_test',
      'owner',
      'admin',
      'billing_manager',
      'usr_test',
      v2OrganizationId,
      v2WorktreeId,
      'workspace_root',
    ]);
  });

  it('scopes a personal title update by owner, worktree, and root scope id', async () => {
    vi.mocked(resolveScopedChildSession).mockResolvedValue({
      kind: 'ok',
      rootScopeId: 'workspace_root',
      memberRootSessionId: memberRootId,
    });
    const existing = persistedRow({
      title: null,
      organization_id: null,
      cloud_agent_worktree_id: v2WorktreeId,
    });
    const { db, updateConditions } = makeDb([[existing]], [], [{ ...existing, title: 'Renamed' }]);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/title`, {
        method: 'POST',
        headers: v2Headers({ [cloudAgentSessionScopeV2Headers.expectedOrganization]: 'personal' }),
        body: JSON.stringify({ title: 'Renamed', generated: false }),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(updateConditions).toHaveLength(1);
    expect(queryOf(updateConditions[0]).sql).toBe(expectedTitleWhereSql(null));
    expect(queryOf(updateConditions[0]).params).toEqual([
      childSessionId,
      'usr_test',
      'usr_test',
      'usr_test',
      'owner',
      'admin',
      'billing_manager',
      'usr_test',
      v2WorktreeId,
      'workspace_root',
    ]);
  });

  it('denies v2 title when the child predicate fails', async () => {
    vi.mocked(resolveScopedChildSession).mockResolvedValue({ kind: 'denied' });
    const { db, updateSets } = makeDb([], [], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${childSessionId}/title`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ title: 'Renamed', generated: false }),
      }),
      env
    );

    expect(response.status).toBe(404);
    expect(updateSets).toHaveLength(0);
  });
});
