import {
  UTS_EXACT_IMPORT_REPLAY,
  UTS_EXACT_MAILBOX_REPLAY,
  type AccountImportRequest,
} from '@kilocode/uts-contracts';
import { guidedImportReplayMode } from './guided-migration';

const snapshot: AccountImportRequest = {
  app_user_id: 'fixture-guided',
  primary_email: 'fixture@example.test',
  status: 'active',
  verified_identities: [
    {
      provider: 'linkedin',
      provider_subject: 'verified-replacement',
      legacy_provider_subject: 'legacy-subject',
      verified_email: null,
      workos_connection_id: null,
      linked_at: '2026-01-02T03:04:05.000Z',
    },
  ],
  sso_authority: null,
  passkeys: [],
  source_version: 1,
};

it('requests exact mailbox attestation for a replacement with freshly proved primary email', () => {
  expect(guidedImportReplayMode(snapshot, true, true)).toBe(UTS_EXACT_MAILBOX_REPLAY);
  expect(guidedImportReplayMode(snapshot, true, false)).toBe(UTS_EXACT_IMPORT_REPLAY);
});

it('does not substitute the Web mailbox receipt for exact company authority', () => {
  const company: AccountImportRequest = {
    ...snapshot,
    sso_authority: {
      app_organization_id: '93eb66dd-a3c7-4ead-b6b9-da21b7eb6285',
      workos_connection_id: 'conn_owned_fixture',
      workos_organization_id: 'org_owned_fixture',
      role: 'member',
    },
  };
  expect(guidedImportReplayMode(company, true, true)).toBe(UTS_EXACT_IMPORT_REPLAY);
});

it('keeps alias replay when a method already proves the exact current primary', () => {
  const verified: AccountImportRequest = {
    ...snapshot,
    verified_identities: [
      ...snapshot.verified_identities,
      {
        provider: 'github',
        provider_subject: 'verified-primary',
        verified_email: snapshot.primary_email,
        workos_connection_id: null,
        linked_at: '2026-01-02T03:04:05.000Z',
      },
    ],
  };
  expect(guidedImportReplayMode(verified, true, true)).toBe(UTS_EXACT_IMPORT_REPLAY);
  expect(guidedImportReplayMode(verified, false, false)).toBeUndefined();
});

it('keeps direct email sign-in outside the mailbox replay arm', () => {
  const email: AccountImportRequest = {
    ...snapshot,
    verified_identities: [
      {
        provider: 'email',
        provider_subject: snapshot.primary_email,
        verified_email: snapshot.primary_email,
        workos_connection_id: null,
        linked_at: '2026-01-02T03:04:05.000Z',
      },
    ],
  };
  expect(guidedImportReplayMode(email, false, true)).toBeUndefined();
});
