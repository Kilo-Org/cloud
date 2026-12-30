import { NextRequest } from 'next/server';
import type { User } from '@kilocode/db';
import {
  addAdminAuditMetadata,
  setAdminAuditActor,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { startBenchmarkRun } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/admin/admin-action-audit', () => ({
  auditedAdminRoute: (_spec: unknown, handler: (...args: unknown[]) => Promise<Response>) =>
    handler,
  addAdminAuditMetadata: jest.fn(),
  setAdminAuditActor: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client', () => ({
  startBenchmarkRun: jest.fn(),
}));

import { POST } from './route';

const mockGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockStartBenchmarkRun = jest.mocked(startBenchmarkRun);
const mockAddAdminAuditMetadata = jest.mocked(addAdminAuditMetadata);
const mockSetAdminAuditActor = jest.mocked(setAdminAuditActor);

// Test-fixture boundary: only the fields the route actually reads.
function adminUserFixture(): User {
  return { id: 'admin_123', google_user_email: 'admin@example.com' } as Partial<User> as User;
}

function postRun(body: unknown) {
  return POST(
    new NextRequest('https://example.test/admin/api/auto-routing/benchmark-runs', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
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
      body: { runId: null, enqueuedModels: 0, skippedModels: [], startedRuns: [], drainErrors: [] },
    });
  });

  it('records and forwards the default router for a classifier run with frontier requested', async () => {
    const response = await postRun({
      kind: 'classifier',
      force: true,
      queue: 'platform',
      router: 'frontier',
    });

    expect(response.status).toBe(200);
    expect(mockSetAdminAuditActor).toHaveBeenCalledWith(adminUserFixture());
    expect(mockAddAdminAuditMetadata).toHaveBeenCalledWith({
      kind: 'classifier',
      force: true,
      queue: 'platform',
      router: 'efficient',
    });
    expect(mockStartBenchmarkRun).toHaveBeenCalledWith('classifier', true, 'platform', 'efficient');
  });

  it('preserves the requested router for a decider run', async () => {
    const response = await postRun({
      kind: 'decider',
      force: false,
      queue: 'both',
      router: 'frontier',
    });

    expect(response.status).toBe(200);
    expect(mockAddAdminAuditMetadata).toHaveBeenCalledWith({
      kind: 'decider',
      force: false,
      queue: 'both',
      router: 'frontier',
    });
    expect(mockStartBenchmarkRun).toHaveBeenCalledWith('decider', false, 'both', 'frontier');
  });
});
