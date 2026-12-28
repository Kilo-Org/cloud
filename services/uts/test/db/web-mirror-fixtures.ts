import { randomBytes, randomUUID } from 'node:crypto';
import type { WebMirrorImportRequest } from '@kilocode/uts-contracts';
import type pg from 'pg';
import type { SubjectStore } from '../../src/subjects/store';

export type Snapshot = Exclude<WebMirrorImportRequest, { status: 'deleted' }>;
export type Identity = Snapshot['verified_identities'][number];

export const linkedAt = '2024-01-01T00:00:00.000Z';
export const rpId = 'example.test';
export const caller = { environment: 'development', workload: 'web' } as const;
export const active = { status: 'active', recovery: false };
export const quarantined = { status: 'blocked', recovery: true };

export function google(subject: string, email: string): Identity {
  return {
    provider: 'google',
    provider_subject: `google-${subject}`,
    linked_at: linkedAt,
    verified_email: email,
    workos_connection_id: null,
  };
}

export function mailboxIdentity(email: string): Identity {
  return {
    provider: 'email',
    provider_subject: email,
    linked_at: linkedAt,
    verified_email: email,
    workos_connection_id: null,
  };
}

export function passkey(): Snapshot['passkeys'][number] {
  return {
    credential_id: randomBytes(32).toString('base64url'),
    public_key: 'AQID',
    sign_count: 7,
    transports: ['internal'],
    backup_eligible: false,
    backed_up: false,
    aaguid: null,
    name: 'Test passkey',
    user_handle: Buffer.alloc(32, 1).toString('base64url'),
    created_at: linkedAt,
  };
}

export const copyWebAccount = (copier: SubjectStore, request: WebMirrorImportRequest) =>
  copier.reconcileWebAccount(request, 'development', rpId);

export const applyStatusOperation = (
  store: SubjectStore,
  actor: string,
  subject: string,
  operation: 'revoke' | 'unblock',
  reason: 'access_block' | 'access_unblock',
  sourceVersion: number
) =>
  store.applyOperation({
    ...caller,
    operationId: randomUUID(),
    subject,
    operation,
    reason,
    actor,
    sourceVersion,
  });

type MethodColumn = 'verified_email' | 'workos_connection_id';

/** What the account can sign in with, and which of its sessions still work. */
export async function signIn<C extends MethodColumn>(
  owner: pg.Client,
  subject: string,
  methodColumn: C
) {
  const { rows: methods } = await owner.query<
    { provider: string; provider_subject: string } & Record<C, string | null>
  >(
    `SELECT provider::text AS provider, provider_subject, ${methodColumn}
     FROM uts.sign_in_methods WHERE account_id = $1 ORDER BY provider::text, provider_subject`,
    [subject]
  );
  const {
    rows: [counts],
  } = await owner.query<{ passkeys: number; sessions: number }>(
    `SELECT (SELECT count(*)::int FROM uts.passkey_credentials WHERE account_id = $1) AS passkeys,
       (SELECT count(*)::int FROM uts.browser_sessions
        WHERE account_id = $1 AND status = 'active') AS sessions`,
    [subject]
  );
  const {
    rows: [account = null],
  } = await owner.query<{ status: string; recovery: boolean }>(
    `SELECT status::text AS status, credential_recovery_required AS recovery
     FROM uts.accounts WHERE id = $1`,
    [subject]
  );
  return { methods, passkeys: counts.passkeys, sessions: counts.sessions, account };
}

export async function floorOf(owner: pg.Client, subject: string): Promise<number | null> {
  const { rows } = await owner.query<{ version: number }>(
    'SELECT source_version::int AS version FROM uts.web_invalidation_floors WHERE subject = $1',
    [subject]
  );
  return rows[0]?.version ?? null;
}

export async function auditAttributes(
  owner: pg.Client,
  subject: string,
  eventType: string
): Promise<Record<string, unknown>[]> {
  const { rows } = await owner.query<{ attributes: Record<string, unknown> }>(
    `SELECT event #> '{data,attributes}' AS attributes FROM uts.audit_events
     WHERE account_id = $1 AND event_type = $2`,
    [subject, eventType]
  );
  return rows.map(row => row.attributes);
}

export async function cutoffOf(owner: pg.Client, subject: string): Promise<string | null> {
  const { rows } = await owner.query<{ cutoff: string | null }>(
    'SELECT revoked_before::text AS cutoff FROM uts.accounts WHERE id = $1',
    [subject]
  );
  return rows[0]?.cutoff ?? null;
}
