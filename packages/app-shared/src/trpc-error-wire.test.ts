import { describe, expect, it } from 'vitest';

import {
  hasTrpcErrorEnvelope,
  parseTrpcErrorEnvelope,
  readTrpcErrorEnvelopeData,
  readTrpcErrorEnvelopeField,
  readTrpcErrorEnvelopeStringField,
  readTrpcErrorTopLevelCode,
  readTrpcZodFlattenedError,
  TrpcErrorClientDataSchema,
  TrpcErrorWireBaseSchema,
  TrpcZodFlattenedErrorSchema,
} from './control-plane';

describe('tRPC error wire schemas', () => {
  it('accepts a complete neutral server wire body through the base schema', () => {
    const parsed = TrpcErrorWireBaseSchema.parse({
      code: 'FORBIDDEN',
      httpStatus: 403,
      path: 'session.list',
      zodError: null,
      upstreamCode: 'etag_mismatch',
      authRequired: false,
      accountBlocked: true,
      accountBlockedReason: 'account_blocked',
      supportAccessReason: 'support_grant_required',
    });

    expect(parsed.accountBlockedReason).toBe('account_blocked');
    expect(parsed.zodError).toBeNull();
    expect(
      TrpcZodFlattenedErrorSchema.parse({
        formErrors: ['Invalid input'],
        fieldErrors: { name: ['Required'] },
      })
    ).toEqual({
      formErrors: ['Invalid input'],
      fieldErrors: { name: ['Required'] },
    });
  });

  it('keeps sibling refusal flags when a newer server sends an unknown blocked reason', () => {
    const parsed = TrpcErrorClientDataSchema.parse({
      code: 'FORBIDDEN',
      accountBlocked: true,
      accountBlockedReason: 'rate_limited',
      authRequired: false,
    });

    expect(parsed.accountBlocked).toBe(true);
    expect(parsed.authRequired).toBe(false);
    expect(parsed.accountBlockedReason).toBeUndefined();
  });

  it('requires strict booleans for refusal markers', () => {
    expect(TrpcErrorClientDataSchema.safeParse({ accountBlocked: 'true' }).success).toBe(false);
    expect(TrpcErrorClientDataSchema.safeParse({ authRequired: 1 }).success).toBe(false);
    expect(TrpcErrorClientDataSchema.safeParse({ accountBlocked: true }).success).toBe(true);
  });
});

describe('tRPC error envelope readers', () => {
  it('parses direct and shaped envelopes and tolerates partial fields', () => {
    const direct = { data: { code: 'CONFLICT' } };
    const shaped = { shape: { data: { authRequired: true } } };

    expect(parseTrpcErrorEnvelope(direct)).toEqual({ data: { code: 'CONFLICT' } });
    expect(parseTrpcErrorEnvelope(shaped)).toEqual({ shape: { data: { authRequired: true } } });
    expect(parseTrpcErrorEnvelope({ shape: {} })).toBeUndefined();
    expect(parseTrpcErrorEnvelope(null)).toBeUndefined();
  });

  it('recognizes direct and shaped object envelopes', () => {
    expect(hasTrpcErrorEnvelope({ data: {} })).toBe(true);
    expect(hasTrpcErrorEnvelope({ shape: { data: {} } })).toBe(true);
    expect(hasTrpcErrorEnvelope({ data: 'not-an-object' })).toBe(false);
    expect(hasTrpcErrorEnvelope({ code: 'FORBIDDEN' })).toBe(false);
  });

  it('reads direct data first and falls through non-object data to shape.data', () => {
    expect(
      readTrpcErrorEnvelopeData({
        data: { code: 'FORBIDDEN', accountBlocked: true },
        shape: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      })
    ).toEqual({ code: 'FORBIDDEN', accountBlocked: true });

    expect(
      readTrpcErrorEnvelopeData({
        data: 'not-an-object',
        shape: { data: { code: 'FORBIDDEN', accountBlocked: true } },
      })
    ).toEqual({ code: 'FORBIDDEN', accountBlocked: true });
  });

  it('reads individual fields from either envelope side', () => {
    expect(readTrpcErrorEnvelopeField({ data: { code: 'CONFLICT' } }, 'code')).toBe('CONFLICT');
    expect(
      readTrpcErrorEnvelopeField({ shape: { data: { authRequired: true } } }, 'authRequired')
    ).toBe(true);
    expect(
      readTrpcErrorEnvelopeField(
        { data: null, shape: { data: { upstreamCode: 'sync_failed' } } },
        'upstreamCode'
      )
    ).toBe('sync_failed');
  });

  it('reads a string field, skipping wrong-typed values so the shaped envelope still applies', () => {
    expect(
      readTrpcErrorEnvelopeStringField(
        { data: { code: 404 }, shape: { data: { code: 'NOT_FOUND' } } },
        'code'
      )
    ).toBe('NOT_FOUND');
    expect(readTrpcErrorEnvelopeStringField({ shape: { code: 'NOT_FOUND' } }, 'code')).toBe(
      undefined
    );
  });

  it('reads a top-level code only when it is a string', () => {
    expect(readTrpcErrorTopLevelCode({ code: 'FORBIDDEN' })).toBe('FORBIDDEN');
    expect(readTrpcErrorTopLevelCode({ code: 403 })).toBeUndefined();
    expect(readTrpcErrorTopLevelCode('FORBIDDEN')).toBeUndefined();
  });

  it('reads the flattened zod error from the direct envelope or shape.data', () => {
    const flattened = { formErrors: ['Invalid input'], fieldErrors: { name: ['Required'] } };
    expect(readTrpcZodFlattenedError({ data: { zodError: flattened } })).toEqual(flattened);
    expect(readTrpcZodFlattenedError({ shape: { data: { zodError: flattened } } })).toEqual(
      flattened
    );
    expect(readTrpcZodFlattenedError({ data: { zodError: null } })).toBeNull();
    expect(readTrpcZodFlattenedError({ data: 'not-an-object' })).toBeUndefined();
  });
});
