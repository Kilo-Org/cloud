// @jest-needs-db
import { NextRequest, NextResponse } from 'next/server';
import type { User } from '@kilocode/db';
import {
  getBenchmarkRegistry,
  requeueBenchmarkRegistry,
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
  getBenchmarkRegistry: jest.fn(),
  requeueBenchmarkRegistry: jest.fn(),
}));

import { POST } from './route';

const mockGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockRequeue = jest.mocked(requeueBenchmarkRegistry);
const mockGetRegistry = jest.mocked(getBenchmarkRegistry);

// Test-fixture boundary: only the fields the route actually reads.
function adminUserFixture(): User {
  return { id: 'admin_123', google_user_email: 'admin@kilocode.ai' } as Partial<User> as User;
}

function postRequest(body: string) {
  return new NextRequest('http://localhost:3000/admin/api/auto-routing/benchmark-registry', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

describe('POST /admin/api/auto-routing/benchmark-registry', () => {
  const actionEvents: AdminActionEvent[] = [];

  beforeEach(() => {
    jest.clearAllMocks();
    actionEvents.length = 0;
    setAdminActionSinkForTest(event => actionEvents.push(event));
    mockGetUserFromAuth.mockResolvedValue({
      user: adminUserFixture(),
      authFailedResponse: null,
    });
    mockRequeue.mockResolvedValue({ status: 200, body: { requeued: 3 } });
  });

  afterEach(() => {
    setAdminActionSinkForTest(null);
  });

  it('forwards ignoreBackoff, audits it, and returns the worker result', async () => {
    const response = await POST(
      postRequest(JSON.stringify({ scope: 'platform', router: 'frontier', ignoreBackoff: true }))
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ requeued: 3 });
    expect(mockRequeue).toHaveBeenCalledWith('platform', 'frontier', { ignoreBackoff: true });
    expect(actionEvents.at(-1)).toMatchObject({
      outcome: 'success',
      metadata: { scope: 'platform', router: 'frontier', ignoreBackoff: true },
    });
  });

  it('defaults the router and ignoreBackoff when the body omits them', async () => {
    const response = await POST(postRequest(JSON.stringify({ scope: 'both' })));

    expect(response.status).toBe(200);
    expect(mockRequeue).toHaveBeenCalledWith('both', 'efficient', { ignoreBackoff: false });
    expect(actionEvents.at(-1)).toMatchObject({
      metadata: { scope: 'both', router: 'efficient', ignoreBackoff: false },
    });
  });

  it('passes a worker refusal through with its status', async () => {
    mockRequeue.mockResolvedValue({ status: 503, body: { error: 'D1 unavailable' } });

    const response = await POST(postRequest(JSON.stringify({ scope: 'platform' })));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'D1 unavailable' });
    expect(actionEvents.at(-1)).toMatchObject({ outcome: 'failure' });
  });

  it('passes a worker bad request through with its status', async () => {
    mockRequeue.mockResolvedValue({
      status: 400,
      body: { error: 'benchmark config not set' },
    });

    const response = await POST(
      postRequest(JSON.stringify({ scope: 'platform', ignoreBackoff: true }))
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'benchmark config not set' });
    expect(actionEvents.at(-1)).toMatchObject({ outcome: 'failure' });
  });

  it('rejects malformed JSON before proxying', async () => {
    const response = await POST(postRequest('{'));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid JSON body' });
    expect(mockRequeue).not.toHaveBeenCalled();
  });

  it('rejects an invalid scope before proxying', async () => {
    const response = await POST(postRequest(JSON.stringify({ scope: 'nope' })));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid requeue request' });
    expect(mockRequeue).not.toHaveBeenCalled();
  });

  it('returns the auth failure for a non-admin', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false as const, error: 'Forbidden' },
        { status: 403 }
      ),
    });

    const response = await POST(postRequest(JSON.stringify({ scope: 'platform' })));

    expect(response.status).toBe(403);
    expect(mockRequeue).not.toHaveBeenCalled();
    expect(mockGetRegistry).not.toHaveBeenCalled();
  });
});
