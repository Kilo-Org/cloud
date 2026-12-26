import { describe, expect, it } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { NextResponse } from 'next/server';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { StaffRequestRefusal } from '@kilocode/web-shared/routers/organizations/utils';
import { trpcErrorResponse } from './error-response';

type TrpcErrorCode = ConstructorParameters<typeof TRPCError>[0]['code'];

const statusCases: [TrpcErrorCode, number][] = [
  ['UNAUTHORIZED', 401],
  ['FORBIDDEN', 403],
  ['NOT_FOUND', 404],
  ['SERVICE_UNAVAILABLE', 503],
  ['INTERNAL_SERVER_ERROR', 500],
  ['BAD_REQUEST', 400],
  ['CONFLICT', 409],
  ['PAYLOAD_TOO_LARGE', 413],
  ['TOO_MANY_REQUESTS', 429],
];

describe('trpcErrorResponse', () => {
  it.each(statusCases)('maps %s to HTTP %i', async (code, expectedStatus) => {
    const error = new TRPCError({ code, message: `refused with ${code}` });
    const response = trpcErrorResponse(error);
    if (response === null) throw new Error('expected a TRPC error response');

    expect(response.status).toBe(expectedStatus);
    await expect(response.json()).resolves.toEqual({ error: `refused with ${code}` });
  });

  it('returns null for non-TRPC errors', () => {
    expect(trpcErrorResponse(new Error('plain failure'))).toBeNull();
    expect(trpcErrorResponse({ code: 'FORBIDDEN', message: 'plain object' })).toBeNull();
    expect(trpcErrorResponse('FORBIDDEN')).toBeNull();
    expect(trpcErrorResponse(null)).toBeNull();
    expect(trpcErrorResponse(undefined)).toBeNull();
  });

  it('passes through a direct StaffRequestRefusal response unchanged', () => {
    const refusal = NextResponse.json(failureResult('NOT_ENROLLED'), { status: 403 });
    const error = new StaffRequestRefusal(refusal, undefined);

    expect(trpcErrorResponse(error)).toBe(refusal);
  });

  it('passes through a StaffRequestRefusal response wrapped as a TRPCError cause', () => {
    const refusal = NextResponse.json(failureResult('MFA_REQUIRED'), { status: 403 });
    const error = new TRPCError({
      code: 'FORBIDDEN',
      message: 'Staff admission refused',
      cause: new StaffRequestRefusal(refusal, undefined),
    });

    expect(trpcErrorResponse(error)).toBe(refusal);
  });
});
