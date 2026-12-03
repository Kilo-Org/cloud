import {
  UTS_EXACT_IMPORT_REPLAY,
  UTS_EXACT_MAILBOX_REPLAY,
  type AccountImportRequest,
} from '@kilocode/uts-contracts';
import {
  getGuidedMigrationScreen,
  guidedImportReplayMode,
  handleGuidedMigrationAction,
} from './guided-migration';

const mockRedis = { get: jest.fn(), eval: jest.fn() };
const mockSession = jest.fn();
const mockReview = jest.fn();
const mockStart = jest.fn();
const mockClaim = jest.fn();
const mockReserve = jest.fn();
const mockSettle = jest.fn();

jest.mock('@kilocode/web-shared/lib/redis', () => ({ getRedisClient: () => mockRedis }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  readLegacyMigrationSession: () => mockSession(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-snapshot', () => ({
  loadGuidedUtsAccountSnapshot: (...args: unknown[]) => mockReview(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/guided-subject-owner', () => ({
  reserveGuidedSubjects: (...args: unknown[]) => mockReserve(...args),
  settleGuidedSubjectReservation: (...args: unknown[]) => mockSettle(...args),
}));
jest.mock('./guided-migration-config', () => ({ guidedMigrationEnvironment: () => 'development' }));
jest.mock('./guided-migration-client', () => ({
  startGuidedProvider: (...args: unknown[]) => mockStart(...args),
  claimGuidedProvider: (...args: unknown[]) => mockClaim(...args),
  guidedUtsConnection: () => ({ issuer: 'http://127.0.0.1:1', mint: () => 'fixture' }),
}));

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

beforeEach(() => jest.clearAllMocks());

it.each([
  'fresh',
  'pre-binding',
  'pre-binding-attempt',
  'pre-binding-ambiguous',
  'ambiguous',
] as const)(
  'carries the exact held replacement from a %s same-account flow into mailbox replay',
  async initial => {
    const webFlow = 'f637e232-4487-49fd-99fc-5103e00b5ce7';
    const resumeFlow = 'e9ae92ef-14a1-43db-9eca-c39ac991e7fb';
    const authenticatedAt = Math.floor(Date.now() / 1000);
    const fingerprint = 'a'.repeat(64);
    let raw = JSON.stringify({
      id: webFlow,
      fingerprint,
      expiresAt: authenticatedAt * 1000 + 600_000,
      confirmed: true,
      importing: initial === 'pre-binding-ambiguous' ? true : undefined,
      attempt:
        initial === 'pre-binding-attempt'
          ? {
              id: '3db8f887-f751-470c-9537-cd04b9b7a025',
              provider: 'linkedin',
              oldSubject: 'legacy-subject',
              state: { phase: 'launched', registration: 'registration' },
            }
          : undefined,
      replacements:
        initial === 'pre-binding' || initial === 'pre-binding-ambiguous'
          ? [
              {
                provider: 'linkedin',
                oldSubject: 'legacy-subject',
                subject: 'verified-replacement',
                issuer: 'https://fixture.example.test',
                registration: 'registration',
              },
            ]
          : [],
    });
    mockRedis.get.mockImplementation(() => raw);
    mockRedis.eval.mockImplementation((_script, _keys, [old, next]: [string, string]) => {
      expect(old).toBe(raw);
      raw = next;
      return 1;
    });
    mockSession.mockReturnValue({
      auth: {
        user: { id: snapshot.app_user_id, google_user_email: snapshot.primary_email },
        webSessionId: 'fixture-session',
        authenticatedAt,
      },
      provider: 'github',
      methodKey: 'fixture-method',
    });
    const current = {
      fingerprint,
      methodKeys: ['fixture-method'],
      primaryEmail: snapshot.primary_email,
    };
    mockReview.mockImplementation((_userId, { replacements }) =>
      replacements.length
        ? { outcome: 'snapshot', current, snapshot }
        : {
            outcome: 'guided',
            current,
            pending: [{ provider: 'linkedin', oldSubject: 'legacy-subject' }],
          }
    );
    mockStart.mockReturnValue({
      launch_url: 'http://127.0.0.1:1',
      launch_token: 'fixture',
      registration: 'registration',
    });
    mockClaim.mockReturnValue({
      status: 'verified',
      provider: 'linkedin',
      subject: 'verified-replacement',
      registration: 'registration',
      issuer: 'https://fixture.example.test',
    });
    mockReserve.mockImplementation((_user, _flow, _replacements, _pepper, review) => review());
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        Response.json({
          outcome: 'already_imported',
          account_id: snapshot.app_user_id,
          replay_attestation: UTS_EXACT_MAILBOX_REPLAY,
        })
      );
    try {
      if (initial === 'pre-binding-ambiguous') {
        const custody = raw;
        expect(await handleGuidedMigrationAction({ action: 'retry' }, resumeFlow)).toEqual({
          kind: 'settling',
        });
        expect(raw).toBe(custody);
        expect(mockReserve).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        return;
      }
      if (initial === 'pre-binding-attempt') {
        expect(
          await handleGuidedMigrationAction(
            { action: 'claim', completionToken: 'c'.repeat(43) },
            resumeFlow
          )
        ).toEqual({ kind: 'failed' });
        expect(mockClaim).not.toHaveBeenCalled();
      }
      const screen = await getGuidedMigrationScreen(resumeFlow);
      if (screen.kind !== 'reconnect') throw new Error(`Expected reconnect, got ${screen.kind}`);
      expect(
        await handleGuidedMigrationAction(
          { action: 'start', selection: screen.selection },
          resumeFlow
        )
      ).toMatchObject({ kind: 'launch' });
      const intent: unknown = mockStart.mock.calls[0]?.[0];
      expect(intent).toEqual(expect.any(String));
      expect(mockStart).toHaveBeenCalledWith(
        intent,
        'linkedin',
        authenticatedAt * 1000 + 600_000,
        undefined,
        resumeFlow,
        {
          app_user_id: snapshot.app_user_id,
          web_flow_id: webFlow,
          legacy_provider_subject: 'legacy-subject',
        }
      );
      const token = 'b'.repeat(43);
      if (initial === 'ambiguous') {
        fetch.mockRejectedValueOnce(new Error('Receipt lost'));
        expect(
          await handleGuidedMigrationAction({ action: 'claim', completionToken: token }, resumeFlow)
        ).toEqual({ kind: 'settling' });
        const custody = raw;
        expect(JSON.parse(custody)).toMatchObject({
          importing: true,
          replacements: [{ intentId: intent }],
        });
        mockReview.mockReturnValueOnce({
          outcome: 'snapshot',
          current: { ...current, fingerprint: 'b'.repeat(64) },
          snapshot,
        });
        expect(await handleGuidedMigrationAction({ action: 'retry' }, resumeFlow)).toEqual({
          kind: 'settling',
        });
        expect(raw).toBe(custody);
        expect(fetch).toHaveBeenCalledTimes(1);
        fetch.mockResolvedValueOnce(
          Response.json({ outcome: 'refused', error: 'identity_taken' }, { status: 409 })
        );
        expect(await handleGuidedMigrationAction({ action: 'retry' }, resumeFlow)).toEqual({
          kind: 'settling',
        });
        expect(JSON.parse(raw)).toEqual({ ...JSON.parse(custody), replayingImport: true });
        expect(await handleGuidedMigrationAction({ action: 'retry' }, resumeFlow)).toEqual({
          kind: 'view',
        });
      } else {
        expect(
          await handleGuidedMigrationAction({ action: 'claim', completionToken: token }, resumeFlow)
        ).toEqual({ kind: 'view' });
      }
      expect(mockClaim).toHaveBeenCalledWith(intent, token);
      expect(JSON.parse(raw)).toMatchObject({ replacements: [{ intentId: intent }], done: true });
      expect(mockSettle).toHaveBeenCalledWith(snapshot.app_user_id, webFlow, 'confirmed');
      const request = fetch.mock.calls[0]?.[1];
      expect(new Headers(request?.headers).get('UTS-Import-Replay')).toBe(UTS_EXACT_MAILBOX_REPLAY);
      expect(typeof request?.body === 'string' && JSON.parse(request.body)).toEqual({
        ...snapshot,
        guided_import: {
          web_flow_id: webFlow,
          attempts: [
            {
              intent_id: intent,
              provider: 'linkedin',
              legacy_provider_subject: 'legacy-subject',
              registration: 'registration',
              issuer: 'https://fixture.example.test',
            },
          ],
        },
      });
    } finally {
      fetch.mockRestore();
    }
  }
);
