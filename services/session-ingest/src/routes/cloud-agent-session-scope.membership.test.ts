import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as WorkerUtils from '@kilocode/worker-utils';
import type * as SessionCreationFenceModule from '../services/session-creation-fence';
import type * as SessionTitleModule from '../services/session-title';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
}));

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('../dos/SessionAccessCacheDO', () => ({ getSessionAccessCacheDO: vi.fn() }));
vi.mock('../dos/SessionIngestDO', () => ({
  getSessionIngestDO: vi.fn(() => ({ isRetired: vi.fn(async () => false) })),
}));
vi.mock('../ingest/direct-ingest', () => ({ handleDirectIngestRequest: vi.fn() }));
vi.mock('../services/session-access', () => ({
  resolveAccessibleKiloSession: vi.fn(),
  verifyVerifiedKiloSessionAccess: vi.fn(),
}));
vi.mock('../services/session-export', () => ({ getSessionExport: vi.fn() }));
vi.mock('../services/session-title', async importOriginal => ({
  ...(await importOriginal<typeof SessionTitleModule>()),
  applyReportedSessionTitle: vi.fn(),
}));
vi.mock('../services/user-session-admission', () => ({
  canCreateCliSessionForUser: vi.fn(),
}));
vi.mock('../services/session-creation-fence', async importOriginal => ({
  ...(await importOriginal<typeof SessionCreationFenceModule>()),
  readCommittedSessionRetirement: vi.fn(),
}));
vi.mock('../session-events', () => ({
  mapSessionEventRow: vi.fn(),
  notifyUserSessionEvent: vi.fn(),
}));

const workerUtils = vi.hoisted(() => ({ hasOrganizationAccess: vi.fn() }));
vi.mock('@kilocode/worker-utils', async importOriginal => ({
  ...(await importOriginal<typeof WorkerUtils>()),
  hasOrganizationAccess: workerUtils.hasOrganizationAccess,
}));

import { getWorkerDb } from '@kilocode/db/client';
import {
  cloudAgentSessionScopeHeaders,
  cloudAgentSessionScopeV2Headers,
} from '@kilocode/session-ingest-contracts';
import { getSessionAccessCacheDO } from '../dos/SessionAccessCacheDO';
import { handleDirectIngestRequest } from '../ingest/direct-ingest';
import { getSessionExport } from '../services/session-export';
import { applyReportedSessionTitle } from '../services/session-title';
import { readCommittedSessionRetirement } from '../services/session-creation-fence';
import { cloudAgentSessionScopeApi } from './cloud-agent-session-scope';

// The worktree-scope module is deliberately not mocked: these requests run the
// real `resolveScopedChildSession` against a fake database, so the route's 404
// depends on the same ancestry check that guards session-ingest.
const memberRootId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const memberRootParentId = 'ses_dddddddddddddddddddddddddd';
const outsiderId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
const env = { HYPERDRIVE: { connectionString: 'postgres://test' } } as never;

const outsiderRow = {
  sessionId: outsiderId,
  parentSessionId: memberRootParentId,
  organizationId: null,
  cloudAgentSessionId: null,
  cloudAgentSessionScopeId: 'workspace_22222222-2222-4222-8222-222222222222',
  cloudAgentWorktreeId: worktreeId,
};

const foreignRootRow = {
  sessionId: 'ses_eeeeeeeeeeeeeeeeeeeeeeeeee',
  parentSessionId: null,
  cloudAgentSessionId: null,
  cloudAgentSessionScopeId: outsiderRow.cloudAgentSessionScopeId,
  cloudAgentWorktreeId: worktreeId,
};

const memberRootRow = {
  sessionId: memberRootId,
  parentSessionId: null,
  cloudAgentSessionId: null,
  cloudAgentSessionScopeId: outsiderRow.cloudAgentSessionScopeId,
  cloudAgentWorktreeId: worktreeId,
};

function makeApp() {
  const app = new Hono<{ Bindings: Record<string, unknown>; Variables: { user_id: string } }>();
  app.use('*', async (c, next) => {
    c.set('user_id', 'usr_test');
    await next();
  });
  app.route('/', cloudAgentSessionScopeApi);
  return app;
}

function v2Headers() {
  return {
    'Content-Type': 'application/json',
    [cloudAgentSessionScopeHeaders.protocolVersion]: '2',
    [cloudAgentSessionScopeV2Headers.worktreeId]: worktreeId,
    [cloudAgentSessionScopeV2Headers.expectedOrganization]: 'personal',
    [cloudAgentSessionScopeV2Headers.memberRootKiloSessionIds]: memberRootId,
  };
}

type ResolutionTarget = {
  sessionId: string;
  parentSessionId: string | null;
  organizationId?: string | null;
  cloudAgentSessionId: string | null;
  cloudAgentSessionScopeId: string | null;
  cloudAgentWorktreeId: string | null;
};

function resolutionRow(
  target: ResolutionTarget,
  root: ResolutionTarget | null = null
): Record<string, unknown> {
  return {
    targetSessionId: target.sessionId,
    targetParentSessionId: target.parentSessionId,
    targetOrganizationId: target.organizationId ?? null,
    targetCloudAgentSessionId: target.cloudAgentSessionId,
    targetCloudAgentSessionScopeId: target.cloudAgentSessionScopeId,
    targetCloudAgentWorktreeId: target.cloudAgentWorktreeId,
    rootSessionId: root?.sessionId ?? null,
    rootParentSessionId: null,
    rootCloudAgentSessionId: root?.cloudAgentSessionId ?? null,
    rootCloudAgentSessionScopeId: root?.cloudAgentSessionScopeId ?? null,
  };
}

function makeDb(options: { resolutionRows: unknown[] }) {
  const rows = [...options.resolutionRows];
  const select = vi.fn(() => {
    throw new Error('scoped resolution must not execute a separate select');
  });
  const execute = vi.fn(async () => ({ rows: rows.shift() ?? [] }));
  return { select, execute };
}

describe('Cloud Agent session scope membership on the v2 route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    workerUtils.hasOrganizationAccess.mockResolvedValue(true);
    vi.mocked(readCommittedSessionRetirement).mockResolvedValue(false);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getScopedChildAccessWithEpoch: vi.fn(async () => ({ access: null, epoch: 0 })),
      putScopedChildValidated: vi.fn(async () => undefined),
    } as never);
  });

  it.each([
    { name: 'ingest', method: 'POST', suffix: '/ingest', body: undefined },
    { name: 'export', method: 'GET', suffix: '/export', body: undefined },
    {
      name: 'title',
      method: 'POST',
      suffix: '/title',
      body: JSON.stringify({ title: 'Reported title', generated: false }),
    },
  ])(
    'answers 404 for $name of a session whose ancestry reaches a different root, without writing',
    async ({ method, suffix, body }) => {
      const fake = makeDb({ resolutionRows: [[resolutionRow(outsiderRow, foreignRootRow)]] });
      vi.mocked(getWorkerDb).mockReturnValue(fake as never);

      const response = await makeApp().fetch(
        new Request(`http://local/session/${outsiderId}${suffix}`, {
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
      // The combined lookup returned a root, so the denial is authorization
      // and not an absent row.
      expect(fake.select).not.toHaveBeenCalled();
      expect(fake.execute).toHaveBeenCalledTimes(1);
      expect(handleDirectIngestRequest).not.toHaveBeenCalled();
      expect(getSessionExport).not.toHaveBeenCalled();
      expect(applyReportedSessionTitle).not.toHaveBeenCalled();
    }
  );

  it.each([
    { name: 'ingest', method: 'POST', suffix: '/ingest', body: undefined },
    { name: 'export', method: 'GET', suffix: '/export', body: undefined },
    {
      name: 'title',
      method: 'POST',
      suffix: '/title',
      body: JSON.stringify({ title: 'Reported title', generated: false }),
    },
  ])('answers 404 for $name of an unknown session', async ({ method, suffix, body }) => {
    const fake = makeDb({ resolutionRows: [] });
    vi.mocked(getWorkerDb).mockReturnValue(fake as never);

    const response = await makeApp().fetch(
      new Request(`http://local/session/${outsiderId}${suffix}`, {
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
    expect(handleDirectIngestRequest).not.toHaveBeenCalled();
    expect(getSessionExport).not.toHaveBeenCalled();
    expect(applyReportedSessionTitle).not.toHaveBeenCalled();
  });

  it('reaches the write for ingest and export of a descendant of the asserted member root', async () => {
    const fake = makeDb({
      resolutionRows: [
        [resolutionRow(outsiderRow, memberRootRow)],
        [resolutionRow(outsiderRow, memberRootRow)],
      ],
    });
    vi.mocked(getWorkerDb).mockReturnValue(fake as never);
    vi.mocked(handleDirectIngestRequest).mockResolvedValue({
      status: 200,
      body: { success: true },
    } as never);
    vi.mocked(getSessionExport).mockResolvedValue({
      status: 'ok',
      stream: new Blob(['{"events":[]}']).stream(),
    } as never);

    const ingestResponse = await makeApp().fetch(
      new Request(`http://local/session/${outsiderId}/ingest`, {
        method: 'POST',
        headers: v2Headers(),
        body: JSON.stringify({ data: [] }),
      }),
      env
    );
    const exportResponse = await makeApp().fetch(
      new Request(`http://local/session/${outsiderId}/export`, {
        method: 'GET',
        headers: v2Headers(),
      }),
      env
    );

    expect(ingestResponse.status).toBe(200);
    expect(exportResponse.status).toBe(200);
    expect(handleDirectIngestRequest).toHaveBeenCalledTimes(1);
    expect(getSessionExport).toHaveBeenCalledTimes(1);
  });
});
