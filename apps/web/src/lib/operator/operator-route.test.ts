import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

import { authorizeInternalStsOnlyRequest, OPERATOR_SCOPES } from '@/lib/internal-api-auth';
import { createOperatorRouteHandler, OperatorBatchError } from './operator-route';

jest.mock('@/lib/internal-api-auth', () => ({
  authorizeInternalStsOnlyRequest: jest.fn(),
  OPERATOR_SCOPES: {
    read: 'web:operator.read',
    write: 'web:operator.write',
  },
}));

const mockAuthorize = jest.mocked(authorizeInternalStsOnlyRequest);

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

  it('authorizes via STS before parsing request body', async () => {
    mockAuthorize.mockResolvedValueOnce(
      NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401, headers: { 'Cache-Control': 'no-store' } }
      )
    );
    const run = jest.fn();
    const handler = createOperatorRouteHandler({
      op: 'sample',
      allowApply: false,
      argsSchema: z.strictObject({}),
      run,
    });

    const request = makeRequest({ mode: 'dry-run' }, null);
    const jsonSpy = jest.spyOn(request, 'json');
    const response = await handler(request);
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockAuthorize).toHaveBeenCalledWith(request, 'operator', 'operator_sample');
    expect(jsonSpy).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('authorizes dry-run with web:operator.read and returns validated counts + cursor', async () => {
    mockAuthorize.mockResolvedValueOnce({ credential: 'sts', scope: OPERATOR_SCOPES.read });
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
    expect(mockAuthorize).toHaveBeenCalledWith(expect.anything(), 'operator', 'operator_sample');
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

  it('rejects apply mode when caller holds only web:operator.read scope', async () => {
    mockAuthorize.mockResolvedValueOnce({ credential: 'sts', scope: OPERATOR_SCOPES.read });
    const run = jest.fn();
    const handler = createOperatorRouteHandler({
      op: 'sample',
      allowApply: true,
      argsSchema: z.strictObject({}),
      run,
    });

    const response = await handler(makeRequest({ mode: 'apply', args: {} }));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'insufficient_scope' });
    expect(run).not.toHaveBeenCalled();
  });

  it('authorizes apply with web:operator.write and rejects apply when allowApply is false', async () => {
    mockAuthorize.mockResolvedValueOnce({ credential: 'sts', scope: OPERATOR_SCOPES.write });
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
      'operator',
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

  it('surfaces typed OperatorBatchError codes and status without leaking arbitrary error text', async () => {
    mockAuthorize.mockResolvedValueOnce({ credential: 'sts', scope: OPERATOR_SCOPES.read });
    const handler = createOperatorRouteHandler({
      op: 'sample',
      allowApply: false,
      argsSchema: z.strictObject({}),
      run: async () => {
        throw new OperatorBatchError('directory_not_found', 404);
      },
    });

    const response = await handler(makeRequest({ mode: 'dry-run', args: {} }));
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'directory_not_found' });
    expect(() => new OperatorBatchError('user@example.com', 400)).toThrow(
      'Invalid operator error code'
    );
  });

  it('rejects non-integer count values from handler so PII cannot leak to CI', async () => {
    mockAuthorize.mockResolvedValueOnce({ credential: 'sts', scope: OPERATOR_SCOPES.read });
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
