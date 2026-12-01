import { describe, expect, it } from 'vitest';
import { createUtsAccountOperator } from './account-operator';
import type { AccountImportRequest } from './subjects';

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
const opts = { exactReplay: true };

function operator(
  body: object,
  status = 200,
  expectedHeader: string | null = 'exact_active_import'
) {
  return createUtsAccountOperator({
    mint: async () => 'fixture-token',
    fetchImpl: async (_url, init) => {
      expect(new Headers(init?.headers).get('UTS-Import-Replay')).toBe(expectedHeader);
      expect(init?.body).toBe(JSON.stringify(snapshot));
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
