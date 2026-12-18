import { describe, expect, it } from '@jest/globals';
import { invalidatesWebAccountCopy, type WebAuthorityEvent } from './web-authority-events';

const actor = 'system:test';

describe('invalidatesWebAccountCopy', () => {
  it('invalidates for credential-revoking operations', () => {
    const events: WebAuthorityEvent[] = [
      { kind: 'revoke', body: { reason: 'access_block', actor } },
      { kind: 'end-browser-sessions', body: { reason: 'staff_signout', actor } },
      { kind: 'end-device-sessions', body: { reason: 'apple_consent_revoked', actor } },
      { kind: 'revoke-api-credentials', body: { reason: 'staff_api_reset', actor } },
      {
        kind: 'credential-removal',
        body: {
          actor,
          credential: { kind: 'identity', provider: 'google', provider_subject: 'subject-1' },
          assurance: { kind: 'not_attested' },
        },
      },
      { kind: 'credential-reset', body: { actor, primary_email: 'user@example.test' } },
      {
        kind: 'workos-relink',
        body: {
          actor,
          provider_subject: 'user_01relink',
          verified_email: 'user@example.test',
          workos_connection_id: 'conn_01relink',
          delete_passkeys: false,
        },
      },
    ];
    for (const event of events) expect(invalidatesWebAccountCopy(event)).toBe(true);
  });

  it('invalidates only for an unconfirmed mailbox move, not a plain email sync', () => {
    expect(
      invalidatesWebAccountCopy({
        kind: 'email',
        body: { actor, primary_email: 'user@example.test', move: { kind: 'unconfirmed' } },
      })
    ).toBe(true);
    expect(
      invalidatesWebAccountCopy({
        kind: 'email',
        body: { actor, primary_email: 'user@example.test' },
      })
    ).toBe(false);
  });

  it('does not invalidate for unblock or membership changes, unless the caller flags it', () => {
    expect(
      invalidatesWebAccountCopy({ kind: 'unblock', body: { reason: 'access_unblock', actor } })
    ).toBe(false);
    expect(
      invalidatesWebAccountCopy({
        kind: 'membership-removed',
        body: {
          actor,
          org_id: '00000000-0000-4000-8000-000000000001',
          change: 'removed',
          notify: [],
        },
      })
    ).toBe(false);
    expect(
      invalidatesWebAccountCopy({
        kind: 'unblock',
        body: { reason: 'access_unblock', actor },
        invalidates: true,
      })
    ).toBe(true);
  });
});
