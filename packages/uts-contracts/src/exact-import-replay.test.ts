import { describe, expect, it, vi } from 'vitest';
import { createUtsAccountOperator } from './account-operator';
import {
  UTS_EXACT_PORTABLE_REPLAY,
  type AccountImportRequest,
  type WebMirrorImportRequest,
} from './subjects';

const ordinary: AccountImportRequest = {
  app_user_id: 'oauth/account',
  primary_email: 'owner@example.test',
  status: 'active',
  source_version: 40,
  passkeys: [],
  sso_authority: null,
  verified_identities: [
    {
      provider: 'email',
      provider_subject: 'owner@example.test',
      verified_email: 'owner@example.test',
      linked_at: '2024-01-01T00:00:00.000Z',
      workos_connection_id: null,
    },
  ],
};
const mirror: WebMirrorImportRequest = { ...ordinary, mode: 'web_mirror', rp_id: 'example.test' };
const receipt = { outcome: 'already_imported', account_id: ordinary.app_user_id };

function operator(answer: object, status = 200) {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json(answer, { status }));
  return createUtsAccountOperator({
    issuer: 'http://localhost:8800',
    fetchImpl,
    mint: async () => 'fixture',
  });
}

describe('portable import receipt transport', () => {
  it('only accepts a matching attestation when exact replay was requested', async () => {
    const attested = { ...receipt, replay_attestation: UTS_EXACT_PORTABLE_REPLAY };
    await expect(
      operator(attested).importAccount(ordinary, { exactReplay: UTS_EXACT_PORTABLE_REPLAY })
    ).resolves.toEqual({
      outcome: 'already_imported',
      replay_attestation: UTS_EXACT_PORTABLE_REPLAY,
    });
    await expect(operator(attested).importAccount(ordinary)).resolves.toEqual({
      outcome: 'unavailable',
    });
    await expect(operator(receipt).importAccount(ordinary)).resolves.toEqual({
      outcome: 'already_imported',
    });
  });
});

describe('versioned mirror receipt transport', () => {
  it.each([
    [receipt, 200],
    [{ ...receipt, source_version: 39 }, 200],
    [{ ...receipt, source_version: 41 }, 200],
    [{ ...receipt, source_version: 40, account_id: 'oauth/another' }, 200],
    [{ ...receipt, source_version: 40, replay_attestation: UTS_EXACT_PORTABLE_REPLAY }, 200],
    [{ ...receipt, source_version: 40 }, 409],
  ])('does not settle a mismatched success body or status', async (body, status) => {
    await expect(operator(body, status).deliverAccountImport(mirror)).resolves.toMatchObject({
      result: { outcome: 'unavailable' },
    });
  });

  it('accepts a replay of the exact attempted owner and version', async () => {
    await expect(
      operator({ ...receipt, source_version: 40 }).deliverAccountImport(mirror)
    ).resolves.toMatchObject({ result: { outcome: 'already_imported', source_version: 40 } });
  });
});
