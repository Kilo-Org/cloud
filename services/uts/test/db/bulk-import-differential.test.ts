import { expect, it } from 'vitest';
import type { AccountImportRequest } from '@kilocode/uts-contracts';
import { IdentityStore } from '../../src/db/client';
import { identityStoreSubjects } from '../../src/subjects/store';
import { renewWebReadiness, TestDatabase } from './harness';

const original: AccountImportRequest = {
  app_user_id: '11111111-1111-4111-8111-111111111111',
  primary_email: 'copy@example.test',
  status: 'active',
  verified_identities: [
    {
      provider: 'github',
      provider_subject: '12345',
      verified_email: 'copy@example.test',
      workos_connection_id: null,
      linked_at: '2026-01-01T00:00:00.000Z',
    },
  ],
  sso_authority: null,
  passkeys: [],
  source_version: 1,
};

async function capture(arm: 'old' | 'new') {
  const fixture = await TestDatabase.create();
  try {
    const login = await fixture.connect('uts_app_a');
    const owner = await fixture.connectAsOwner();
    const store = identityStoreSubjects(new IdentityStore(login), undefined, []);
    const run = async (request: AccountImportRequest) => {
      if (arm === 'new')
        return await store.importAccount({
          environment: 'development',
          workload: 'web',
          request,
          rpId: 'example.test',
        });
      const {
        rows: [result],
      } = await login.query<{ outcome: string; error: string | null }>(
        `SELECT * FROM uts.import_bulk_account('development','web',$1,$2,$3,$4,NULL,$5,'example.test',$6,ARRAY[]::text[])`,
        [
          request.app_user_id,
          request.primary_email,
          request.status,
          JSON.stringify(request.verified_identities),
          JSON.stringify(request.passkeys),
          request.source_version,
        ]
      );
      return result.error === null ? { outcome: result.outcome } : result;
    };
    const cold = await run(original);
    await renewWebReadiness(owner, 'development');
    const unsupported = await run({
      ...original,
      verified_identities: [{ ...original.verified_identities[0], provider: 'apple' }],
    });
    const unverified = await run({ ...original, primary_email: 'wrong@example.test' });
    const created = await run(original);
    const replay = await run(original);
    const collision = await run({
      ...original,
      app_user_id: '22222222-2222-4222-8222-222222222222',
    });
    const {
      rows: [effects],
    } = await owner.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(a) - ARRAY['created_at','updated_at','imported_at']) FROM uts.accounts a) AS accounts,
      (SELECT jsonb_agg(to_jsonb(m) - 'id') FROM uts.sign_in_methods m) AS methods,
      (SELECT jsonb_agg(event - ARRAY['time','id'] ORDER BY id) FROM uts.audit_events) AS audits,
      (SELECT count(*)::int FROM uts.passkey_credentials) AS passkeys,
      (SELECT count(*)::int FROM uts.app_account_events) AS app_events,
      (SELECT count(*)::int FROM uts.pending_mailbox_moves) AS pending_mailbox_moves,
      (SELECT count(*)::int FROM uts.guided_mailbox_import_proofs) AS mailbox_proofs,
      (SELECT count(*)::int FROM uts.credential_removal_fences) AS credential_fences,
      (SELECT count(*)::int FROM uts.subject_tombstones) AS tombstones`);
    return { outputs: [cold, unsupported, unverified, created, replay, collision], effects };
  } finally {
    await fixture.drop();
  }
}

it('matches the guarded bulk importer on cold, unsupported, unverified, new, replay and collision cases', async () => {
  const base = await capture('old');
  expect(base.outputs).toEqual([
    { outcome: 'not_ready' },
    { outcome: 'refused', error: 'unsupported_provider' },
    { outcome: 'refused', error: 'unverified_primary_email' },
    { outcome: 'imported' },
    { outcome: 'already_imported' },
    { outcome: 'refused', error: 'email_taken' },
  ]);
  expect(base.effects.accounts).toHaveLength(1);
  expect(base.effects.methods).toHaveLength(1);
  expect(base.effects.audits).toHaveLength(1);
  expect(await capture('old')).toEqual(base);
  expect(await capture('new')).toEqual(base);
});
