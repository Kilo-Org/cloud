import type * as DrizzleOrm from 'drizzle-orm';
import type { WebMirrorImportRequest } from '@kilocode/uts-contracts';
import type { SsoAuthorityRow } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { loadWebAccountMirror } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { deliverSnapshot, settleMirror, ssoRequiredForEmail } from './uts-signin-settle';

const mockExecute = jest.fn<Promise<{ rows: unknown[] }>, [unknown]>();
const mockTransaction = jest.fn<Promise<unknown>, [unknown, unknown?]>();
const mockResolveSsoAuthority = jest.fn<Promise<unknown>, [string, unknown?]>();
const mockDeliverAccountImport = jest.fn<Promise<unknown>, [WebMirrorImportRequest]>();
const mockPrecomputeDeletionEmailHmac = jest.fn<Promise<unknown>, [string]>();

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const { sql } = jest.requireActual<typeof DrizzleOrm>('drizzle-orm');
  return {
    auto_deleted_at: { deleted_at: sql`now()` },
    sql,
    db: {
      execute: (...args: [unknown]) => mockExecute(...args),
      transaction: (...args: [unknown, unknown?]) => mockTransaction(...args),
    },
  };
});
jest.mock('@/lib/after-response', () => ({
  runAfterResponse: jest.fn(async () => {}),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  hasPendingWorkosRestorationInvite: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-snapshot', () => ({
  loadWebAccountMirror: jest.fn(),
}));
const mockLoadWebAccountMirror = jest.mocked(loadWebAccountMirror);
jest.mock('@kilocode/web-shared/lib/uts-bff/user-sso-authority', () => ({
  ssoClaimsJsonAgg: 'ssoClaims.claims',
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    resolveSsoAuthorityForDomain: (...args: [string, unknown?]) => mockResolveSsoAuthority(...args),
  };
});
jest.mock('@/lib/user/deletion-queue/deletion-identity-fence', () => ({
  precomputeDeletionEmailHmac: (...args: [string]) => mockPrecomputeDeletionEmailHmac(...args),
  deletionFenceVerdict: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-operator', () => ({
  webMirrorAccountOperator: () => ({
    deliverAccountImport: (...args: [WebMirrorImportRequest]) => mockDeliverAccountImport(...args),
  }),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-import-outbox', () => ({
  hasPendingWebAuthorityEffectsSql: () => 'false',
  acknowledgeImmediateUtsAccountImport: jest.fn(async () => undefined),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-outbox', () => ({
  webAuthorityEnabled: () => false,
  enqueueUserAuthority: jest.fn(),
  holdsWebAuthority: jest.fn(),
  userAuthorityActor: jest.fn(),
  withWebAuthorityWriter: jest.fn(),
}));

const SOURCE_VERSION = 1_700_000_000_000;
const APP_ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
const WORKOS_ORGANIZATION_ID = 'org_live';
const SUBJECT = 'user-1';

function snapshotFor(domain: string): WebMirrorImportRequest {
  return {
    mode: 'web_mirror',
    app_user_id: SUBJECT,
    primary_email: `member@${domain}`,
    status: 'active',
    verified_identities: [],
    sso_authority: {
      app_organization_id: APP_ORGANIZATION_ID,
      workos_organization_id: WORKOS_ORGANIZATION_ID,
      workos_connection_id: 'conn_live',
    },
    passkeys: [],
    source_version: SOURCE_VERSION,
    rp_id: 'example.test',
  };
}

function evaluationRow(domain: string, workosOrganizationId: string | null) {
  const claims: SsoAuthorityRow[] = [
    {
      id: APP_ORGANIZATION_ID,
      domain,
      matchedDomain: domain,
      parentOrganizationId: null,
      workosOrganizationId,
    },
  ];
  return {
    google_user_email: `member@${domain}`,
    normalized_email: null,
    blocked_at: null,
    blocked_reason: null,
    updated_at: new Date(SOURCE_VERSION).toISOString(),
    account_deletion_requested_at: null,
    deletion_active: false,
    auth_version: null,
    auth_deleted: null,
    auth_mailbox_unconfirmed: null,
    pending_authority: false,
    is_member: true,
    sso_claims: claims,
  };
}

beforeEach(() => {
  mockExecute.mockReset();
  mockLoadWebAccountMirror.mockReset();
  mockResolveSsoAuthority.mockReset();
  mockDeliverAccountImport.mockReset().mockImplementation(async snapshot => ({
    status: 200,
    retryAfterMs: 0,
    result: { outcome: 'imported', source_version: snapshot.source_version },
  }));
  mockPrecomputeDeletionEmailHmac.mockReset().mockImplementation(async email => ({
    ok: true,
    hmac: 'hmac',
    normalizedEmail: email,
  }));
  mockTransaction.mockReset().mockImplementation(async callback => {
    const run = callback as (tx: unknown) => Promise<unknown>;
    return run({ execute: (...args: [unknown]) => mockExecute(...args) });
  });
});

it('starts the mirror load eagerly with the pending WorkOS restoration organization', async () => {
  mockExecute.mockResolvedValue({
    rows: [
      {
        google_user_email: 'member@example.test',
        blocked_at: null,
        blocked_reason: null,
        sso_domain: null,
        sso_claims: null,
      },
    ],
  });
  mockLoadWebAccountMirror.mockResolvedValueOnce({
    outcome: 'temporarily_unavailable',
    reason: 'uts_registration_unavailable',
    retryAfterMs: 0,
  });
  await expect(
    settleMirror({
      subject: SUBJECT,
      sso: false,
      pendingWorkosRestorationFor: APP_ORGANIZATION_ID,
    })
  ).resolves.toEqual({ outcome: 'retry' });
  expect(mockLoadWebAccountMirror).toHaveBeenCalledWith(SUBJECT, undefined, undefined, {
    pendingWorkosRestorationFor: APP_ORGANIZATION_ID,
  });
});

it('returns a blocked owner refusal without awaiting a stalled mirror load or refreshing it', async () => {
  mockExecute.mockResolvedValue({
    rows: [
      {
        google_user_email: 'member@example.test',
        blocked_at: '2026-01-01T00:00:00.000Z',
        blocked_reason: 'abuse',
        sso_domain: null,
        sso_claims: null,
      },
    ],
  });
  mockLoadWebAccountMirror.mockReturnValueOnce(new Promise<never>(() => {}));
  const refreshSource = jest.fn();
  await expect(settleMirror({ subject: SUBJECT, sso: false, refreshSource })).resolves.toEqual({
    outcome: 'refused',
    reason: 'account_blocked',
  });
  expect(mockLoadWebAccountMirror).toHaveBeenCalledTimes(1);
  expect(refreshSource).not.toHaveBeenCalled();
});

it('runs the post-check refresh only after the owner and SSO checks pass', async () => {
  mockExecute.mockResolvedValue({
    rows: [
      {
        google_user_email: 'member@example.test',
        blocked_at: null,
        blocked_reason: null,
        sso_domain: null,
        sso_claims: null,
      },
    ],
  });
  const initial = { outcome: 'unsupported_snapshot', reason: 'too_many_identities' } as const;
  mockLoadWebAccountMirror.mockResolvedValueOnce(initial);
  const refreshSource = jest.fn(async (): Promise<{ outcome: 'refused'; reason: string }> => ({
    outcome: 'refused',
    reason: 'refreshed',
  }));
  await expect(settleMirror({ subject: SUBJECT, sso: false, refreshSource })).resolves.toEqual({
    outcome: 'refused',
    reason: 'refreshed',
  });
  expect(refreshSource).toHaveBeenCalledWith(initial);
});

it('settles a mirror snapshot whose live WorkOS organization binding matches', async () => {
  mockExecute.mockResolvedValue({ rows: [evaluationRow('example.test', WORKOS_ORGANIZATION_ID)] });
  await expect(deliverSnapshot(SUBJECT, snapshotFor('example.test'))).resolves.toEqual({
    outcome: 'ready',
    accountId: SUBJECT,
  });
  expect(mockDeliverAccountImport).toHaveBeenCalledTimes(1);
});

it.each([
  ['mismatched', 'org_superseded'],
  ['unbound', null],
] as const)(
  'retries when the live WorkOS organization binding is %s',
  async (_label, liveWorkosOrganizationId) => {
    mockExecute.mockResolvedValue({
      rows: [evaluationRow('example.test', liveWorkosOrganizationId)],
    });
    await expect(deliverSnapshot(SUBJECT, snapshotFor('example.test'))).resolves.toEqual({
      outcome: 'retry',
    });
    expect(mockDeliverAccountImport).not.toHaveBeenCalled();
  }
);

it('enforces the WorkOS organization binding on the punycode fallback', async () => {
  mockResolveSsoAuthority.mockResolvedValue({
    status: 'required',
    domain: 'xn--mnchen-3ya.test',
    sourceOrganizationId: APP_ORGANIZATION_ID,
    workosOrganizationId: WORKOS_ORGANIZATION_ID,
  });
  mockExecute.mockResolvedValue({
    rows: [evaluationRow('xn--mnchen-3ya.test', 'org_row_stale')],
  });
  await expect(deliverSnapshot(SUBJECT, snapshotFor('xn--mnchen-3ya.test'))).resolves.toEqual({
    outcome: 'ready',
    accountId: SUBJECT,
  });
  expect(mockResolveSsoAuthority).toHaveBeenCalledWith('xn--mnchen-3ya.test', expect.anything());
});

it('uses the canonical resolver when a raw domain normalizes to ASCII', async () => {
  mockResolveSsoAuthority.mockResolvedValue({
    status: 'required',
    domain: 'acme.test',
    sourceOrganizationId: APP_ORGANIZATION_ID,
    workosOrganizationId: WORKOS_ORGANIZATION_ID,
  });
  mockExecute.mockResolvedValue({
    rows: [evaluationRow('acme.test', WORKOS_ORGANIZATION_ID)],
  });
  await expect(deliverSnapshot(SUBJECT, snapshotFor('ａｃｍｅ.test'))).resolves.toEqual({
    outcome: 'ready',
    accountId: SUBJECT,
  });
  expect(mockResolveSsoAuthority).toHaveBeenCalledWith('ａｃｍｅ.test', expect.anything());
});

it('matches a legacy fullwidth claim for its canonical ASCII domain', async () => {
  mockExecute.mockResolvedValue({
    rows: [evaluationRow('ａｃｍｅ.test', WORKOS_ORGANIZATION_ID)],
  });
  await expect(deliverSnapshot(SUBJECT, snapshotFor('acme.test'))).resolves.toEqual({
    outcome: 'ready',
    accountId: SUBJECT,
  });
  expect(mockResolveSsoAuthority).not.toHaveBeenCalled();
});

it('resolves SSO for a Greek email without lowercasing the domain first', async () => {
  mockResolveSsoAuthority.mockResolvedValue({
    status: 'required',
    domain: 'xn--0xai.test',
    sourceOrganizationId: APP_ORGANIZATION_ID,
    workosOrganizationId: WORKOS_ORGANIZATION_ID,
  });
  await expect(ssoRequiredForEmail(['member', 'ΟΣ.test'].join('@'))).resolves.toBe(true);
  expect(mockResolveSsoAuthority).toHaveBeenCalledWith('ΟΣ.test');
});

it('retries when the live WorkOS organization binding rotates during delivery', async () => {
  mockExecute
    .mockResolvedValueOnce({ rows: [evaluationRow('example.test', WORKOS_ORGANIZATION_ID)] })
    .mockResolvedValueOnce({ rows: [evaluationRow('example.test', 'org_rotated')] });
  await expect(deliverSnapshot(SUBJECT, snapshotFor('example.test'))).resolves.toEqual({
    outcome: 'retry',
  });
  expect(mockDeliverAccountImport).toHaveBeenCalledTimes(1);
});

it.each([
  ['matching', WORKOS_ORGANIZATION_ID, 'ready'],
  ['mismatched', 'org_superseded', 'retry'],
  ['unbound', null, 'retry'],
] as const)(
  'enforces the WorkOS organization binding on the non-ASCII fallback when it is %s',
  async (_label, liveWorkosOrganizationId, outcome) => {
    mockResolveSsoAuthority.mockResolvedValue({
      status: 'required',
      domain: 'münchen.test',
      sourceOrganizationId: APP_ORGANIZATION_ID,
      workosOrganizationId: liveWorkosOrganizationId,
    });
    const rowWorkosOrganizationId =
      liveWorkosOrganizationId === WORKOS_ORGANIZATION_ID
        ? 'org_row_stale'
        : WORKOS_ORGANIZATION_ID;
    mockExecute.mockResolvedValue({
      rows: [evaluationRow('münchen.test', rowWorkosOrganizationId)],
    });
    await expect(deliverSnapshot(SUBJECT, snapshotFor('münchen.test'))).resolves.toEqual(
      outcome === 'ready' ? { outcome: 'ready', accountId: SUBJECT } : { outcome: 'retry' }
    );
    expect(mockResolveSsoAuthority).toHaveBeenCalled();
  }
);
