import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

import { authorizeInternalRouteRequest } from '@/lib/internal-api-auth';
import { createOperatorRouteHandler } from './operator-route';

jest.mock('@/lib/internal-api-auth', () => ({
  authorizeInternalRouteRequest: jest.fn(),
}));

const mockAuthorize = jest.mocked(authorizeInternalRouteRequest);

function makeRequest(body: unknown, authHeader: string | null = 'Bearer sts-token'): NextRequest {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (authHeader !== null) headers.authorization = authHeader;
  return new NextRequest('https://app.kilo.ai/api/internal/operator/sample', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

describe('createOperatorRouteHandler', () => {
  beforeEach(() => {
    mockAuthorize.mockReset();
  });

  it('rejects requests without a Bearer token before parsing body', async () => {
    const run = jest.fn();
    const handler = createOperatorRouteHandler({
      op: 'sample',
      allowApply: true,
      argsSchema: z.strictObject({}),
      run,
    });

    const response = await handler(makeRequest({ mode: 'dry-run' }, null));
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockAuthorize).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('authorizes dry-run with operator_read and returns validated counts + cursor', async () => {
    mockAuthorize.mockResolvedValueOnce({
      kind: 'sts',
      workload: 'ci-prod-operator-read',
    } as never);
    const run = jest.fn(async () => ({
      nextCursor: 'cursor-2',
      counts: { scanned: 100, planned: 12 },
      retryAfterMs: 500,
    }));
    const handler = createOperatorRouteHandler({
      op: 'sample',
      allowApply: true,
      argsSchema: z.strictObject({ limit: z.number().int().positive() }),
      run,
    });

    const response = await handler(
      makeRequest({ mode: 'dry-run', args: { limit: 100 }, cursor: 'cursor-1' })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockAuthorize).toHaveBeenCalledWith(
      expect.anything(),
      'operator_read',
      'operator_sample'
    );
    expect(run).toHaveBeenCalledWith({
      mode: 'dry-run',
      args: { limit: 100 },
      cursor: 'cursor-1',
    });
    await expect(response.json()).resolves.toEqual({
      nextCursor: 'cursor-2',
      counts: { scanned: 100, planned: 12 },
      retryAfterMs: 500,
    });
  });

  it('authorizes apply with operator_write and rejects apply when allowApply is false', async () => {
    mockAuthorize.mockResolvedValueOnce({
      kind: 'sts',
      workload: 'ci-prod-operator-write',
    } as never);
    const run = jest.fn();
    const handler = createOperatorRouteHandler({
      op: 'read-only-op',
      allowApply: false,
      argsSchema: z.strictObject({}),
      run,
    });

    const response = await handler(makeRequest({ mode: 'apply', args: {} }));
    expect(response.status).toBe(400);
    expect(mockAuthorize).toHaveBeenCalledWith(
      expect.anything(),
      'operator_write',
      'operator_read-only-op'
    );
    expect(run).not.toHaveBeenCalled();
  });

  it('propagates 401/403 from STS verifier without calling run', async () => {
    mockAuthorize.mockResolvedValueOnce(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
    const run = jest.fn();
    const handler = createOperatorRouteHandler({
      op: 'sample',
      allowApply: true,
      argsSchema: z.strictObject({}),
      run,
    });

    const response = await handler(makeRequest({ mode: 'apply', args: {} }));
    expect(response.status).toBe(403);
    expect(run).not.toHaveBeenCalled();
  });

  it('rejects non-integer count values from handler so PII cannot leak to CI', async () => {
    mockAuthorize.mockResolvedValueOnce({
      kind: 'sts',
      workload: 'ci-prod-operator-read',
    } as never);
    const handler = createOperatorRouteHandler({
      op: 'sample',
      allowApply: false,
      argsSchema: z.strictObject({}),
      run: async () => ({
        nextCursor: null,
        counts: { leaked: 'user@example.com' as unknown as number },
      }),
    });

    const response = await handler(makeRequest({ mode: 'dry-run', args: {} }));
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'invalid_operator_result' });
  });
});
