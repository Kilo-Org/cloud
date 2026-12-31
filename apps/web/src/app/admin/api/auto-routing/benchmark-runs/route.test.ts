// @jest-needs-db
import { NextRequest } from 'next/server';
import type { User } from '@kilocode/db';
import {
  listBenchmarkRuns,
  startBenchmarkRun,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client';
import {
  setAdminActionSinkForTest,
  type AdminActionEvent,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client', () => ({
  listBenchmarkRuns: jest.fn(),
  startBenchmarkRun: jest.fn(),
}));

import { POST } from './route';

const mockGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockStartBenchmarkRun = jest.mocked(startBenchmarkRun);
const mockListBenchmarkRuns = jest.mocked(listBenchmarkRuns);

// Test-fixture boundary: only the fields the route actually reads.
function adminUserFixture(): User {
  return { id: 'admin_123', google_user_email: 'admin@example.com' } as Partial<User> as User;
}

function postRequest(body: unknown, query = '') {
  return new NextRequest(`https://example.test/admin/api/auto-routing/benchmark-runs${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const startedResponse = {
  runId: 'run-1',
  enqueuedModels: 1,
  skippedModels: [],
  startedRuns: [],
  drainErrors: [],
};

describe('POST /admin/api/auto-routing/benchmark-runs', () => {
  const actionEvents: AdminActionEvent[] = [];

  beforeEach(() => {
    jest.clearAllMocks();
    actionEvents.length = 0;
    setAdminActionSinkForTest(event => actionEvents.push(event));
    mockGetUserFromAuth.mockResolvedValue({
      user: adminUserFixture(),
      authFailedResponse: null,
    });
    mockStartBenchmarkRun.mockResolvedValue({ status: 200, body: startedResponse });
    mockListBenchmarkRuns.mockResolvedValue({ status: 200, body: { runs: [], runningRunIds: [] } });
  });

  afterEach(() => {
    setAdminActionSinkForTest(null);
  });

  it('records and forwards the default router for a classifier frontier request', async () => {
    const response = await POST(
      postRequest({ kind: 'classifier', force: false, queue: 'platform', router: 'frontier' })
    );

    expect(response.status).toBe(200);
    expect(mockStartBenchmarkRun).toHaveBeenCalledWith(
      'classifier',
      false,
      'platform',
      'efficient'
    );
    expect(actionEvents.at(-1)).toMatchObject({
      outcome: 'success',
      metadata: { kind: 'classifier', force: false, queue: 'platform', router: 'efficient' },
    });
  });

  it('forwards a query-only decider router', async () => {
    const response = await POST(
      postRequest({ kind: 'decider', force: false, queue: 'platform' }, '?router=frontier')
    );

    expect(response.status).toBe(200);
    expect(mockStartBenchmarkRun).toHaveBeenCalledWith('decider', false, 'platform', 'frontier');
    expect(actionEvents.at(-1)).toMatchObject({
      metadata: { router: 'frontier' },
    });
  });

  it('forwards a body-only decider router and a matching query router', async () => {
    await POST(
      postRequest({ kind: 'decider', force: false, queue: 'platform', router: 'frontier' })
    );
    expect(mockStartBenchmarkRun).toHaveBeenLastCalledWith(
      'decider',
      false,
      'platform',
      'frontier'
    );

    await POST(
      postRequest(
        { kind: 'decider', force: false, queue: 'platform', router: 'frontier' },
        '?router=frontier'
      )
    );
    expect(mockStartBenchmarkRun).toHaveBeenLastCalledWith(
      'decider',
      false,
      'platform',
      'frontier'
    );
  });

  it('rejects conflicting explicit query and body routers without starting a run', async () => {
    const response = await POST(
      postRequest(
        { kind: 'decider', force: false, queue: 'platform', router: 'efficient' },
        '?router=frontier'
      )
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Conflicting router' });
    expect(mockStartBenchmarkRun).not.toHaveBeenCalled();
  });

  it('rejects an invalid query router without starting a run', async () => {
    const response = await POST(
      postRequest({ kind: 'decider', force: false, queue: 'platform' }, '?router=unknown')
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid router' });
    expect(mockStartBenchmarkRun).not.toHaveBeenCalled();
  });
});
