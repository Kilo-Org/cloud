import { describe, expect, it } from 'vitest';
import { currentHandleSession } from '../../src/bff/session-exchange';
import type { BrowserSessionProjection } from '../../src/bff/session-queries';

/**
 * The narrowed browser-session projection (src/bff/session-queries.ts): the read path's
 * `currentHandleSession` builds the WebSession from only the projected columns, so a row
 * carrying exactly those fields (the SQL projection's output) parses unchanged.
 */
describe('browser-session projection', () => {
  it('builds the handle session from only the projected columns', () => {
    const row: BrowserSessionProjection = {
      id: '0190f6c2-0000-7000-8000-000000000001',
      accountId: 'oauth/test-user',
      idleExpiresAt: '2026-12-20T00:00:00.000Z',
      expiresAt: '2027-01-01T00:00:00.000Z',
      revokedAt: null,
      revokeReason: null,
      handleIssuedAt: '2026-12-13T00:00:00.000Z',
      handleAuthTime: '2026-12-13T00:00:00.000Z',
      handleAmr: ['passkey'],
      ssoConnectionId: null,
      ssoOrganizationId: null,
      handleStepUpPurpose: null,
    };
    expect(currentHandleSession(row)).toEqual({
      sessionId: row.id,
      subject: 'oauth/test-user',
      authTime: new Date('2026-12-13T00:00:00.000Z'),
      amr: ['passkey'],
      sso: null,
      issuedAt: new Date('2026-12-13T00:00:00.000Z'),
      idleExpiresAt: new Date('2026-12-20T00:00:00.000Z'),
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
    });
  });

  it('carries the SSO proof from the projected columns', () => {
    const row: BrowserSessionProjection = {
      id: '0190f6c2-0000-7000-8000-000000000002',
      accountId: 'oauth/test-user',
      idleExpiresAt: '2026-12-20T00:00:00.000Z',
      expiresAt: '2027-01-01T00:00:00.000Z',
      revokedAt: null,
      revokeReason: null,
      handleIssuedAt: '2026-12-13T00:00:00.000Z',
      handleAuthTime: '2026-12-13T00:00:00.000Z',
      handleAmr: ['sso'],
      ssoConnectionId: 'conn-1',
      ssoOrganizationId: 'org-1',
      handleStepUpPurpose: 'staff',
    };
    expect(currentHandleSession(row).sso).toEqual({
      connection: 'conn-1',
      organization: 'org-1',
    });
  });
});
