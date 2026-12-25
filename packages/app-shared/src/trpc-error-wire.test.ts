import { describe, expect, it } from 'vitest';

import {
  isAuthRequiredTrpcError,
  readTrpcErrorEnvelope,
  readTrpcErrorWireData,
  TrpcErrorWireBaseDataSchema,
} from './trpc-error-wire';

describe('TrpcErrorWireBaseDataSchema', () => {
  it('accepts the full neutral wire contract', () => {
    const parsed = TrpcErrorWireBaseDataSchema.parse({
      code: 'FORBIDDEN',
      httpStatus: 403,
      stack: 'stack',
      path: 'user.me',
      zodError: { formErrors: [], fieldErrors: { name: ['Required'] } },
      upstreamCode: 'etag_mismatch',
      retryAfterSeconds: 5,
      authRequired: false,
      accountBlocked: true,
      accountBlockedReason: 'account_blocked',
      bearerRefusal: { error: 'insufficient_scope', scope: 'read' },
      supportAccessReason: 'support_grant_expired',
    });

    expect(parsed.code).toBe('FORBIDDEN');
    expect(parsed.accountBlockedReason).toBe('account_blocked');
  });

  it('requires the code, status and zodError slots', () => {
    expect(TrpcErrorWireBaseDataSchema.safeParse({ code: 'FORBIDDEN' }).success).toBe(false);
    expect(
      TrpcErrorWireBaseDataSchema.safeParse({ code: 'FORBIDDEN', httpStatus: 403 }).success
    ).toBe(false);
  });
});

describe('readTrpcErrorEnvelope', () => {
  it('prefers direct data over a valid shaped envelope', () => {
    expect(
      readTrpcErrorEnvelope({
        data: { code: 'DIRECT' },
        shape: { data: { code: 'SHAPED' } },
      })
    ).toEqual({ code: 'DIRECT' });
  });

  it('falls through to shape.data when data is not an object', () => {
    expect(
      readTrpcErrorEnvelope({
        data: 'not-an-object',
        shape: { data: { code: 'SHAPED' } },
      })
    ).toEqual({ code: 'SHAPED' });
  });

  it('tolerates a malformed shape when data is valid', () => {
    expect(readTrpcErrorEnvelope({ shape: null, data: { code: 'DIRECT' } })).toEqual({
      code: 'DIRECT',
    });
  });

  it('returns undefined when no data object exists', () => {
    expect(readTrpcErrorEnvelope(undefined)).toBeUndefined();
    expect(readTrpcErrorEnvelope({ shape: { data: 'nope' } })).toBeUndefined();
  });
});

describe('readTrpcErrorWireData', () => {
  it('reads neutral wire fields from a shaped envelope', () => {
    expect(
      readTrpcErrorWireData({
        shape: {
          data: {
            code: 'BAD_REQUEST',
            httpStatus: 400,
            path: 'organizations.create',
            zodError: { formErrors: ['Invalid'], fieldErrors: {} },
            upstreamCode: 'invalid_domain',
          },
        },
      })
    ).toMatchObject({
      code: 'BAD_REQUEST',
      httpStatus: 400,
      path: 'organizations.create',
      upstreamCode: 'invalid_domain',
    });
  });

  it('drops an unknown accountBlockedReason without dropping sibling fields', () => {
    expect(
      readTrpcErrorWireData({
        data: {
          code: 'FORBIDDEN',
          accountBlocked: true,
          accountBlockedReason: 'rate_limited',
        },
      })
    ).toMatchObject({
      code: 'FORBIDDEN',
      accountBlocked: true,
      accountBlockedReason: undefined,
    });
  });

  it('rejects non-boolean truthy authRequired and accountBlocked values', () => {
    const data = readTrpcErrorWireData({
      data: { code: 'FORBIDDEN', authRequired: 'true', accountBlocked: 1 },
    });
    expect(data?.authRequired).toBeUndefined();
    expect(data?.accountBlocked).toBeUndefined();
  });
});

describe('isAuthRequiredTrpcError', () => {
  it('only treats boolean true authRequired as a session failure', () => {
    expect(isAuthRequiredTrpcError({ data: { authRequired: true } })).toBe(true);
    expect(isAuthRequiredTrpcError({ shape: { data: { authRequired: true } } })).toBe(true);
    expect(isAuthRequiredTrpcError({ data: { authRequired: 'true' } })).toBe(false);
    expect(isAuthRequiredTrpcError({ data: { httpStatus: 401 } })).toBe(false);
    expect(isAuthRequiredTrpcError(null)).toBe(false);
  });
});
