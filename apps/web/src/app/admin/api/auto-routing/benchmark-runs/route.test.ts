import { NextRequest } from 'next/server';
import type { User } from '@kilocode/db';
import { startBenchmarkRun } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client';
import { addAdminAuditMetadata } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client', () => ({
  listBenchmarkRuns: jest.fn(),
  startBenchmarkRun: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/admin/admin-action-audit', () => ({
  auditedAdminRoute: (_spec: unknown, handler: unknown) => handler,
  addAdminAuditMetadata: jest.fn(),
  setAdminAuditActor: jest.fn(),
}));

import { POST } from './route';

const mockGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockStartBenchmarkRun = jest.mocked(startBenchmarkRun);
const mockAddAdminAuditMetadata = jest.mocked(addAdminAuditMetadata);

function adminUserFixture(): User {
  return { id: 'admin_123', google_user_email: 'admin@example.com' } as Partial<User> as User;
}

function postRequest(body: unknown) {
  return POST(
    new NextRequest('https://example.test/admin/api/auto-routing/benchmark-runs', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  );
}

describe('POST /admin/api/auto-routing/benchmark-runs', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuth.mockResolvedValue({
      user: adminUserFixture(),
      authFailedResponse: null,
    });
    mockStartBenchmarkRun.mockResolvedValue({
      status: 200,
      body: {
        runId: 'run-1',
        enqueuedModels: 0,
        skippedModels: [],
        startedRuns: [],
        drainErrors: [],
      },
    });
  });

  it('audits and forwards the default router for classifier runs', async () => {
    const response = await postRequest({ kind: 'classifier', router: 'frontier' });
    expect(response.status).toBe(200);
    expect(mockAddAdminAuditMetadata).toHaveBeenCalledWith({
      kind: 'classifier',
      force: false,
      queue: 'platform',
      router: 'efficient',
    });
    expect(mockStartBenchmarkRun).toHaveBeenCalledWith(
      'classifier',
      false,
      'platform',
      'efficient'
    );
  });

  it('audits and forwards the requested router for decider runs', async () => {
    const response = await postRequest({ kind: 'decider', router: 'frontier' });
    expect(response.status).toBe(200);
    expect(mockAddAdminAuditMetadata).toHaveBeenCalledWith({
      kind: 'decider',
      force: false,
      queue: 'platform',
      router: 'frontier',
    });
    expect(mockStartBenchmarkRun).toHaveBeenCalledWith('decider', false, 'platform', 'frontier');
  });
});
