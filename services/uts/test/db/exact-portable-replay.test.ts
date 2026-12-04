import { randomBytes, randomUUID } from 'node:crypto';
import {
  type AccountImportRequest,
  type ImportReplayMode,
  UTS_EXACT_PORTABLE_REPLAY,
} from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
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
  app = await db.connect('uts_import');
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

function ingest(request: AccountImportRequest, replayMode: ImportReplayMode) {
  return identityStoreSubjects(new IdentityStore(app)).importAccount({
    environment,
    workload,
    request,
    rpId: 'localhost',
    enforceSsoPolicy: true,
    replayMode,
  });
}

const stale = { outcome: 'refused', error: 'stale' };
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

it('confirms replay only while the same active account still holds the portable proofs', async () => {
  const passkey = key();
  const base = snapshot({ passkeys: [passkey] });
  const identities = base.verified_identities.map(identity => ({
    ...identity,
    verified_email: base.primary_email,
  }));
  const request = { ...base, verified_identities: identities };
  const replay = UTS_EXACT_PORTABLE_REPLAY;
  await expect(ingest(request, replay)).resolves.toMatchObject({ outcome: 'imported' });
  await expect(ingest(request, replay)).resolves.toMatchObject({ outcome: 'replayed_exact' });
  await expect(
    ingest({ ...request, passkeys: [{ ...passkey, public_key: key().public_key }] }, replay)
  ).resolves.toEqual(stale);
  await expect(
    ingest(
      {
        ...request,
        verified_identities: identities.map(identity => ({
          ...identity,
          provider_subject: randomUUID(),
        })),
      },
      replay
    )
  ).resolves.toEqual(stale);
  await owner.query(
    "UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1",
    [base.app_user_id]
  );
  await expect(ingest(request, replay)).resolves.toEqual(stale);
});
