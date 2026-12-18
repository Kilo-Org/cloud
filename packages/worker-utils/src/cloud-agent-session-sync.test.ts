import { describe, expect, it } from 'vitest';

import {
  cloudAgentSyncAuthorizationSchema,
  cloudAgentSyncUploadRetrySchema,
  cloudAgentSyncUploadSession,
  decodeSessionTranscriptClaims,
  encodeSessionTranscriptClaims,
} from './cloud-agent-session-sync';

describe('session transcript claims header', () => {
  it('returns null for an oversized or empty header', () => {
    expect(decodeSessionTranscriptClaims('a'.repeat(4097))).toBeNull();
    expect(decodeSessionTranscriptClaims('')).toBeNull();
  });

  it('round-trips a well-formed claims value', () => {
    const value = { sub: 'user-1', sessionID: 'ses_1', env: 'production', iat: 1, exp: 61 };
    expect(decodeSessionTranscriptClaims(encodeSessionTranscriptClaims(value))).toEqual(value);
  });
});

describe('Cloud Agent sync upload retry schema', () => {
  it('accepts only the strict ownership_unproven retry object', () => {
    expect(
      cloudAgentSyncUploadRetrySchema.safeParse({ retryable: 'ownership_unproven' }).success
    ).toBe(true);
    expect(
      cloudAgentSyncUploadRetrySchema.safeParse({
        retryable: 'ownership_unproven',
        userID: 'synthetic-owner',
      }).success
    ).toBe(false);
    expect(cloudAgentSyncUploadRetrySchema.safeParse({ retryable: 'other' }).success).toBe(false);
  });

  it('is disjoint from the authorization schema in both directions', () => {
    const retry = { retryable: 'ownership_unproven' };
    const authorization = { userID: 'synthetic-owner', expiresAt: Date.now() + 60_000 };
    expect(cloudAgentSyncUploadRetrySchema.safeParse(authorization).success).toBe(false);
    expect(cloudAgentSyncAuthorizationSchema.safeParse(retry).success).toBe(false);
  });
});

describe('Cloud Agent sync upload routes', () => {
  it.each([
    ['PUT', '/v1/sessions/ses_synthetic/status', 'ses_synthetic'],
    ['GET', '/v1/sessions/ses_synthetic/status', null],
    ['POST', '/v1/sessions/ses_synthetic/status', null],
    ['DELETE', '/v1/sessions/ses_synthetic/status', null],
    ['PUT', '/v1/sessions/ses_synthetic/status/extra', null],
    ['PUT', '/v1/sessions/ses_synthetic/status?scope=other', null],
    ['POST', '/v1/notifications/ticket', null],
    ['GET', '/v1/notifications', null],
    ['GET', '/v1/sessions/ses_synthetic', 'ses_synthetic'],
    ['PUT', '/v1/sessions/ses_synthetic', 'ses_synthetic'],
    ['POST', '/v1/sessions/ses_synthetic/batches', 'ses_synthetic'],
    ['GET', '/v1/sessions/ses_synthetic/entities', null],
    ['DELETE', '/v1/sessions/ses_synthetic', null],
  ])('%s %s has upload scope %s', (method, path, expected) => {
    expect(cloudAgentSyncUploadSession(method, path)).toBe(expected);
  });
});
