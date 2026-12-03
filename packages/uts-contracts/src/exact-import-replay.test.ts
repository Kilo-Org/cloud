import { describe, expect, it } from 'vitest';
import { createUtsAccountOperator } from './account-operator';
import {
  UTS_EXACT_IMPORT_REPLAY,
  UTS_EXACT_MAILBOX_REPLAY,
  type AccountImportRequest,
} from './subjects';

const snapshot: AccountImportRequest = {
  app_user_id: 'oauth/google:fixture',
  primary_email: 'fixture@example.com',
  status: 'active',
  verified_identities: [
    {
      provider: 'google',
      provider_subject: 'fixture-subject',
      legacy_provider_subject: 'fixture-subject',
      verified_email: 'fixture@example.com',
      workos_connection_id: null,
      linked_at: '2025-01-02T03:04:05Z',
    },
  ],
  sso_authority: null,
  passkeys: [],
  source_version: 1,
};

const ordinary = { outcome: 'already_imported', account_id: snapshot.app_user_id };
const attested = { ...ordinary, replay_attestation: 'exact_active_import' };
const opts = { exactReplay: UTS_EXACT_IMPORT_REPLAY } as const;

function operator(
  body: object,
  status = 200,
  expectedHeader: string | null = UTS_EXACT_IMPORT_REPLAY,
  expectedSnapshot = snapshot
) {
  return createUtsAccountOperator({
    mint: async () => 'fixture-token',
    fetchImpl: async (_url, init) => {
      expect(new Headers(init?.headers).get('UTS-Import-Replay')).toBe(expectedHeader);
      expect(init?.body).toBe(JSON.stringify(expectedSnapshot));
      return Response.json(body, { status });
    },
  });
}

describe('an exact replay receipt', () => {
  it('only preserves the discriminator for a successful same-ID aliased replay', async () => {
    expect(await operator(attested).importAccount(snapshot, opts)).toEqual({
      outcome: 'already_imported',
      replay_attestation: 'exact_active_import',
    });
    expect(await operator(ordinary).importAccount(snapshot, opts)).toEqual({
      outcome: 'already_imported',
    });
    expect(
      await operator(attested).importAccount({ ...snapshot, verified_identities: [] }, opts)
    ).toEqual({ outcome: 'unsupported_snapshot' });
    expect(await operator(ordinary, 200, null).importAccount(snapshot)).toEqual({
      outcome: 'already_imported',
    });
    for (const response of [
      operator(attested, 409),
      operator({ ...attested, account_id: 'oauth/google:wrong' }),
      operator({ ...attested, outcome: 'imported' }),
      operator({ ...attested, replay_attestation: 'any-account' }),
    ]) {
      expect(await response.importAccount(snapshot, opts)).toEqual({ outcome: 'unavailable' });
    }
  });

  it.each(['imported', 'already_imported'] as const)(
    'distinguishes a qualified mailbox %s response from a bare or mismatched response',
    async outcome => {
      const mailboxSnapshot = { ...snapshot, verified_identities: [] };
      const answer = { ...ordinary, outcome };
      const mailboxOpts = { exactReplay: UTS_EXACT_MAILBOX_REPLAY } as const;
      const send = (body: object) =>
        operator(body, 200, UTS_EXACT_MAILBOX_REPLAY, mailboxSnapshot).importAccount(
          mailboxSnapshot,
          mailboxOpts
        );
      expect(await send({ ...answer, replay_attestation: UTS_EXACT_MAILBOX_REPLAY })).toEqual({
        outcome,
        replay_attestation: UTS_EXACT_MAILBOX_REPLAY,
      });
      expect(await send(answer)).toEqual({ outcome });
      expect(await send({ ...answer, replay_attestation: UTS_EXACT_IMPORT_REPLAY })).toEqual({
        outcome: 'unavailable',
      });
    }
  );

  it('sends claimed replacement evidence only with explicit exact replay', async () => {
    const replacementSnapshot: AccountImportRequest = {
      ...snapshot,
      verified_identities: [
        ...snapshot.verified_identities,
        {
          provider: 'linkedin',
          provider_subject: 'new-subject',
          legacy_provider_subject: 'old-subject',
          verified_email: null,
          workos_connection_id: null,
          linked_at: '2025-01-02T03:04:05Z',
        },
      ],
    };
    const guidedImport = {
      web_flow_id: 'f637e232-4487-49fd-99fc-5103e00b5ce7',
      attempts: [
        {
          intent_id: '0a67261e-33de-43b9-822c-e3c195dfe5d3',
          provider: 'linkedin' as const,
          legacy_provider_subject: 'old-subject',
          registration: 'fixture-registration',
          issuer: 'https://fixture.example.com',
        },
      ],
    };
    const expected = { ...replacementSnapshot, guided_import: guidedImport };
    const transport = operator(attested, 200, UTS_EXACT_IMPORT_REPLAY, expected);
    expect(await transport.importAccount(replacementSnapshot, { ...opts, guidedImport })).toEqual({
      outcome: 'already_imported',
      replay_attestation: UTS_EXACT_IMPORT_REPLAY,
    });
    expect(await transport.importAccount(replacementSnapshot, { guidedImport })).toEqual({
      outcome: 'unsupported_snapshot',
    });
    expect(await transport.importAccount(expected, opts)).toEqual({
      outcome: 'unsupported_snapshot',
    });
    expect((await transport.deliverAccountImport(expected)).result).toEqual({
      outcome: 'unsupported_snapshot',
    });
  });

  it('keeps bulk delivery on the ordinary contract', async () => {
    expect(await operator(ordinary, 200, null).deliverAccountImport(snapshot)).toEqual({
      result: { outcome: 'already_imported' },
      status: 200,
      retryAfterMs: 0,
    });
    expect(await operator(attested, 200, null).deliverAccountImport(snapshot)).toEqual({
      result: { outcome: 'unavailable' },
      status: 200,
      retryAfterMs: 0,
    });
  });
});
