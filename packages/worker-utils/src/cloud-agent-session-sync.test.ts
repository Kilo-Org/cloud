import { jwtVerify } from 'jose';
import { describe, expect, it } from 'vitest';

import {
  CLOUD_AGENT_SESSION_SYNC_ORIGIN,
  cloudAgentSyncAuthorizationSchema,
  cloudAgentSyncUploadRetrySchema,
  cloudAgentSyncUploadSession,
  createSessionTranscriptClaims,
  decodeSessionTranscriptClaims,
  encodeSessionTranscriptClaims,
  normalizeSessionTranscriptEnvironment,
  NOTIFICATION_SOCKET_CONTRACT,
  SESSION_SYNC_NOTIFICATION_RESOURCE,
  sessionSyncLiveResourceSchema,
  sessionSyncLiveRoleSchema,
  SESSION_TRANSCRIPT_TOKEN_AUDIENCE,
  SESSION_TRANSCRIPT_TOKEN_ISSUER,
  signSessionTranscriptToken,
} from './cloud-agent-session-sync';

describe('session sync origin', () => {
  it('aliases the canonical production origin', () => {
    expect(CLOUD_AGENT_SESSION_SYNC_ORIGIN).toBe('https://session-sync.kiloapps.io');
  });
});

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

describe('session transcript credentials', () => {
  it.each([
    ['development', 'development'],
    ['production', 'production'],
    ['staging', 'production'],
    ['preview', 'production'],
    ['test', 'production'],
    [undefined, 'production'],
  ] as const)('normalizes %s to %s', (value, expected) => {
    expect(normalizeSessionTranscriptEnvironment(value)).toBe(expected);
  });

  it('builds shared claims with optional organizationID and the fixed lifetime', () => {
    const identity = { userId: 'user-1', sessionId: 'ses_1', environment: 'staging', now: 1000 };
    expect(createSessionTranscriptClaims({ ...identity, organizationId: null })).toEqual({
      sub: 'user-1',
      sessionID: 'ses_1',
      env: 'production',
      iat: 1000,
      exp: 1060,
    });
    expect(
      createSessionTranscriptClaims({ ...identity, organizationId: 'org-1' }).organizationID
    ).toBe('org-1');
  });

  it('signs the legacy credential with HS256, issuer, audience, subject and supplied times', async () => {
    const secret = 'next-auth-secret-for-tests-32-bytes';
    const claims = createSessionTranscriptClaims({
      userId: 'user-1',
      sessionId: 'ses_1',
      organizationId: 'org-1',
      environment: 'development',
      now: 1000,
    });
    const token = await signSessionTranscriptToken(claims, secret);
    const { payload, protectedHeader } = await jwtVerify(token, new TextEncoder().encode(secret), {
      issuer: SESSION_TRANSCRIPT_TOKEN_ISSUER,
      audience: SESSION_TRANSCRIPT_TOKEN_AUDIENCE,
      currentDate: new Date(1000 * 1000),
    });
    expect(protectedHeader.alg).toBe('HS256');
    expect(payload).toEqual({
      sub: 'user-1',
      sessionID: 'ses_1',
      organizationID: 'org-1',
      env: 'development',
      iat: 1000,
      exp: 1060,
      iss: SESSION_TRANSCRIPT_TOKEN_ISSUER,
      aud: SESSION_TRANSCRIPT_TOKEN_AUDIENCE,
    });
  });
});

describe('session sync live role and notification socket contract', () => {
  it('pins the live role set and notification socket wire values', () => {
    expect(sessionSyncLiveRoleSchema.options).toEqual(['runner', 'viewer', 'controller']);
    expect(NOTIFICATION_SOCKET_CONTRACT).toEqual({
      audience: 'session-notifications',
      role: 'viewer',
    });
    expect(SESSION_SYNC_NOTIFICATION_RESOURCE).toBe('notifications:viewer');
    expect(sessionSyncLiveResourceSchema.safeParse('notifications:viewer').success).toBe(true);
    expect(sessionSyncLiveResourceSchema.safeParse('notifications:controller').success).toBe(false);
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
