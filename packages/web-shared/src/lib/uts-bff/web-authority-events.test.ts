import { describe, expect, it } from '@jest/globals';
import {
  UTS_AUTHORITY_KINDS,
  UTS_AUTHORITY_REQUEST_SCHEMAS,
  UTS_SUBJECT_OPERATION_KINDS,
  UTS_SUBJECT_OPERATIONS,
  type AuthorityKind,
} from '@kilocode/uts-contracts';
import {
  invalidatesWebAccountCopy,
  webAuthorityPayloads,
  type WebAuthorityEvent,
} from './web-authority-events';

const actor = 'system:test';
const operationId = '00000000-0000-4000-8000-000000000001';
const organizationId = '00000000-0000-4000-8000-000000000002';

const authorityRequests = {
  email: {
    operation_id: operationId,
    subject: 'user-1',
    actor,
    source_version: 7,
    primary_email: 'user@example.test',
  },
  'credential-removal': {
    operation_id: operationId,
    subject: 'user-1',
    actor,
    source_version: 7,
    credential: { kind: 'identity', provider: 'google', provider_subject: 'subject-1' },
    assurance: { kind: 'not_attested' },
  },
  'credential-reset': {
    operation_id: operationId,
    subject: 'user-1',
    actor,
    source_version: 7,
    primary_email: 'user@example.test',
  },
  'workos-relink': {
    operation_id: operationId,
    subject: 'user-1',
    actor,
    source_version: 7,
    provider_subject: 'user_01relink',
    verified_email: 'user@example.test',
    workos_connection_id: 'conn_01relink',
    delete_passkeys: false,
  },
  'membership-removed': {
    operation_id: operationId,
    subject: 'user-1',
    actor,
    source_version: 7,
    org_id: organizationId,
    change: 'removed',
    notify: [],
  },
} satisfies Record<AuthorityKind, Record<string, unknown>>;

function withoutEnvelope(request: Record<string, unknown>): Record<string, unknown> {
  const body = { ...request };
  delete body.operation_id;
  delete body.subject;
  delete body.source_version;
  return body;
}

describe('webAuthorityPayloads', () => {
  it('has exactly one schema per canonical contract kind', () => {
    expect(Object.keys(webAuthorityPayloads).sort()).toEqual(
      [...UTS_SUBJECT_OPERATION_KINDS, ...UTS_AUTHORITY_KINDS].sort()
    );
  });

  it('narrows each subject operation reason to its canonical contract list', () => {
    for (const operation of UTS_SUBJECT_OPERATION_KINDS) {
      const schema: { safeParse(input: unknown): { success: boolean } } =
        webAuthorityPayloads[operation];
      for (const reason of UTS_SUBJECT_OPERATIONS[operation].reasons) {
        expect(schema.safeParse({ reason, actor }).success).toBe(true);
      }
      expect(schema.safeParse({ reason: 'not_a_contract_reason', actor }).success).toBe(false);
      expect(
        schema.safeParse({
          reason: UTS_SUBJECT_OPERATIONS[operation].reasons[0],
          actor,
          operation_id: '00000000-0000-4000-8000-000000000001',
          subject: 'user-1',
          source_version: 1,
        }).success
      ).toBe(false);
    }
  });

  it('keys the canonical authority request schemas by every authority kind', () => {
    expect(Object.keys(UTS_AUTHORITY_REQUEST_SCHEMAS).sort()).toEqual(
      [...UTS_AUTHORITY_KINDS].sort()
    );
  });

  it('derives each authority payload from its canonical request schema without the envelope', () => {
    for (const kind of UTS_AUTHORITY_KINDS) {
      const request = authorityRequests[kind];
      const schema: { safeParse(input: unknown): { success: boolean } } =
        webAuthorityPayloads[kind];
      const body = withoutEnvelope(request);
      expect(UTS_AUTHORITY_REQUEST_SCHEMAS[kind].safeParse(request).success).toBe(true);
      expect(schema.safeParse(body).success).toBe(true);
      expect(schema.safeParse(request).success).toBe(false);
      expect(schema.safeParse({ ...body, unexpected: true }).success).toBe(false);
    }
  });
});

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
