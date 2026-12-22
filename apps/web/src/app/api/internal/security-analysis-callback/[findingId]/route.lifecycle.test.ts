import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { deriveCallbackToken } from '@kilocode/worker-utils/callback-token';
import { NextRequest } from 'next/server';
import type * as routeModule from './route';

const CALLBACK_SECRET = 'test-callback-token-secret';
const mockLimit: jest.Mock = jest.fn();
const mockWhere: jest.Mock = jest.fn(() => ({ limit: mockLimit }));
const mockInnerJoin: jest.Mock = jest.fn(() => ({ where: mockWhere }));
const mockFrom: jest.Mock = jest.fn(() => ({ innerJoin: mockInnerJoin }));
const mockSelect: jest.Mock = jest.fn(() => ({ from: mockFrom }));
const mockReadServerSecret: jest.Mock = jest.fn(async () => CALLBACK_SECRET);

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  SECURITY_AUTO_ANALYSIS_WORKER_URL: 'https://security-auto-analysis.test',
}));
jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  readServerSecret: (...args: unknown[]) => mockReadServerSecret(...args),
}));
jest.mock('@/lib/internal-api-auth', () => ({
  authorizeInternalServiceRequest: jest.fn(async () => ({
    credential: 'sts',
    scope: 'web:security-analysis.callback',
  })),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: (...args: unknown[]) => mockSelect(...args) },
}));

const findingId = '00000000-0000-0000-0000-000000000000';
const attemptToken = 'attempt-token-123';
const mockFetch = jest.fn<typeof fetch>();
global.fetch = mockFetch;

let POST: typeof routeModule.POST;

beforeAll(async () => {
  ({ POST } = await import('./route'));
});

beforeEach(() => {
  mockFetch.mockReset();
  mockLimit.mockReset();
  mockSelect.mockClear();
});

async function request() {
  const proof = await deriveCallbackToken({
    secret: CALLBACK_SECRET,
    scope: 'security-analysis-attempt-proof',
    resourceParts: [findingId, attemptToken],
  });
  return new NextRequest(
    `https://web.test/api/internal/security-analysis-callback/${findingId}?attempt=${attemptToken}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Security-Analysis-Attempt-Proof': proof,
      },
      body: JSON.stringify({
        sessionId: 'session-123',
        cloudAgentSessionId: 'agent-123',
        executionId: 'exec-123',
        status: 'completed',
      }),
    }
  );
}

function findingRow(analysisStatus: string | null, queueStatus: string) {
  return {
    sessionId: 'agent-123',
    kiloSessionId: null,
    analysisStatus,
    attempt: attemptToken,
    queueStatus,
  };
}

describe('security analysis callback lifecycle ingress', () => {
  it('forwards active queue callbacks even when the finding projection is terminal', async () => {
    mockLimit.mockImplementation(async () => [findingRow('completed', 'running')]);
    mockFetch.mockResolvedValue(Response.json({ accepted: true }, { status: 202 }));

    const response = await POST(await request(), { params: Promise.resolve({ findingId }) });

    expect(response.status).toBe(202);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('settles a terminal queue callback only when the finding projection matches', async () => {
    mockLimit.mockImplementation(async () => [findingRow('completed', 'completed')]);

    const response = await POST(await request(), { params: Promise.resolve({ findingId }) });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      message: 'Callback already settled',
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects mismatched terminal queue and finding states', async () => {
    mockLimit.mockImplementation(async () => [findingRow('failed', 'completed')]);

    const response = await POST(await request(), { params: Promise.resolve({ findingId }) });

    expect(response.status).toBe(401);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
