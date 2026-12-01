import { randomBytes, randomUUID } from 'node:crypto';
import {
  type AccountImportRequest,
  type ImportReplayMode,
  UTS_EXACT_IMPORT_REPLAY,
  UTS_EXACT_MAILBOX_REPLAY,
} from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreSubjects } from '../../src/subjects/store';
import { TestDatabase } from './harness';

const environment = 'development';
const workload = 'web';
let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
});
afterAll(() => db.drop());

function snapshot(overrides: Partial<AccountImportRequest> = {}): AccountImportRequest {
  return {
    app_user_id: randomUUID(),
    primary_email: `${randomUUID()}@example.test`,
    status: 'active',
    verified_identities: [
      {
        provider: 'google',
        provider_subject: randomUUID(),
        verified_email: null,
        workos_connection_id: null,
        linked_at: '2025-01-02T00:00:00Z',
      },
    ],
    sso_authority: null,
    passkeys: [],
    source_version: 5,
    ...overrides,
  };
}

function ingest(
  request: AccountImportRequest,
  replayMode?: ImportReplayMode,
  bulk?: readonly string[]
) {
  return identityStoreSubjects(new IdentityStore(app), bulk).importAccount({
    environment,
    workload,
    request,
    rpId: 'localhost',
    enforceSsoPolicy: true,
    replayMode,
  });
}

const stale = { outcome: 'refused', error: 'stale' };
const unproved = { outcome: 'refused', error: 'unverified_primary_email' };
const company = { outcome: 'refused', error: 'sso_authority_mismatch' };
const mailbox = UTS_EXACT_MAILBOX_REPLAY;

async function proofCount(subject: string) {
  return (
    await owner.query('SELECT 1 FROM uts.guided_mailbox_import_proofs WHERE account_id = $1', [
      subject,
    ])
  ).rowCount;
}

function key(): AccountImportRequest['passkeys'][number] {
  return {
    credential_id: randomBytes(32).toString('base64url'),
    public_key: randomBytes(64).toString('base64url'),
    user_handle: randomBytes(32).toString('base64url'),
    sign_count: 0,
    aaguid: null,
    transports: ['internal'],
    backup_eligible: false,
    backed_up: false,
    name: 'Synthetic key',
    created_at: '2025-01-02T00:00:00Z',
  };
}

describe('guided primary proof', () => {
  it('first confirms an exact version-bound primary and never installs a mailbox sign-in method', async () => {
    const request = snapshot();
    expect(await ingest(request, mailbox, [])).toEqual({ outcome: 'not_ready' });
    await owner.query('SELECT uts.bulk_import_ready($1, true)', [environment]);
    try {
      expect(await ingest(request, mailbox, [])).toEqual({ outcome: 'imported_mailbox' });
      expect(await proofCount(request.app_user_id)).toBe(1);
      expect(await ingest(request, undefined, [])).toEqual(unproved);
      expect(await ingest(request, mailbox, [])).toEqual({ outcome: 'replayed_mailbox' });
    } finally {
      await owner.query('DELETE FROM uts.web_authority_readiness WHERE environment = $1', [
        environment,
      ]);
    }
    expect(await ingest(request, mailbox, [])).toEqual({ outcome: 'not_ready' });
    expect(
      (
        await owner.query('SELECT provider FROM uts.sign_in_methods WHERE account_id = $1', [
          request.app_user_id,
        ])
      ).rows
    ).toEqual([{ provider: 'google' }]);
    await owner.query('UPDATE uts.accounts SET primary_email = $2 WHERE id = $1', [
      request.app_user_id,
      `other-${request.primary_email}`,
    ]);
    await owner.query('UPDATE uts.accounts SET primary_email = $2 WHERE id = $1', [
      request.app_user_id,
      request.primary_email,
    ]);
    expect(await proofCount(request.app_user_id)).toBe(0);
    expect(await ingest(request, mailbox)).toEqual(unproved);
  });

  it('does not mint authority for an existing ordinary import, even when exact account and address match', async () => {
    const request = snapshot();
    expect(await ingest(request)).toEqual({ outcome: 'imported' });
    const [identity] = request.verified_identities;
    expect(
      await ingest(
        {
          ...request,
          verified_identities: [{ ...identity, verified_email: request.primary_email }],
        },
        mailbox
      )
    ).toEqual(unproved);
    expect(await ingest(request, mailbox)).toEqual(unproved);
    expect(await proofCount(request.app_user_id)).toBe(0);
  });

  it('attests only an agreeing active imported winner with stored exact proof', async () => {
    const request = snapshot();
    const [identity] = request.verified_identities;
    expect(
      await ingest({
        ...request,
        verified_identities: [{ ...identity, verified_email: request.primary_email }],
      })
    ).toEqual({ outcome: 'imported' });
    expect(await ingest(request, mailbox)).toEqual({ outcome: 'replayed_mailbox' });
    expect(await ingest(request)).toEqual({ outcome: 'already_imported' });
    expect(
      await ingest({ ...request, primary_email: `different-${request.primary_email}` }, mailbox)
    ).toEqual(stale);
    expect(
      await ingest(
        { ...request, verified_identities: [{ ...identity, provider_subject: randomUUID() }] },
        mailbox
      )
    ).toEqual(stale);
    await owner.query(
      "UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1",
      [request.app_user_id]
    );
    expect(await ingest(request, mailbox)).toEqual(stale);
    expect(await proofCount(request.app_user_id)).toBe(0);
  });

  it('invalidates the marker on an unconfirmed move even if pending state later clears', async () => {
    const request = snapshot();
    expect(await ingest(request, mailbox)).toEqual({ outcome: 'imported_mailbox' });
    await owner.query(
      'INSERT INTO uts.pending_mailbox_moves (subject, primary_email, source_version) VALUES ($1, $2, $3)',
      [request.app_user_id, request.primary_email, request.source_version]
    );
    expect(await ingest(request, mailbox)).toEqual(stale);
    await owner.query('DELETE FROM uts.pending_mailbox_moves WHERE subject = $1', [
      request.app_user_id,
    ]);
    expect(await proofCount(request.app_user_id)).toBe(0);
    expect(await ingest(request, mailbox)).toEqual(unproved);
  });

  it('preserves a passkey-only account and rejects an unproved winner or changed credential payload', async () => {
    const credential = key();
    const request = snapshot({ verified_identities: [], passkeys: [credential] });
    expect(await ingest(request, mailbox)).toEqual({ outcome: 'imported_mailbox' });
    expect(await ingest(request, mailbox)).toEqual({ outcome: 'replayed_mailbox' });
    expect(
      await ingest(
        {
          ...request,
          passkeys: [{ ...credential, public_key: randomBytes(64).toString('base64url') }],
        },
        mailbox
      )
    ).toEqual(stale);
    const concurrent = snapshot({ verified_identities: [], passkeys: [key()] });
    expect(await ingest(concurrent)).toEqual({ outcome: 'imported' });
    expect(await ingest(concurrent, mailbox)).toEqual(unproved);
  });

  it('preserves provider alias provenance and never substitutes mailbox mode for WorkOS', async () => {
    const domain = `${randomUUID()}.example.test`;
    const appOrg = randomUUID();
    const workosOrg = randomUUID();
    const connection = randomUUID();
    const email = `primary@${domain}`;
    await identityStoreSubjects(new IdentityStore(app)).syncSsoOrganization({
      environment,
      workload,
      operationId: randomUUID(),
      actor: 'system:scim',
      sourceVersion: 1,
      orgId: appOrg,
      workosOrganizationId: workosOrg,
      workosConnectionIds: [connection],
      verifiedDomains: [domain],
      enforcement: 'required',
    });
    expect(await ingest(snapshot({ primary_email: email }), mailbox)).toEqual(company);
    const authority = {
      app_organization_id: appOrg,
      workos_organization_id: workosOrg,
      workos_connection_id: connection,
      role: 'member' as const,
    };
    const request = snapshot({
      primary_email: email,
      verified_identities: [
        {
          provider: 'workos',
          provider_subject: randomUUID(),
          legacy_provider_subject: randomUUID(),
          verified_email: null,
          workos_connection_id: connection,
          linked_at: '2025-01-02T00:00:00Z',
        },
      ],
      sso_authority: authority,
    });
    expect(await ingest(request, UTS_EXACT_IMPORT_REPLAY)).toEqual({ outcome: 'imported' });
    expect(await ingest(request, UTS_EXACT_IMPORT_REPLAY)).toEqual({ outcome: 'replayed_exact' });
    expect(
      await ingest(
        { ...request, sso_authority: { ...authority, workos_connection_id: randomUUID() } },
        UTS_EXACT_IMPORT_REPLAY
      )
    ).toEqual(company);
    const [workos] = request.verified_identities;
    expect(
      await ingest(
        { ...request, verified_identities: [{ ...workos, legacy_provider_subject: randomUUID() }] },
        UTS_EXACT_IMPORT_REPLAY
      )
    ).toEqual(stale);
  });
});
