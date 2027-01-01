import { randomUUID } from 'node:crypto';
import { and, eq, inArray, ne } from 'drizzle-orm';
import {
  blacklisted_domains,
  kilocode_users,
  organization_invitations,
  organization_membership_removals,
  organizations,
  organization_memberships,
  organization_sso_domains,
  user_auth_provider,
  user_deletion_requests,
  uts_account_import_outbox,
  uts_auth_import_handoffs,
  uts_mailbox_proof_corrections,
  uts_web_authority_outbox,
  uts_web_authority_versions,
  type User,
} from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
} from '@kilocode/db/schema-types';
import type { AccountImportDelivery, WebMirrorImportRequest } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { CLAUDE_OIDC_ISSUER } from '@kilocode/web-shared/lib/auth/claude/config';
import {
  defineTestUserInsert,
  deleteTransactionalEmailLogForUsers,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearEmailBlacklistCache } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { acceptOrganizationInvite } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  clearProfileRedirectPathCache,
  readCachedProfileRedirectPath,
} from '@kilocode/web-shared/lib/organizations/profile-redirect-path-cache';
import { WORKOS_PROOF_ISSUER } from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';
import { pushCommittedWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { hmacDeletionEmail } from '@/lib/user/deletion-queue/deletion-hmac';
import { normalizeDeletionEmail } from '@/lib/user/deletion-queue/deletion-intake';
import { createSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete-reasons';
import { lookupWorkosConnection } from '@/lib/organizations/workos-authority';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import { clearUtsCopyFixtures } from '@/tests/helpers/uts-copy-fixtures';
import { readMailboxProofQuarantineState } from '@/lib/user/mailbox-proof-quarantine';
import type * as AccountSnapshotModule from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { currentTraceContext } from '@kilocode/web-shared/lib/observability/trace-context';
import { POST } from './route';

jest.mock('@/lib/internal-api-auth', () => ({
  verifyInternalServiceCall: jest.fn(),
}));
const mockSend = jest.fn<Promise<AccountImportDelivery>, [WebMirrorImportRequest]>();
const mockEmailReserved = jest.fn<Promise<boolean | null>, [string, string]>();
jest.mock('@/lib/organizations/workos-authority', () => ({ lookupWorkosConnection: jest.fn() }));
// The settlement re-reads the SSO policy on the locked row; one test queues a policy change.
const mockSsoAuthority = jest.fn<Promise<unknown>, [string, unknown?]>();
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    resolveSsoAuthorityForDomain: (domain: string, executor?: unknown) =>
      mockSsoAuthority(domain, executor),
  };
});
// The route treats an unevaluable deletion fence as retryable; one test queues that answer.
const mockDeletionFenceVerdict = jest.fn<Promise<unknown>, [unknown]>();
const mockPrecomputeDeletionHmac = jest.fn<Promise<unknown>, [string]>();
jest.mock('@/lib/user/deletion-queue/deletion-identity-fence', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@/lib/user/deletion-queue/deletion-identity-fence'
  );
  return {
    ...actual,
    deletionFenceVerdict: (params: unknown) => mockDeletionFenceVerdict(params),
    precomputeDeletionEmailHmac: (email: string) => mockPrecomputeDeletionHmac(email),
  };
});
// The route reads the copy snapshot through this one call; the outage cases need it to answer
// without a live provider-registration lookup.
const mockMirror = jest.fn<
  Promise<unknown>,
  Parameters<typeof AccountSnapshotModule.loadWebAccountMirror>
>();
jest.mock('@kilocode/web-shared/lib/uts-bff/account-snapshot', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/account-snapshot'),
  loadWebAccountMirror: (...args: Parameters<typeof AccountSnapshotModule.loadWebAccountMirror>) =>
    mockMirror(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-operator', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/account-operator'),
  webMirrorAccountOperator: () => ({
    deliverAccountImport: mockSend,
    emailExists: async () => false,
    emailReserved: mockEmailReserved,
  }),
}));
jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  createStripeCustomer: async () => ({ id: 'cus_resolver_fixture' }),
  deleteStripeCustomer: async () => {},
}));
jest.mock('@kilocode/web-shared/lib/bouncer/client', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/bouncer/client'),
  signupDecide: async () => ({ enforced: false, flags: [] }),
}));

const users: string[] = [];
const organizationIds: string[] = [];
const initialBrowserSessions = process.env.UTS_BROWSER_SESSIONS;
const admission = jest.mocked(verifyInternalServiceCall);
const deployment = {
  environment: 'development',
  issuer: 'http://localhost:3000',
  origin: 'http://localhost:3000',
} as const;
/** What a current Worker sends: the answers it understands and the client it authenticated with. */
const workerHeaders = {
  'x-uts-resolve-capabilities': 'mailbox_unverified',
  'x-uts-provider-client': 'fixture-uts-client',
};
const call = (
  body: object,
  headers: Record<string, string> = {
    ...workerHeaders,
    'x-uts-provider-observed-at': new Date().toISOString(),
  }
) =>
  POST(
    new Request('http://localhost:3000/api/internal/uts/sign-in/resolve', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
  );

beforeEach(() => {
  process.env.UTS_BROWSER_SESSIONS = 'on';
  clearProfileRedirectPathCache();
  admission.mockReset().mockResolvedValue({ ok: true, deployment });
  const actual = jest.requireActual<typeof AccountSnapshotModule>(
    '@kilocode/web-shared/lib/uts-bff/account-snapshot'
  );
  mockMirror.mockReset().mockImplementation((...args) => actual.loadWebAccountMirror(...args));
  const policy = jest.requireActual<{
    resolveSsoAuthorityForDomain: (domain: string, executor?: unknown) => Promise<unknown>;
  }>('@kilocode/web-shared/lib/organizations/organization-sso-policy');
  mockSsoAuthority
    .mockReset()
    .mockImplementation((domain, executor) =>
      policy.resolveSsoAuthorityForDomain(domain, executor)
    );
  const fence = jest.requireActual<{
    deletionFenceVerdict: (params: unknown) => Promise<unknown>;
    precomputeDeletionEmailHmac: (email: string) => Promise<unknown>;
  }>('@/lib/user/deletion-queue/deletion-identity-fence');
  mockDeletionFenceVerdict
    .mockReset()
    .mockImplementation(params => fence.deletionFenceVerdict(params));
  mockPrecomputeDeletionHmac
    .mockReset()
    .mockImplementation(email => fence.precomputeDeletionEmailHmac(email));
  mockEmailReserved.mockReset().mockResolvedValue(false);
  jest.mocked(lookupWorkosConnection).mockReset();
  mockSend.mockReset().mockImplementation(async snapshot => ({
    status: 200,
    retryAfterMs: 0,
    result: { outcome: 'imported', source_version: snapshot.source_version },
  }));
});

afterEach(async () => {
  if (initialBrowserSessions === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = initialBrowserSessions;
  if (organizationIds.length > 0) {
    await db
      .delete(organization_invitations)
      .where(inArray(organization_invitations.organization_id, organizationIds));
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, organizationIds));
    await db
      .delete(organization_membership_removals)
      .where(inArray(organization_membership_removals.organization_id, organizationIds));
    await db.delete(organizations).where(inArray(organizations.id, organizationIds));
    organizationIds.length = 0;
  }
  if (users.length === 0) return;
  await deleteTransactionalEmailLogForUsers(users);
  await db.delete(user_deletion_requests).where(inArray(user_deletion_requests.user_id, users));
  await clearUtsCopyFixtures(users);
  await db.delete(user_auth_provider).where(inArray(user_auth_provider.kilo_user_id, users));
  await db.delete(kilocode_users).where(inArray(kilocode_users.id, users));
  users.length = 0;
});

async function seed(provider: 'google' | 'linkedin' | 'github' | null) {
  const id = randomUUID();
  const email = `${id}@gmail.com`;
  const subject = randomUUID();
  users.push(id);
  await db.insert(kilocode_users).values(defineTestUserInsert({ id, google_user_email: email }));
  if (provider !== null) {
    await db
      .insert(user_auth_provider)
      .values({ provider, provider_account_id: subject, kilo_user_id: id, email, avatar_url: '' });
  }
  return { id, email, subject };
}

const proofOf = async (id: string) =>
  (
    await db.query.user_auth_provider.findFirst({
      where: eq(user_auth_provider.kilo_user_id, id),
      columns: { uts_import_proof: true },
    })
  )?.uts_import_proof ?? null;

it('separates the collision prompt from exact provider ownership, even when email is identical', async () => {
  const fixture = await seed('google');
  expect(
    await (await call({ provider: 'google', subject: 'unlinked', emailHint: fixture.email })).json()
  ).toEqual({ outcome: 'email_in_use' });
  expect(mockSend).not.toHaveBeenCalled();
  expect(await (await call({ provider: 'google', subject: fixture.subject })).json()).toEqual({
    outcome: 'ready',
    accountId: fixture.id,
  });
  expect(mockSend).toHaveBeenCalledWith(
    expect.objectContaining({
      app_user_id: fixture.id,
      verified_identities: [
        expect.objectContaining({ provider: 'google', provider_subject: fixture.subject }),
      ],
    })
  );
});

it('migrates a legacy personal @googlemail.com Google sign-in directly', async () => {
  const id = randomUUID();
  const email = `${id}@googlemail.com`;
  const subject = randomUUID();
  users.push(id);
  await db
    .insert(kilocode_users)
    .values(defineTestUserInsert({ id, google_user_email: email, hosted_domain: '@@personal@@' }));
  await db.insert(user_auth_provider).values({
    provider: 'google',
    provider_account_id: subject,
    kilo_user_id: id,
    email,
    hosted_domain: '@@personal@@',
    avatar_url: '',
  });
  expect(await (await call({ provider: 'google', subject, emailHint: email })).json()).toEqual({
    outcome: 'ready',
    accountId: id,
  });
  expect(mockSend).toHaveBeenCalledWith(
    expect.objectContaining({
      app_user_id: id,
      primary_email: email,
      verified_identities: [
        expect.objectContaining({
          provider: 'google',
          provider_subject: subject,
          verified_email: email,
        }),
      ],
    })
  );
});

it('refuses mailbox enrollment on an account whose only method did not verify its primary address', async () => {
  const fixture = await seed('linkedin');
  // The mirror leaves an unapproved LinkedIn method out, so nothing proves the primary yet.
  expect(
    await (
      await call({ provider: 'linkedin', subject: fixture.subject, emailHint: fixture.email })
    ).json()
  ).toEqual({ outcome: 'mailbox_unverified' });
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
    outcome: 'refused',
  });
  expect(mockSend).not.toHaveBeenCalled();
  const providers = await db
    .select({ provider: user_auth_provider.provider })
    .from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, fixture.id));
  expect(providers).toEqual([{ provider: 'linkedin' }]);
});

function recoveryHeaders(fixture: { id: string; email: string }) {
  return {
    'x-uts-resolve-capabilities': 'mailbox_unverified,bound_mailbox_recovery_v1',
    'x-uts-provider-observed-at': new Date().toISOString(),
    'x-uts-mailbox-recovery': Buffer.from(
      JSON.stringify({ accountId: fixture.id, email: fixture.email })
    ).toString('base64url'),
  };
}

it('reuses an already-enrolled email method without reserving or locking the mailbox again', async () => {
  const fixture = await seed('google');
  await db.insert(user_auth_provider).values({
    provider: 'email',
    provider_account_id: fixture.email,
    kilo_user_id: fixture.id,
    email: fixture.email,
    avatar_url: '',
  });
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
    outcome: 'ready',
    accountId: fixture.id,
  });
  expect(mockEmailReserved).not.toHaveBeenCalled();
  expect(mockSend).toHaveBeenCalledTimes(1);
});

it('enrolls a mailbox only with its original exact OAuth identity and publishes the email method', async () => {
  const fixture = await seed('linkedin');
  const oauth = { provider: 'linkedin', subject: fixture.subject };
  const headers = recoveryHeaders(fixture);
  expect(
    await (
      await call(oauth, {
        'x-uts-resolve-capabilities': headers['x-uts-resolve-capabilities'],
      })
    ).json()
  ).toEqual({ outcome: 'mailbox_unverified', accountId: fixture.id });
  for (const body of [
    { ...oauth, subject: randomUUID() },
    { ...oauth, provider: 'gitlab' },
  ]) {
    expect(await (await call(body, headers)).json()).toEqual({ outcome: 'refused' });
  }
  expect(mockSend).not.toHaveBeenCalled();
  expect(await (await call(oauth, headers)).json()).toEqual({
    outcome: 'ready',
    accountId: fixture.id,
    mailboxRecovery: true,
  });
  expect(mockSend).toHaveBeenCalledWith(
    expect.objectContaining({
      app_user_id: fixture.id,
      verified_identities: [
        expect.objectContaining({ provider: 'email', provider_subject: fixture.email }),
      ],
    })
  );
  expect(
    await db
      .select({ provider: user_auth_provider.provider })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, fixture.id))
      .orderBy(user_auth_provider.provider)
  ).toEqual([{ provider: 'email' }, { provider: 'linkedin' }]);
  await db
    .delete(user_auth_provider)
    .where(eq(user_auth_provider.provider_account_id, fixture.subject));
  expect(await (await call(oauth, headers)).json()).toEqual({ outcome: 'refused' });
});

it('requires the issuer-qualified OpenAI key for recovery ownership', async () => {
  const fixture = await seed(null);
  await db.insert(user_auth_provider).values({
    provider: 'openai',
    provider_account_id: 'bare-openai-subject',
    kilo_user_id: fixture.id,
    email: `${randomUUID()}@example.com`,
    avatar_url: '',
  });
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(
      await (
        await call({ provider: 'openai', subject: 'bare-openai-subject' }, recoveryHeaders(fixture))
      ).json()
    ).toEqual({ outcome: 'refused' });
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)).reason)).toEqual([
      'recovery_mismatch',
    ]);
  } finally {
    warn.mockRestore();
  }
});

it.each([
  ['gitlab', 'gitlab-subject', 'gitlab-subject'],
  ['apple', 'apple-subject', 'apple-subject'],
  ['google', 'google-subject', 'google-subject'],
  ['openai', 'openai-subject', 'https://auth.openai.com#openai-subject'],
  ['anthropic', 'claude-subject', `${CLAUDE_OIDC_ISSUER}#claude-subject`],
] as const)(
  'accepts %s ownership through its exact Web key without an email hint',
  async (provider, subject, stored) => {
    const fixture = await seed(null);
    await db.insert(user_auth_provider).values({
      provider: provider === 'anthropic' ? 'claude' : provider,
      provider_account_id: stored,
      kilo_user_id: fixture.id,
      email: `${randomUUID()}@example.com`,
      avatar_url: '',
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const answer = await (await call({ provider, subject }, recoveryHeaders(fixture))).json();
      const providers = await db
        .select({ provider: user_auth_provider.provider })
        .from(user_auth_provider)
        .where(eq(user_auth_provider.kilo_user_id, fixture.id));
      expect(providers).toContainEqual({ provider: 'email' });
      // Outside production, Web's mirror refuses unapproved continuity providers after ownership.
      if (provider === 'gitlab' || provider === 'google')
        expect(answer).toEqual({ outcome: 'ready', accountId: fixture.id, mailboxRecovery: true });
      else
        expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)).reason)).toEqual([
          'unsupported_provider',
        ]);
    } finally {
      warn.mockRestore();
    }
  }
);

it('refuses recovery against another owner, changed primary, alias, or existing email method', async () => {
  const fixture = await seed('linkedin');
  const other = await seed('linkedin');
  expect(
    await (
      await call({ provider: 'linkedin', subject: other.subject }, recoveryHeaders(fixture))
    ).json()
  ).toEqual({ outcome: 'refused' });
  await db
    .update(user_auth_provider)
    .set({ kilo_user_id: other.id })
    .where(eq(user_auth_provider.provider_account_id, fixture.subject));
  expect(
    await (
      await call({ provider: 'linkedin', subject: fixture.subject }, recoveryHeaders(fixture))
    ).json()
  ).toEqual({ outcome: 'refused' });
  await db
    .update(user_auth_provider)
    .set({ kilo_user_id: fixture.id })
    .where(eq(user_auth_provider.provider_account_id, fixture.subject));
  const alias = fixture.email.replace('@gmail.com', '+alias@gmail.com');
  expect(
    await (
      await call(
        { provider: 'linkedin', subject: fixture.subject },
        recoveryHeaders({ ...fixture, email: alias })
      )
    ).json()
  ).toEqual({ outcome: 'refused' });
  await db.insert(user_auth_provider).values({
    provider: 'email',
    provider_account_id: fixture.email,
    kilo_user_id: other.id,
    email: fixture.email,
    avatar_url: '',
  });
  expect(
    await (
      await call({ provider: 'linkedin', subject: fixture.subject }, recoveryHeaders(fixture))
    ).json()
  ).toEqual({ outcome: 'refused' });
  await db
    .delete(user_auth_provider)
    .where(
      and(
        eq(user_auth_provider.provider, 'email'),
        eq(user_auth_provider.provider_account_id, fixture.email)
      )
    );
  await db
    .update(kilocode_users)
    .set({ google_user_email: `${randomUUID()}@gmail.com` })
    .where(eq(kilocode_users.id, fixture.id));
  expect(
    await (
      await call({ provider: 'linkedin', subject: fixture.subject }, recoveryHeaders(fixture))
    ).json()
  ).toEqual({ outcome: 'refused' });
  expect(mockSend).not.toHaveBeenCalled();
});

it.each(['mailbox_unconfirmed', 'hold_required', 'reserved'] as const)(
  'keeps the %s enrollment fence for valid recovery',
  async fence => {
    const fixture = await seed('linkedin');
    if (fence === 'reserved') mockEmailReserved.mockResolvedValue(true);
    else
      await db
        .insert(uts_web_authority_versions)
        .values({ stream: 'user', subject: fixture.id, source_version: 50, [fence]: true });
    expect(
      await (
        await call({ provider: 'linkedin', subject: fixture.subject }, recoveryHeaders(fixture))
      ).json()
    ).toEqual({ outcome: 'refused' });
    expect(
      await db
        .select({ provider: user_auth_provider.provider })
        .from(user_auth_provider)
        .where(eq(user_auth_provider.kilo_user_id, fixture.id))
    ).toEqual([{ provider: 'linkedin' }]);
    expect(mockSend).not.toHaveBeenCalled();
  }
);

it('refuses invalid recovery headers without using them as ordinary sign-in', async () => {
  const fixture = await seed('linkedin');
  const headers = recoveryHeaders(fixture);
  for (const change of [
    {
      'x-uts-mailbox-recovery': `${headers['x-uts-mailbox-recovery']}, ${headers['x-uts-mailbox-recovery']}`,
    },
    { 'x-uts-mailbox-recovery': '**' },
    { 'x-uts-provider-observed-at': '' },
    { 'x-uts-provider-observed-at': new Date(Date.now() - 601_000).toISOString() },
    { 'x-uts-provider-observed-at': new Date(Date.now() + 5000).toISOString() },
    { 'x-uts-resolve-capabilities': 'mailbox_unverified' },
  ]) {
    expect(
      (await call({ provider: 'linkedin', subject: fixture.subject }, { ...headers, ...change }))
        .status
    ).toBe(400);
  }
  expect(mockSend).not.toHaveBeenCalled();
});

it('retries recovery during an import handoff hold without inserting the email method', async () => {
  const fixture = await seed('linkedin');
  await db.insert(uts_auth_import_handoffs).values({
    id: randomUUID(),
    user_id: fixture.id,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    cancelled: false,
    receipt_provider: 'linkedin',
    receipt_method: fixture.subject,
    receipt_at: new Date().toISOString(),
    hold_until: new Date(Date.now() + 60_000).toISOString(),
  });
  expect(
    await (
      await call({ provider: 'linkedin', subject: fixture.subject }, recoveryHeaders(fixture))
    ).json()
  ).toEqual({ outcome: 'retry' });
  expect(
    await db
      .select({ provider: user_auth_provider.provider })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, fixture.id))
  ).toEqual([{ provider: 'linkedin' }]);
});

it('logs one category without mailbox or identity data when ordinary email enrollment refuses', async () => {
  const fixture = await seed('linkedin');
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
      outcome: 'refused',
    });
    expect(warn.mock.calls).toEqual([
      [
        JSON.stringify({
          event: 'uts.sign_in_resolve.refused',
          provider: 'email',
          reason: 'primary_unverified',
        }),
      ],
    ]);
  } finally {
    warn.mockRestore();
  }
});

const stepUpHeaders = () => ({
  ...workerHeaders,
  'x-uts-resolve-capabilities': 'mailbox_unverified,oauth_step_up_v1',
  'x-uts-provider-observed-at': new Date().toISOString(),
});

const providersOf = async (id: string) =>
  (
    await db
      .select({ provider: user_auth_provider.provider })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, id))
      .orderBy(user_auth_provider.provider)
  ).map(row => row.provider);

it('names the providers that prove an unverified account to a step-up caller, and enrolls nothing', async () => {
  const fixture = await seed('linkedin');
  await db.insert(user_auth_provider).values({
    provider: 'claude',
    provider_account_id: randomUUID(),
    kilo_user_id: fixture.id,
    email: 'other@example.com',
    avatar_url: '',
  });
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(
      await (await call({ provider: 'email', subject: fixture.email }, stepUpHeaders())).json()
    ).toEqual({
      outcome: 'mailbox_step_up',
      accountId: fixture.id,
      providers: ['anthropic', 'linkedin'],
    });
    expect(warn.mock.calls).toEqual([
      [
        JSON.stringify({
          event: 'uts.sign_in_resolve.step_up',
          provider: 'email',
          reason: 'primary_unverified',
          providers: ['anthropic', 'linkedin'],
        }),
      ],
    ]);
  } finally {
    warn.mockRestore();
  }
  expect(mockSend).not.toHaveBeenCalled();
  expect(await providersOf(fixture.id)).toEqual(['claude', 'linkedin']);
});

it('refuses a step-up caller when the unverified account holds no OAuth provider', async () => {
  const fixture = await seed(null);
  await db.insert(user_auth_provider).values({
    provider: 'email',
    provider_account_id: `${fixture.id}@example.com`,
    kilo_user_id: fixture.id,
    email: `${fixture.id}@example.com`,
    avatar_url: '',
  });
  expect(
    await (await call({ provider: 'email', subject: fixture.email }, stepUpHeaders())).json()
  ).toEqual({ outcome: 'refused' });
  expect(await providersOf(fixture.id)).toEqual(['email']);
});

it('names the colliding account providers only to a step-up caller', async () => {
  const fixture = await seed('linkedin');
  const collision = { provider: 'google', subject: randomUUID(), emailHint: fixture.email };
  expect(await (await call(collision)).json()).toEqual({ outcome: 'email_in_use' });
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await (await call(collision, stepUpHeaders())).json()).toEqual({
      outcome: 'email_in_use',
      providers: ['linkedin'],
    });
    expect(warn.mock.calls).toEqual([
      [
        JSON.stringify({
          event: 'uts.sign_in_resolve.step_up',
          provider: 'google',
          reason: 'collision_primary_unverified',
          providers: ['linkedin'],
        }),
      ],
    ]);
  } finally {
    warn.mockRestore();
  }
  expect(mockSend).not.toHaveBeenCalled();
  expect(await providersOf(fixture.id)).toEqual(['linkedin']);
});

it('keeps the plain collision answer when the colliding account can enroll its mailbox', async () => {
  const fixture = await seed('google');
  expect(
    await (
      await call(
        { provider: 'github', subject: randomUUID(), emailHint: fixture.email },
        stepUpHeaders()
      )
    ).json()
  ).toEqual({ outcome: 'email_in_use' });
  expect(mockSsoAuthority).toHaveBeenCalledTimes(1);

  const misconfigured = await seed('google');
  mockSsoAuthority.mockClear();
  mockSsoAuthority.mockResolvedValueOnce({
    status: 'misconfigured',
    domain: 'gmail.com',
    reason: 'ambiguous_domain',
  });
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(
      await (
        await call(
          { provider: 'github', subject: randomUUID(), emailHint: misconfigured.email },
          stepUpHeaders()
        )
      ).json()
    ).toEqual({ outcome: 'refused' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('collision_sso_required'));
    expect(mockSsoAuthority).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});

it('refuses a non-step-up collision on a quarantined account or a proof that fails closed', async () => {
  const quarantineCases = [
    async (fixture: { id: string; subject: string }) => {
      await db.insert(uts_web_authority_versions).values({
        stream: 'user',
        subject: fixture.id,
        source_version: 51,
        mailbox_unconfirmed: true,
      });
    },
    async (fixture: { id: string; subject: string }) => {
      await db
        .update(user_auth_provider)
        .set({ uts_import_proof: 'not-json' as never })
        .where(eq(user_auth_provider.kilo_user_id, fixture.id));
    },
    async (fixture: { id: string; subject: string }) => {
      await db
        .update(user_auth_provider)
        .set({
          uts_import_proof: {
            provider: 'google',
            providerAccountId: 'other-subject',
            subject: fixture.subject,
            issuer: 'https://accounts.google.com',
            clientId: 'fixture-google-client',
            googleHostedDomain: null,
            verifiedEmail: 'person@gmail.com',
            observedAt: new Date(Date.now() - 60_000).toISOString(),
            sourceEnvironment: 'production',
          },
        })
        .where(eq(user_auth_provider.kilo_user_id, fixture.id));
    },
  ];
  for (const prepare of quarantineCases) {
    const fixture = await seed('google');
    await prepare(fixture);
    expect(
      await (
        await call({ provider: 'github', subject: randomUUID(), emailHint: fixture.email })
      ).json()
    ).toEqual({ outcome: 'refused' });
    expect(await providersOf(fixture.id)).toEqual(['google']);
  }
  const staging = await seed('google');
  await db
    .update(user_auth_provider)
    .set({
      uts_import_proof: {
        provider: 'google',
        providerAccountId: staging.subject,
        subject: staging.subject,
        issuer: 'https://accounts.google.com',
        clientId: 'fixture-google-client',
        googleHostedDomain: null,
        verifiedEmail: staging.email,
        observedAt: new Date(Date.now() - 60_000).toISOString(),
        sourceEnvironment: 'staging',
      },
    })
    .where(eq(user_auth_provider.kilo_user_id, staging.id));
  admission.mockResolvedValueOnce({
    ok: true,
    deployment: { ...deployment, environment: 'production' },
  });
  expect(
    await (
      await call({ provider: 'github', subject: randomUUID(), emailHint: staging.email })
    ).json()
  ).toEqual({ outcome: 'refused' });
  expect(await providersOf(staging.id)).toEqual(['google']);
});

it('withdraws proof for a step-up collision through a handoff receipt or invalid observation', async () => {
  const withdrawn = await seed('google');
  await db.insert(uts_auth_import_handoffs).values({
    id: randomUUID(),
    user_id: withdrawn.id,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    cancelled: false,
    receipt_provider: 'google',
    receipt_method: withdrawn.subject,
    receipt_at: new Date(Date.now() - 3_600_000).toISOString(),
    hold_until: new Date(Date.now() - 3_600_000).toISOString(),
  });
  expect(
    await (
      await call(
        { provider: 'github', subject: randomUUID(), emailHint: withdrawn.email },
        stepUpHeaders()
      )
    ).json()
  ).toEqual({ outcome: 'email_in_use', providers: ['google'] });

  const malformed = await seed('google');
  await db
    .update(user_auth_provider)
    .set({ uts_import_proof: 'not-json' as never })
    .where(eq(user_auth_provider.kilo_user_id, malformed.id));
  expect(
    await (
      await call(
        { provider: 'github', subject: randomUUID(), emailHint: malformed.email },
        stepUpHeaders()
      )
    ).json()
  ).toEqual({ outcome: 'email_in_use', providers: ['google'] });
  expect(await providersOf(withdrawn.id)).toEqual(['google']);
  expect(await providersOf(malformed.id)).toEqual(['google']);
});

it('refuses a step-up collision the mailbox fences would refuse', async () => {
  const quarantined = await seed('linkedin');
  await db.insert(uts_web_authority_versions).values({
    stream: 'user',
    subject: quarantined.id,
    source_version: 42,
    mailbox_unconfirmed: true,
  });
  const noOAuth = await seed(null);
  await db.insert(user_auth_provider).values({
    provider: 'email',
    provider_account_id: `${noOAuth.id}@example.com`,
    kilo_user_id: noOAuth.id,
    email: `${noOAuth.id}@example.com`,
    avatar_url: '',
  });
  const conflicting = await seed('linkedin');
  const other = await seed('github');
  await db.insert(user_auth_provider).values({
    provider: 'email',
    provider_account_id: conflicting.email,
    kilo_user_id: other.id,
    email: conflicting.email,
    avatar_url: '',
  });
  for (const fixture of [quarantined, noOAuth, conflicting])
    expect(
      await (
        await call(
          { provider: 'google', subject: randomUUID(), emailHint: fixture.email },
          stepUpHeaders()
        )
      ).json()
    ).toEqual({ outcome: 'refused' });

  const reserved = await seed('linkedin');
  mockEmailReserved.mockResolvedValueOnce(true);
  expect(
    await (
      await call(
        { provider: 'google', subject: randomUUID(), emailHint: reserved.email },
        stepUpHeaders()
      )
    ).json()
  ).toEqual({ outcome: 'refused' });
  expect(mockEmailReserved).toHaveBeenCalledWith(reserved.id, reserved.email);
  mockEmailReserved.mockResolvedValueOnce(null);
  expect(
    await (
      await call(
        { provider: 'google', subject: randomUUID(), emailHint: reserved.email },
        stepUpHeaders()
      )
    ).json()
  ).toEqual({ outcome: 'retry' });

  const held = await seed('linkedin');
  await db.insert(uts_auth_import_handoffs).values({
    id: randomUUID(),
    user_id: held.id,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    cancelled: false,
    receipt_provider: 'linkedin',
    receipt_method: held.subject,
    receipt_at: new Date().toISOString(),
    hold_until: new Date(Date.now() + 60_000).toISOString(),
  });
  expect(
    await (
      await call(
        { provider: 'google', subject: randomUUID(), emailHint: held.email },
        stepUpHeaders()
      )
    ).json()
  ).toEqual({ outcome: 'retry' });
});

it('refuses an email sign-in for an account with an active deletion request', async () => {
  const fixture = await seed('google');
  await db.insert(user_deletion_requests).values({
    id: randomUUID(),
    user_id: fixture.id,
    status: UserDeletionRequestStatus.Pending,
    target_email: fixture.email,
    target_email_hmac: await hmacDeletionEmail(normalizeDeletionEmail(fixture.email)),
    cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
  });
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
    outcome: 'refused',
  });
  expect(mockSend).not.toHaveBeenCalled();
  const providers = await db
    .select({ provider: user_auth_provider.provider })
    .from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, fixture.id));
  expect(providers).toEqual([{ provider: 'google' }]);
});

it.each([
  [
    'blocked',
    { blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: 'abuse' },
    { outcome: 'refused', reason: 'account_blocked' },
  ],
  ['deleted', { blocked_reason: createSoftDeletedBlockedReason() }, { outcome: 'refused' }],
] satisfies [string, Partial<typeof kilocode_users.$inferInsert>, object][])(
  'answers an email sign-in for a %s owner without enrolling the mailbox',
  async (_label, status, answer) => {
    const fixture = await seed('google');
    await db.update(kilocode_users).set(status).where(eq(kilocode_users.id, fixture.id));
    expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual(
      answer
    );
    expect(mockSend).not.toHaveBeenCalled();
    expect(await providersOf(fixture.id)).toEqual(['google']);
  }
);

it('keeps a provider collision with a blocked owner a plain refusal', async () => {
  const fixture = await seed('google');
  await db
    .update(kilocode_users)
    .set({ blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: 'abuse' })
    .where(eq(kilocode_users.id, fixture.id));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    // The collision proves another credential, so it gets no account reason.
    expect(
      await (
        await call(
          { provider: 'github', subject: randomUUID(), emailHint: fixture.email },
          stepUpHeaders()
        )
      ).json()
    ).toEqual({ outcome: 'refused' });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('"reason":"collision_account_blocked"')
    );
  } finally {
    warn.mockRestore();
  }
  expect(mockSend).not.toHaveBeenCalled();
});

it('refuses an exact provider sign-in for an account with an active deletion request', async () => {
  const fixture = await seed('google');
  await db.insert(user_deletion_requests).values({
    id: randomUUID(),
    user_id: fixture.id,
    status: UserDeletionRequestStatus.Pending,
    target_email: fixture.email,
    target_email_hmac: await hmacDeletionEmail(normalizeDeletionEmail(fixture.email)),
    cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
  });
  expect(await (await call({ provider: 'google', subject: fixture.subject })).json()).toEqual({
    outcome: 'refused',
  });
  expect(mockSend).not.toHaveBeenCalled();
});

it('does not enroll an unconfirmed primary, even when the proof address matches it exactly', async () => {
  const fixture = await seed('linkedin');
  await db
    .insert(uts_web_authority_versions)
    .values({ stream: 'user', subject: fixture.id, source_version: 40, mailbox_unconfirmed: true });
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
    outcome: 'refused',
  });
  expect(mockSend).not.toHaveBeenCalled();
  const methods = await db
    .select({ provider: user_auth_provider.provider })
    .from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, fixture.id));
  expect(methods).toEqual([{ provider: 'linkedin' }]);
});

it('refuses a new email method for a hold-enrolled account instead of answering retry', async () => {
  const fixture = await seed('linkedin');
  await db
    .insert(uts_web_authority_versions)
    .values({ stream: 'user', subject: fixture.id, source_version: 41, hold_required: true });
  const response = await call({ provider: 'email', subject: fixture.email });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ outcome: 'refused' });
  expect(mockSend).not.toHaveBeenCalled();
  const methods = await db
    .select({ provider: user_auth_provider.provider })
    .from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, fixture.id));
  expect(methods).toEqual([{ provider: 'linkedin' }]);
});

it('refuses email enrollment while a mailbox proof correction is pending', async () => {
  const fixture = await seed('linkedin');
  const correctionId = randomUUID();
  await db.insert(uts_mailbox_proof_corrections).values({
    id: correctionId,
    user_id: fixture.id,
    provider: 'linkedin',
    provider_account_id: fixture.subject,
    expected_verified_email: fixture.email,
    observed_at: new Date().toISOString(),
  });
  const quarantine = await readMailboxProofQuarantineState(db, fixture.id);
  expect(quarantine.correctionPending).toBe(true);
  expect(quarantine.handoffHold).toBe(false);
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
    outcome: 'refused',
  });
  expect(mockSend).not.toHaveBeenCalled();
  expect(
    await db
      .select({ provider: user_auth_provider.provider })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, fixture.id))
  ).toEqual([{ provider: 'linkedin' }]);
  expect(
    await db.query.uts_mailbox_proof_corrections.findFirst({
      where: eq(uts_mailbox_proof_corrections.id, correctionId),
      columns: { id: true },
    })
  ).toEqual({ id: correctionId });
});

it('retries mailbox enrollment during an active import handoff hold and keeps refusing after the receipt withdraws proof', async () => {
  const fixture = await seed('google');
  const handoffId = randomUUID();
  await db.insert(uts_auth_import_handoffs).values({
    id: handoffId,
    user_id: fixture.id,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    cancelled: false,
    receipt_provider: 'google',
    receipt_method: fixture.subject,
    receipt_at: new Date().toISOString(),
    hold_until: new Date(Date.now() + 60_000).toISOString(),
  });

  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
    outcome: 'retry',
  });
  expect(mockSend).not.toHaveBeenCalled();
  const duringHold = await db
    .select({ provider: user_auth_provider.provider })
    .from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, fixture.id));
  expect(duringHold).toEqual([{ provider: 'google' }]);

  await db
    .update(uts_auth_import_handoffs)
    .set({
      hold_until: new Date(Date.now() - 3_600_000).toISOString(),
      receipt_at: new Date(Date.now() - 3_600_000).toISOString(),
    })
    .where(eq(uts_auth_import_handoffs.id, handoffId));
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
    outcome: 'refused',
  });
  const afterHold = await db
    .select({ provider: user_auth_provider.provider })
    .from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, fixture.id));
  expect(afterHold).toEqual([{ provider: 'google' }]);
});

it('enrolls the mailbox after a fresh proof supersedes the withdrawn handoff receipt', async () => {
  const fixture = await seed('google');
  const receiptAt = new Date(Date.now() - 3_600_000).toISOString();
  await db.insert(uts_auth_import_handoffs).values({
    id: randomUUID(),
    user_id: fixture.id,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    cancelled: false,
    receipt_provider: 'google',
    receipt_method: fixture.subject,
    receipt_at: receiptAt,
    hold_until: new Date(Date.now() - 3_600_000).toISOString(),
  });
  await db
    .update(user_auth_provider)
    .set({
      uts_import_proof: {
        provider: 'google',
        providerAccountId: fixture.subject,
        subject: fixture.subject,
        issuer: 'https://accounts.google.com',
        clientId: 'fixture-google-client',
        googleHostedDomain: null,
        verifiedEmail: fixture.email,
        observedAt: new Date(Date.now() - 3_000_000).toISOString(),
        sourceEnvironment: 'production',
      },
    })
    .where(eq(user_auth_provider.kilo_user_id, fixture.id));
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
    outcome: 'ready',
    accountId: fixture.id,
  });
});

it('does not enroll through a non-production proof while serving production', async () => {
  const seedWithStagingProof = async () => {
    const fixture = await seed('google');
    const proof = {
      provider: 'google',
      providerAccountId: fixture.subject,
      subject: fixture.subject,
      issuer: 'https://accounts.google.com',
      clientId: 'fixture-google-client',
      googleHostedDomain: null,
      verifiedEmail: fixture.email,
      observedAt: new Date(Date.now() - 60_000).toISOString(),
      sourceEnvironment: 'staging',
    };
    await db
      .update(user_auth_provider)
      .set({ uts_import_proof: proof })
      .where(eq(user_auth_provider.kilo_user_id, fixture.id));
    return fixture;
  };
  const development = await seedWithStagingProof();
  expect(await (await call({ provider: 'email', subject: development.email })).json()).toEqual({
    outcome: 'ready',
    accountId: development.id,
  });
  const fixture = await seedWithStagingProof();
  admission.mockResolvedValueOnce({
    ok: true,
    deployment: { ...deployment, environment: 'production' },
  });
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
    outcome: 'refused',
  });
  expect(
    await db
      .select({ provider: user_auth_provider.provider })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, fixture.id))
  ).toEqual([{ provider: 'google' }]);
});

it('does not enroll through a malformed stored proof observation', async () => {
  const fixture = await seed('google');
  await db
    .update(user_auth_provider)
    .set({ uts_import_proof: 'not-json' as never })
    .where(eq(user_auth_provider.kilo_user_id, fixture.id));
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
    outcome: 'refused',
  });
  expect(
    await db
      .select({ provider: user_auth_provider.provider })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, fixture.id))
  ).toEqual([{ provider: 'google' }]);
});

it('does not commit a mailbox method when UTS already reserves the address', async () => {
  const fixture = await seed('linkedin');
  mockEmailReserved.mockResolvedValue(true);
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
    outcome: 'refused',
  });
  expect(mockEmailReserved).toHaveBeenCalledTimes(1);
  expect(mockEmailReserved).toHaveBeenCalledWith(fixture.id, fixture.email);
  expect(mockSend).not.toHaveBeenCalled();
  expect(
    await db.query.uts_account_import_outbox.findFirst({
      where: eq(uts_account_import_outbox.user_id, fixture.id),
    })
  ).toBeUndefined();
  const linked = await db
    .select({ provider: user_auth_provider.provider })
    .from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, fixture.id));
  expect(linked).toEqual([{ provider: 'linkedin' }]);
});

it('commits Web proof and a pending copy before calling UTS, and leaves them on transport failure', async () => {
  const fixture = await seed(null);
  let observed:
    | {
        id: string | undefined;
        markerVersion: number | null | undefined;
        state: string | undefined;
      }
    | undefined;
  mockSend.mockImplementationOnce(async () => {
    const [existing] = await db
      .select({ id: user_auth_provider.kilo_user_id })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.provider_account_id, fixture.email));
    const marker = await db.query.uts_account_import_outbox.findFirst({
      where: eq(uts_account_import_outbox.user_id, fixture.id),
    });
    observed = { id: existing?.id, markerVersion: marker?.source_version, state: marker?.status };
    return { status: 503, retryAfterMs: 2000, result: { outcome: 'unavailable' } };
  });
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
    outcome: 'retry',
  });
  expect(observed).toEqual({
    id: fixture.id,
    markerVersion: mockSend.mock.calls[0][0].source_version,
    state: 'pending',
  });
  expect(
    await db.query.uts_web_authority_outbox.findFirst({
      where: eq(uts_web_authority_outbox.subject, fixture.id),
    })
  ).toBeUndefined();
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
    outcome: 'ready',
    accountId: fixture.id,
  });
});

it.each([
  ['credential_recovery_required', { outcome: 'refused', reason: 'recovery_required' }],
  ['deleted', { outcome: 'refused' }],
] as const)(
  'answers a copy UTS refuses with %s so the sign-in page can explain it',
  async (error, answer) => {
    const fixture = await seed('google');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const input of [
        { provider: 'google', subject: fixture.subject },
        { provider: 'email', subject: fixture.email },
      ]) {
        mockSend.mockImplementationOnce(async () => ({
          status: 409,
          retryAfterMs: 0,
          result: { outcome: 'refused', error },
        }));
        expect(await (await call(input)).json()).toEqual(answer);
      }
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`"reason":"${error}"`));
    } finally {
      warn.mockRestore();
    }
  }
);

it('refuses a sign-in whose deletion request lands while UTS imports the copy', async () => {
  const fixture = await seed('google');
  mockSend.mockImplementationOnce(async snapshot => {
    // The request sets no column on the user row: only the post-delivery fence can see it.
    await db.insert(user_deletion_requests).values({
      id: randomUUID(),
      user_id: fixture.id,
      status: UserDeletionRequestStatus.Pending,
      target_email: fixture.email,
      target_email_hmac: await hmacDeletionEmail(normalizeDeletionEmail(fixture.email)),
      cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
    });
    return {
      status: 200,
      retryAfterMs: 0,
      result: { outcome: 'imported', source_version: snapshot.source_version },
    };
  });
  expect(await (await call({ provider: 'google', subject: fixture.subject })).json()).toEqual({
    outcome: 'refused',
  });
  expect(mockSend).toHaveBeenCalledTimes(1);
  // The copy already landed active in UTS, so Web blocks it there before refusing.
  expect(
    await db
      .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, fixture.id))
  ).toContainEqual({
    kind: 'revoke',
    body: expect.objectContaining({ actor: 'system:account-deletion', reason: 'access_block' }),
  });
});

async function seedWorkosSignup(domainSuffix = 'example.test') {
  const id = randomUUID();
  const domain = `${id}.${domainSuffix}`;
  organizationIds.push(id);
  const organization = `org_${id}`;
  await db.insert(organizations).values({
    id,
    name: 'SSO Fixture',
    require_seats: false,
    external_org_id: organization,
  });
  await db.insert(organization_sso_domains).values({ organization_id: id, domain });
  const input = {
    provider: 'workos' as const,
    subject: randomUUID(),
    connection: 'conn_test',
    organization,
    clientIp: '203.0.113.91',
    domain,
    email: `member@${domain}`,
    appOrganizationId: id,
    clientId: 'client_test',
  };
  jest.mocked(lookupWorkosConnection).mockResolvedValue({
    id: input.organization,
    connectionIds: [input.connection],
    verifiedDomains: [input.domain],
  });
  return input;
}

/** An existing Web account on the fixture's domain, with exactly the given sign-in methods. */
async function seedDomainAccount(
  input: { email: string },
  signInMethods: { provider: 'google' | 'email' | 'workos' | 'linkedin'; subject: string }[],
  user: Partial<User> = {}
) {
  const id = randomUUID();
  users.push(id);
  await db.insert(kilocode_users).values(
    defineTestUserInsert({
      id,
      google_user_email: input.email,
      hosted_domain: null,
      ...user,
    })
  );
  for (const method of signInMethods)
    await db.insert(user_auth_provider).values({
      provider: method.provider,
      provider_account_id: method.subject,
      kilo_user_id: id,
      email: input.email,
      avatar_url: '',
    });
  return id;
}

it('provisions an exact first-time WorkOS user and membership before importing, without creating another user on retry', async () => {
  const input = await seedWorkosSignup();
  const id = input.appOrganizationId;
  const response = await (await call(input)).json();
  expect(response).toEqual({ outcome: 'ready', accountId: expect.any(String) });
  users.push(response.accountId);
  expect(mockSend).toHaveBeenCalledWith(
    expect.objectContaining({
      app_user_id: response.accountId,
      primary_email: input.email,
      sso_authority: {
        app_organization_id: id,
        workos_connection_id: input.connection,
        workos_organization_id: input.organization,
      },
    })
  );
  expect(
    await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, response.accountId),
      columns: { personal_account_disabled: true },
    })
  ).toEqual({ personal_account_disabled: true });
  expect(await (await call(input)).json()).toEqual(response);
});

it('waits for the existing WorkOS method lookup before observing the live WorkOS connection', async () => {
  const { id, input } = await seedWorkosMember();
  let entered!: () => void;
  let release!: () => void;
  const methodLookupStarted = new Promise<void>(resolve => {
    entered = resolve;
  });
  const releaseMethodLookup = new Promise<void>(resolve => {
    release = resolve;
  });
  const originalFindFirst = db.query.user_auth_provider.findFirst.bind(db.query.user_auth_provider);
  const findFirst = originalFindFirst as (
    ...args: unknown[]
  ) => ReturnType<typeof originalFindFirst>;
  const lookup = jest
    .spyOn(db.query.user_auth_provider, 'findFirst')
    .mockImplementationOnce((async (...args: unknown[]) => {
      entered();
      await releaseMethodLookup;
      return findFirst(...args);
    }) as never);
  try {
    const responsePromise = call(input);
    await methodLookupStarted;
    // Flush pending microtasks and timers so a concurrent workosProof would reach its first
    // lookup before we assert it has not started.
    await new Promise(resolve => setImmediate(resolve));
    expect(mockSsoAuthority).not.toHaveBeenCalled();
    expect(lookupWorkosConnection).not.toHaveBeenCalled();
    release();
    expect(await (await responsePromise).json()).toEqual({ outcome: 'ready', accountId: id });
    expect(mockSsoAuthority).toHaveBeenCalled();
    expect(lookupWorkosConnection).toHaveBeenCalledTimes(1);
  } finally {
    release();
    lookup.mockRestore();
  }
});

it('refuses first-time WorkOS signup when the connection is no longer active for its Web organization', async () => {
  const input = await seedWorkosSignup();
  jest.mocked(lookupWorkosConnection).mockResolvedValue({
    id: input.organization,
    connectionIds: ['conn_replacement'],
    verifiedDomains: [input.domain],
  });
  expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
  expect(
    await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.google_user_email, input.email),
    })
  ).toBeUndefined();
  expect(mockSend).not.toHaveBeenCalled();
});

async function seedWorkosMember(requestedDeletionAt: string | null = null) {
  const input = await seedWorkosSignup();
  const id = randomUUID();
  users.push(id);
  await db.insert(kilocode_users).values(
    defineTestUserInsert({
      id,
      google_user_email: input.email,
      account_deletion_requested_at: requestedDeletionAt,
    })
  );
  await db.insert(organization_memberships).values({
    organization_id: input.appOrganizationId,
    kilo_user_id: id,
    role: 'member',
  });
  // Linked by Web before proof recording existed: the row carries no proof.
  await db.insert(user_auth_provider).values({
    provider: 'workos',
    provider_account_id: input.subject,
    kilo_user_id: id,
    email: input.email,
    avatar_url: '',
  });
  return { id, input };
}

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

const workosProofOf = async (id: string) =>
  (
    await db.query.user_auth_provider.findFirst({
      where: and(
        eq(user_auth_provider.kilo_user_id, id),
        eq(user_auth_provider.provider, 'workos')
      ),
      columns: { uts_import_proof: true },
    })
  )?.uts_import_proof ?? null;

const membershipOf = async (organizationId: string, id: string) =>
  db.query.organization_memberships.findFirst({
    where: and(
      eq(organization_memberships.organization_id, organizationId),
      eq(organization_memberships.kilo_user_id, id)
    ),
    columns: { role: true },
  });

const methodsOf = (id: string) =>
  db
    .select({
      provider: user_auth_provider.provider,
      subject: user_auth_provider.provider_account_id,
    })
    .from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, id))
    .orderBy(user_auth_provider.provider);

/** Asserts a refused attempt left the account, its methods, its proof and its membership alone. */
async function expectUntouched(input: { appOrganizationId: string; subject: string }, id: string) {
  expect(await methodsOf(id)).toEqual([{ provider: 'workos', subject: input.subject }]);
  expect(await workosProofOf(id)).toBeNull();
  expect(await membershipOf(input.appOrganizationId, id)).toBeUndefined();
  expect(mockSend).not.toHaveBeenCalled();
}

/** Publishes exactly the committed authority effects this fixture queued, as the cron would. */
async function publishCommittedEffects(subject: string) {
  const effects = await db
    .select({ operation_id: uts_web_authority_outbox.operation_id })
    .from(uts_web_authority_outbox)
    .where(
      and(
        eq(uts_web_authority_outbox.stream, 'user'),
        eq(uts_web_authority_outbox.subject, subject),
        // A membership effect waits for the import it describes; the copy ignores it the same way.
        ne(uts_web_authority_outbox.kind, 'membership')
      )
    );
  await pushCommittedWebAuthority(
    effects.map(effect => effect.operation_id),
    { sender: async () => ({ state: 'done' }) }
  );
}

it('copies an SSO member with no recorded WorkOS proof from the identity UTS authenticated', async () => {
  // A deletion request support no longer acts on does not hold the account.
  const { id, input } = await seedWorkosMember(daysAgo(15));
  expect(await (await call(input)).json()).toEqual({ outcome: 'ready', accountId: id });
  expect(mockSend).toHaveBeenCalledWith(
    expect.objectContaining({
      app_user_id: id,
      sso_authority: {
        app_organization_id: input.appOrganizationId,
        workos_connection_id: input.connection,
        workos_organization_id: input.organization,
      },
      verified_identities: [
        expect.objectContaining({
          provider: 'workos',
          provider_subject: input.subject,
          workos_connection_id: input.connection,
        }),
      ],
    })
  );
  expect(await workosProofOf(id)).toMatchObject({
    provider: 'workos',
    subject: input.subject,
    // The proof records the one issuer constant every WorkOS writer shares.
    issuer: WORKOS_PROOF_ISSUER,
    clientId: input.clientId,
    workosConnectionId: input.connection,
    workosOrganizationId: input.organization,
  });
});

it('records no WorkOS proof and copies nothing when WorkOS no longer ties the connection to the org', async () => {
  const { id, input } = await seedWorkosMember();
  jest.mocked(lookupWorkosConnection).mockResolvedValue({
    id: input.organization,
    connectionIds: ['conn_replacement'],
    verifiedDomains: [input.domain],
  });
  expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
  expect(await workosProofOf(id)).toBeNull();
  expect(mockSend).not.toHaveBeenCalled();
});

it('holds an account while support can still carry out its deletion request', async () => {
  const { id, input } = await seedWorkosMember(daysAgo(13));
  expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
  expect(await workosProofOf(id)).toBeNull();
  expect(mockSend).not.toHaveBeenCalled();
});

function landingPathLoader() {
  let loads = 0;
  return {
    load: async () => {
      loads += 1;
      return { path: `/profile?load=${loads}`, relatedOrganizationIds: [] };
    },
    get loads() {
      return loads;
    },
  };
}

it('joins an existing WorkOS member the organization has no membership for', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
  const loader = landingPathLoader();
  await readCachedProfileRedirectPath(id, false, loader.load);
  await readCachedProfileRedirectPath(id, false, loader.load);
  expect(loader.loads).toBe(1);

  expect(await (await call(input)).json()).toEqual({ outcome: 'ready', accountId: id });
  await readCachedProfileRedirectPath(id, false, loader.load);
  expect(loader.loads).toBe(2);
  expect(await membershipOf(input.appOrganizationId, id)).toEqual({ role: 'member' });
  expect(await workosProofOf(id)).toMatchObject({
    provider: 'workos',
    subject: input.subject,
    workosConnectionId: input.connection,
    workosOrganizationId: input.organization,
  });
  expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ app_user_id: id }));

  // A second settlement that finds the membership already present does not invalidate the cache.
  expect(await (await call(input)).json()).toEqual({ outcome: 'ready', accountId: id });
  await readCachedProfileRedirectPath(id, false, loader.load);
  expect(loader.loads).toBe(2);
});

it('keeps the cached landing path when WorkOS reconciliation refuses or retries before joining', async () => {
  const refusedInput = await seedWorkosSignup();
  const refusedId = await seedDomainAccount(refusedInput, [
    { provider: 'workos', subject: refusedInput.subject },
  ]);
  await db.insert(organization_membership_removals).values({
    organization_id: refusedInput.appOrganizationId,
    kilo_user_id: refusedId,
    previous_role: 'member',
  });
  const refusedLoader = landingPathLoader();
  await readCachedProfileRedirectPath(refusedId, false, refusedLoader.load);
  await readCachedProfileRedirectPath(refusedId, false, refusedLoader.load);
  expect(refusedLoader.loads).toBe(1);

  expect(await (await call(refusedInput)).json()).toEqual({ outcome: 'refused' });
  await readCachedProfileRedirectPath(refusedId, false, refusedLoader.load);
  expect(refusedLoader.loads).toBe(1);

  const retryInput = await seedWorkosSignup();
  const retryId = await seedDomainAccount(retryInput, [
    { provider: 'workos', subject: retryInput.subject },
  ]);
  await db.insert(uts_auth_import_handoffs).values({
    id: randomUUID(),
    user_id: retryId,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    cancelled: false,
    receipt_provider: 'workos',
    receipt_method: retryInput.subject,
    receipt_at: new Date().toISOString(),
    hold_until: new Date(Date.now() + 60_000).toISOString(),
  });
  const retryLoader = landingPathLoader();
  await readCachedProfileRedirectPath(retryId, false, retryLoader.load);
  await readCachedProfileRedirectPath(retryId, false, retryLoader.load);
  expect(retryLoader.loads).toBe(1);

  expect(await (await call(retryInput)).json()).toEqual({ outcome: 'retry' });
  await readCachedProfileRedirectPath(retryId, false, retryLoader.load);
  expect(retryLoader.loads).toBe(1);
});

it('refuses to rejoin a WorkOS member its organization removed', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
  await db.insert(organization_membership_removals).values({
    organization_id: input.appOrganizationId,
    kilo_user_id: id,
    previous_role: 'member',
  });
  expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
  expect(await membershipOf(input.appOrganizationId, id)).toBeUndefined();
  expect(await workosProofOf(id)).toBeNull();
  expect(mockSend).not.toHaveBeenCalled();
});

it('admits an active WorkOS member even when a stale removal tombstone remains', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
  await db.insert(organization_membership_removals).values({
    organization_id: input.appOrganizationId,
    kilo_user_id: id,
    previous_role: 'member',
    removed_at: daysAgo(10),
  });
  await db.insert(organization_memberships).values({
    organization_id: input.appOrganizationId,
    kilo_user_id: id,
    role: 'owner',
  });
  expect(await (await call(input)).json()).toEqual({ outcome: 'ready', accountId: id });
  expect(await membershipOf(input.appOrganizationId, id)).toEqual({ role: 'owner' });
  expect(await workosProofOf(id)).toMatchObject({
    provider: 'workos',
    subject: input.subject,
    workosConnectionId: input.connection,
    workosOrganizationId: input.organization,
  });
  expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ app_user_id: id }));
});

it.each([
  ['unbound', null],
  ['mismatched', 'superseded'],
] as const)(
  'retries a WorkOS mirror settlement when the live WorkOS organization binding is %s',
  async (_label, binding) => {
    const { input } = await seedWorkosMember();
    await db
      .update(organizations)
      .set({
        external_org_id: binding === null ? null : `org_${binding}_${input.appOrganizationId}`,
      })
      .where(eq(organizations.id, input.appOrganizationId));
    expect(await (await call(input)).json()).toEqual({ outcome: 'retry' });
    expect(mockSend).not.toHaveBeenCalled();
  }
);

it('retries a WorkOS mirror settlement when the organization binding rotates during delivery', async () => {
  const { input } = await seedWorkosMember();
  mockSend.mockImplementationOnce(async snapshot => {
    await db
      .update(organizations)
      .set({ external_org_id: `org_rotated_${input.appOrganizationId}` })
      .where(eq(organizations.id, input.appOrganizationId));
    return {
      status: 200,
      retryAfterMs: 0,
      result: { outcome: 'imported', source_version: snapshot.source_version },
    };
  });
  expect(await (await call(input)).json()).toEqual({ outcome: 'retry' });
  expect(mockSend).toHaveBeenCalledTimes(1);
});

async function seedPendingWorkosRestoration() {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
  await db.insert(organization_membership_removals).values({
    organization_id: input.appOrganizationId,
    kilo_user_id: id,
    previous_role: 'member',
    removed_at: daysAgo(2),
  });
  // Acceptance needs an inviter who may still invite an admin.
  const inviterId = randomUUID();
  users.push(inviterId);
  await db.insert(kilocode_users).values(defineTestUserInsert({ id: inviterId, is_admin: true }));
  const token = `tok-${randomUUID()}`;
  await db.insert(organization_invitations).values({
    organization_id: input.appOrganizationId,
    email: input.email,
    role: 'admin',
    invited_by: inviterId,
    token,
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    created_at: daysAgo(1),
    authentication_requirement: 'workos',
    sso_source_organization_id: input.appOrganizationId,
  });
  return { id, input, token };
}

it('copies a newer WorkOS restoration invite without granting membership early or mirroring roles', async () => {
  const { id, input, token } = await seedPendingWorkosRestoration();
  const removal = and(
    eq(organization_membership_removals.organization_id, input.appOrganizationId),
    eq(organization_membership_removals.kilo_user_id, id)
  );
  const authority = {
    app_organization_id: input.appOrganizationId,
    workos_connection_id: input.connection,
    workos_organization_id: input.organization,
  };

  expect(await (await call(input)).json()).toEqual({ outcome: 'ready', accountId: id });
  expect(await membershipOf(input.appOrganizationId, id)).toBeUndefined();
  expect(
    await db.query.organization_membership_removals.findFirst({ where: removal })
  ).toBeDefined();
  expect(await workosProofOf(id)).toMatchObject({ provider: 'workos', subject: input.subject });
  expect(mockSend).toHaveBeenLastCalledWith(
    expect.objectContaining({ app_user_id: id, sso_authority: authority })
  );
  expect(await mockMirror(id)).toEqual({
    outcome: 'unsupported_snapshot',
    reason: 'workos_authority_unsynced',
  });

  expect(
    await acceptOrganizationInvite(id, token, {
      provider: 'workos',
      ssoSourceOrganizationId: input.appOrganizationId,
    })
  ).toMatchObject({ success: true });
  expect(await membershipOf(input.appOrganizationId, id)).toEqual({ role: 'admin' });
  expect(
    await db.query.organization_membership_removals.findFirst({ where: removal })
  ).toBeUndefined();
  expect(await (await call(input)).json()).toEqual({ outcome: 'ready', accountId: id });
  expect(mockSend).toHaveBeenLastCalledWith(
    expect.objectContaining({ app_user_id: id, sso_authority: authority })
  );
});

it('does not finish WorkOS sign-in when the restoration invitation expires during import', async () => {
  const { id, input, token } = await seedPendingWorkosRestoration();
  mockSend.mockImplementationOnce(async snapshot => {
    await db
      .update(organization_invitations)
      .set({ expires_at: new Date(Date.now() - 60_000).toISOString() })
      .where(eq(organization_invitations.token, token));
    return {
      status: 200,
      retryAfterMs: 0,
      result: { outcome: 'imported', source_version: snapshot.source_version },
    };
  });

  expect(await (await call(input)).json()).toEqual({ outcome: 'retry' });
  expect(await membershipOf(input.appOrganizationId, id)).toBeUndefined();
  expect(mockSend).toHaveBeenCalledTimes(1);
});

it.each([
  [
    'older than the removal tombstone',
    {
      created_at: daysAgo(3),
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      authentication_requirement: 'workos' as const,
      accepted_at: null,
    },
  ],
  [
    'expired',
    {
      created_at: daysAgo(1),
      expires_at: new Date(Date.now() - 60_000).toISOString(),
      authentication_requirement: 'workos' as const,
      accepted_at: null,
    },
  ],
  [
    'already accepted',
    {
      created_at: daysAgo(1),
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      authentication_requirement: 'workos' as const,
      accepted_at: daysAgo(0),
    },
  ],
  [
    'not a WorkOS invitation',
    {
      created_at: daysAgo(1),
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      authentication_requirement: 'default' as const,
      accepted_at: null,
    },
  ],
])('still refuses a removed WorkOS user when the invitation is %s', async (_label, invitePatch) => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
  await db.insert(organization_membership_removals).values({
    organization_id: input.appOrganizationId,
    kilo_user_id: id,
    previous_role: 'member',
    removed_at: daysAgo(2),
  });
  await db.insert(organization_invitations).values({
    organization_id: input.appOrganizationId,
    email: input.email,
    role: 'member',
    invited_by: id,
    token: `tok-${randomUUID()}`,
    sso_source_organization_id:
      invitePatch.authentication_requirement === 'workos' ? input.appOrganizationId : null,
    ...invitePatch,
  });

  expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
  expect(await membershipOf(input.appOrganizationId, id)).toBeUndefined();
  expect(await workosProofOf(id)).toBeNull();
  expect(mockSend).not.toHaveBeenCalled();
});

it.each([
  ['blocked', { blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: 'abuse' }],
  ['requesting deletion', { account_deletion_requested_at: daysAgo(2) }],
] satisfies [string, Partial<User>][])(
  'refuses to rejoin a WorkOS member that is %s',
  async (state, accountStatus) => {
    const input = await seedWorkosSignup();
    const id = await seedDomainAccount(
      input,
      [{ provider: 'workos', subject: input.subject }],
      accountStatus
    );
    expect(await (await call(input)).json()).toEqual(
      state === 'blocked'
        ? { outcome: 'refused', reason: 'account_blocked' }
        : { outcome: 'refused' }
    );
    expect(await membershipOf(input.appOrganizationId, id)).toBeUndefined();
    expect(await workosProofOf(id)).toBeNull();
    expect(mockSend).not.toHaveBeenCalled();
  }
);

it('does not join a WorkOS member whose primary address left the proven domain', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount({ email: `member@${randomUUID()}.example.test` }, [
    { provider: 'workos', subject: input.subject },
  ]);
  expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
  expect(await membershipOf(input.appOrganizationId, id)).toBeUndefined();
  expect(mockSend).not.toHaveBeenCalled();
});

it.each([
  ['deleted', { deleted: true }],
  ['mailbox-unconfirmed', { mailbox_unconfirmed: true }],
] satisfies [string, Partial<typeof uts_web_authority_versions.$inferInsert>][])(
  'refuses an existing WorkOS member whose authority version is %s',
  async (_state, authority) => {
    const input = await seedWorkosSignup();
    const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
    await db
      .insert(uts_web_authority_versions)
      .values({ stream: 'user', subject: id, source_version: 1, ...authority });
    expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
    await expectUntouched(input, id);
  }
);

it('refuses an account with an open mailbox proof correction and keeps the correction', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
  const correctionId = randomUUID();
  await db.insert(uts_mailbox_proof_corrections).values({
    id: correctionId,
    user_id: id,
    provider: 'workos',
    provider_account_id: input.subject,
    expected_verified_email: input.email,
    observed_at: new Date().toISOString(),
  });
  expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
  await expectUntouched(input, id);
  expect(
    await db.query.uts_mailbox_proof_corrections.findFirst({
      where: eq(uts_mailbox_proof_corrections.id, correctionId),
      columns: { id: true },
    })
  ).toEqual({ id: correctionId });
});

it('retries an account with an active import handoff and keeps the handoff', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
  const handoffId = randomUUID();
  await db.insert(uts_auth_import_handoffs).values({
    id: handoffId,
    user_id: id,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    cancelled: false,
    receipt_provider: 'workos',
    receipt_method: input.subject,
    receipt_at: new Date().toISOString(),
    hold_until: new Date(Date.now() + 60_000).toISOString(),
  });
  expect(await (await call(input)).json()).toEqual({ outcome: 'retry' });
  await expectUntouched(input, id);
  expect(
    await db.query.uts_auth_import_handoffs.findFirst({
      where: eq(uts_auth_import_handoffs.id, handoffId),
      columns: { id: true },
    })
  ).toEqual({ id: handoffId });
});

it('refuses a mailbox UTS already reserves for another sign-up', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
  mockEmailReserved.mockResolvedValue(true);
  expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
  expect(mockEmailReserved).toHaveBeenCalledWith(id, input.email);
  await expectUntouched(input, id);
});

it('retries while the reserved-mailbox lookup is unavailable', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
  mockEmailReserved.mockResolvedValue(null);
  expect(await (await call(input)).json()).toEqual({ outcome: 'retry' });
  await expectUntouched(input, id);
});

it('refuses an account with an active deletion request before any write', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
  const deletionId = randomUUID();
  await db.insert(user_deletion_requests).values({
    id: deletionId,
    user_id: id,
    status: UserDeletionRequestStatus.Pending,
    target_email: input.email,
    target_email_hmac: await hmacDeletionEmail(normalizeDeletionEmail(input.email)),
    cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
  });
  expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
  await expectUntouched(input, id);
  expect(
    await db.query.user_deletion_requests.findFirst({
      where: eq(user_deletion_requests.id, deletionId),
      columns: { id: true },
    })
  ).toEqual({ id: deletionId });
});

it('retries when the deletion fence itself is unavailable', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
  mockPrecomputeDeletionHmac.mockResolvedValueOnce({ ok: false, verdict: 'unavailable' });
  expect(await (await call(input)).json()).toEqual({ outcome: 'retry' });
  await expectUntouched(input, id);
});

it('logs bounded error details and preserves the retry contract when resolution throws unexpectedly', async () => {
  const fixture = await seed(null);
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    mockDeletionFenceVerdict.mockRejectedValueOnce(
      Object.assign(new Error(`provider unavailable for ${fixture.email} ${fixture.id}`), {
        status: 503,
        cause: { code: 'E_PROVIDER' },
      })
    );
    const response = await call({ provider: 'email', subject: fixture.email });
    expect({ status: response.status, cache: response.headers.get('cache-control') }).toEqual({
      status: 503,
      cache: 'no-store',
    });
    expect(await response.json()).toEqual({ outcome: 'retry' });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(logged).toEqual({
      event: 'uts.sign_in_resolve.error',
      provider: 'email',
      error: { name: 'Error', status: 503, code: 'E_PROVIDER' },
    });
    expect(JSON.stringify(logged)).not.toContain('provider unavailable');
    expect(JSON.stringify(logged)).not.toContain(fixture.email);
    expect(JSON.stringify(logged)).not.toContain(fixture.id);
  } finally {
    errorSpy.mockRestore();
  }
});

it('sanitizes unsafe error metadata while capturing a bounded cause code', async () => {
  const fixture = await seed(null);
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    mockDeletionFenceVerdict.mockRejectedValueOnce(
      Object.assign(new Error('unsafe fixture'), {
        name: `Unsafe Name ${'x'.repeat(80)}`,
        status: 503.5,
        code: 'unsafe code!',
      })
    );
    const unsafeResponse = await call({ provider: 'email', subject: fixture.email });
    expect(unsafeResponse.status).toBe(503);
    const unsafeLogged = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(unsafeLogged).toEqual({
      event: 'uts.sign_in_resolve.error',
      provider: 'email',
      error: { name: 'Error' },
    });

    mockDeletionFenceVerdict.mockRejectedValueOnce(
      Object.assign(new TypeError('cause fixture'), {
        status: 400,
        cause: { code: 'cause_code-1.2' },
      })
    );
    const causeResponse = await call({ provider: 'email', subject: fixture.email });
    expect(causeResponse.status).toBe(503);
    expect(errorSpy).toHaveBeenCalledTimes(2);
    const causeLogged = JSON.parse(String(errorSpy.mock.calls[1][0]));
    expect(causeLogged).toEqual({
      event: 'uts.sign_in_resolve.error',
      provider: 'email',
      error: { name: 'TypeError', status: 400, code: 'cause_code-1.2' },
    });
  } finally {
    errorSpy.mockRestore();
  }
});

it('retries while a session-end effect still defers the copy', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
  mockMirror.mockResolvedValueOnce({
    outcome: 'unsupported_snapshot',
    reason: 'authority_effect_pending',
  });
  expect(await (await call(input)).json()).toEqual({ outcome: 'retry' });
  // The settlement committed; only the copy publication is deferred.
  expect(await workosProofOf(id)).toMatchObject({ provider: 'workos', subject: input.subject });
  expect(mockSend).not.toHaveBeenCalled();
});

it('ignores a dead non-membership effect instead of retrying the sign-in forever', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
  const [effect] = await db
    .insert(uts_web_authority_outbox)
    .values({
      operation_id: randomUUID(),
      stream: 'user',
      subject: id,
      source_version: 999_999,
      kind: 'revoke',
      body: { actor: 'system:fixture', reason: 'access_block' },
    })
    .returning({ operation_id: uts_web_authority_outbox.operation_id });
  // A live effect still holds the account back.
  expect(await (await call(input)).json()).toEqual({ outcome: 'retry' });
  await db
    .update(uts_web_authority_outbox)
    .set({ dead_reason: 'invalid_event' })
    .where(eq(uts_web_authority_outbox.operation_id, effect.operation_id));
  expect(await (await call(input)).json()).toEqual({ outcome: 'ready', accountId: id });
  expect(mockSend).toHaveBeenCalled();
});

it('refuses when the domain stops requiring SSO before the settlement writes', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'workos', subject: input.subject }]);
  // The live proof reads the policy first; the settlement's locked read sees it cleared.
  mockEmailReserved.mockImplementationOnce(async () => {
    await db
      .delete(organization_sso_domains)
      .where(eq(organization_sso_domains.domain, input.domain));
    return false;
  });
  expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
  await expectUntouched(input, id);
});

it('links the live WorkOS identity onto the pre-SSO account that holds the proven mailbox', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'google', subject: randomUUID() }]);
  // Replacing the Google method publishes an authority effect before the copy can settle, so the
  // attempt that links answers retry, exactly as it does for any other replaced method.
  expect(await (await call(input)).json()).toEqual({ outcome: 'retry' });
  expect(await methodsOf(id)).toEqual([{ provider: 'workos', subject: input.subject }]);
  expect(await workosProofOf(id)).toMatchObject({ provider: 'workos', subject: input.subject });
  expect(await membershipOf(input.appOrganizationId, id)).toEqual({ role: 'member' });
  await publishCommittedEffects(id);
  expect(await (await call(input)).json()).toEqual({ outcome: 'ready', accountId: id });
  expect(mockSend).toHaveBeenCalledWith(
    expect.objectContaining({
      app_user_id: id,
      primary_email: input.email,
      sso_authority: {
        app_organization_id: input.appOrganizationId,
        workos_connection_id: input.connection,
        workos_organization_id: input.organization,
      },
    })
  );
});

it('replaces an already-mirrored method through the snapshot, not as a standalone removal', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount(input, [{ provider: 'google', subject: randomUUID() }]);
  expect(await (await call(input)).json()).toEqual({ outcome: 'retry' });
  const effects = await db
    .select({
      kind: uts_web_authority_outbox.kind,
      body: uts_web_authority_outbox.body,
    })
    .from(uts_web_authority_outbox)
    .where(eq(uts_web_authority_outbox.subject, id));
  const kinds = effects.map(effect => effect.kind);
  expect(kinds).toContain('end-browser-sessions');
  // A standalone removal that reached UTS first would leave the account with no usable method and
  // quarantine it, so the relink carries the account's whole method set in one effect.
  expect(kinds).not.toContain('credential-removal');
  expect(effects).toContainEqual({
    kind: 'workos-relink',
    body: expect.objectContaining({
      actor: 'system:workos-relink',
      provider_subject: input.subject,
      verified_email: input.email,
      workos_connection_id: input.connection,
      delete_passkeys: true,
    }),
  });
  await publishCommittedEffects(id);
  expect(await (await call(input)).json()).toEqual({ outcome: 'ready', accountId: id });
  expect(mockSend.mock.calls[0][0]).toMatchObject({
    verified_identities: [expect.objectContaining({ provider: 'workos' })],
  });
});

it('refreshes the proof when another callback links the subject before the transaction', async () => {
  const input = await seedWorkosSignup();
  const google = randomUUID();
  const id = await seedDomainAccount(input, [{ provider: 'google', subject: google }]);
  // A concurrent callback links the exact subject between the pre-lock lookup and the transaction.
  mockEmailReserved.mockImplementationOnce(async () => {
    await db.insert(user_auth_provider).values({
      provider: 'workos',
      provider_account_id: input.subject,
      kilo_user_id: id,
      email: input.email,
      avatar_url: '',
    });
    return false;
  });
  expect(await (await call(input)).json()).toEqual({ outcome: 'ready', accountId: id });
  // The locked state already links the subject, so the account keeps both methods and its browser
  // sessions; only the proof is refreshed.
  expect(await methodsOf(id)).toEqual([
    { provider: 'google', subject: google },
    { provider: 'workos', subject: input.subject },
  ]);
  expect(await workosProofOf(id)).toMatchObject({ provider: 'workos', subject: input.subject });
  expect(
    await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, id),
      columns: { web_session_pepper: true },
    })
  ).toEqual({ web_session_pepper: null });
  const kinds = (
    await db
      .select({ kind: uts_web_authority_outbox.kind })
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, id))
  ).map(effect => effect.kind);
  expect(kinds).not.toContain('credential-removal');
  expect(kinds).not.toContain('end-browser-sessions');
});

it('reconciles a pre-SSO account whose stored address differs only in case', async () => {
  const input = await seedWorkosSignup();
  const id = await seedDomainAccount({ email: input.email.replace('member@', 'Member@') }, [
    { provider: 'google', subject: randomUUID() },
  ]);
  expect(await (await call(input)).json()).toEqual({ outcome: 'retry' });
  expect(await methodsOf(id)).toEqual([{ provider: 'workos', subject: input.subject }]);
  expect(await workosProofOf(id)).toMatchObject({ provider: 'workos', subject: input.subject });
  expect(await membershipOf(input.appOrganizationId, id)).toEqual({ role: 'member' });
  await publishCommittedEffects(id);
  expect(await (await call(input)).json()).toEqual({ outcome: 'ready', accountId: id });
});

it('refuses a removed pre-SSO account before replacing its sign-in methods', async () => {
  const input = await seedWorkosSignup();
  const google = randomUUID();
  const id = await seedDomainAccount(input, [{ provider: 'google', subject: google }]);
  await db.insert(organization_membership_removals).values({
    organization_id: input.appOrganizationId,
    kilo_user_id: id,
    previous_role: 'member',
  });
  expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
  expect(await methodsOf(id)).toEqual([{ provider: 'google', subject: google }]);
  expect(await membershipOf(input.appOrganizationId, id)).toBeUndefined();
  expect(await workosProofOf(id)).toBeNull();
  expect(mockSend).not.toHaveBeenCalled();
});

it.each([
  ['blocked', { blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: 'abuse' }],
  ['requesting deletion', { account_deletion_requested_at: daysAgo(2) }],
] satisfies [string, Partial<User>][])(
  'refuses a pre-SSO account that is %s before replacing its sign-in methods',
  async (state, accountStatus) => {
    const input = await seedWorkosSignup();
    const google = randomUUID();
    const id = await seedDomainAccount(
      input,
      [{ provider: 'google', subject: google }],
      accountStatus
    );
    expect(await (await call(input)).json()).toEqual(
      state === 'blocked'
        ? { outcome: 'refused', reason: 'account_blocked' }
        : { outcome: 'refused' }
    );
    expect(await methodsOf(id)).toEqual([{ provider: 'google', subject: google }]);
    expect(await membershipOf(input.appOrganizationId, id)).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  }
);

it('refuses to link a bot account that holds the proven mailbox', async () => {
  const input = await seedWorkosSignup();
  const google = randomUUID();
  const id = await seedDomainAccount(input, [{ provider: 'google', subject: google }], {
    is_bot: true,
  });
  expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
  expect(await methodsOf(id)).toEqual([{ provider: 'google', subject: google }]);
  expect(await membershipOf(input.appOrganizationId, id)).toBeUndefined();
  expect(mockSend).not.toHaveBeenCalled();
});

it('links nothing when WorkOS no longer ties the connection to the SSO organization', async () => {
  const input = await seedWorkosSignup();
  const google = randomUUID();
  const id = await seedDomainAccount(input, [{ provider: 'google', subject: google }]);
  jest.mocked(lookupWorkosConnection).mockResolvedValue({
    id: input.organization,
    connectionIds: ['conn_replacement'],
    verifiedDomains: [input.domain],
  });
  expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
  expect(await methodsOf(id)).toEqual([{ provider: 'google', subject: google }]);
  expect(await workosProofOf(id)).toBeNull();
  expect(mockSend).not.toHaveBeenCalled();
});

it('links nothing when the domain no longer requires SSO', async () => {
  const input = await seedWorkosSignup();
  const google = randomUUID();
  const id = await seedDomainAccount(input, [{ provider: 'google', subject: google }]);
  await db
    .delete(organization_sso_domains)
    .where(eq(organization_sso_domains.organization_id, input.appOrganizationId));
  expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
  expect(await methodsOf(id)).toEqual([{ provider: 'google', subject: google }]);
  expect(await membershipOf(input.appOrganizationId, id)).toBeUndefined();
  expect(mockSend).not.toHaveBeenCalled();
});

it.each([
  [
    'blocked',
    { blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: 'abuse' },
    'account_blocked',
  ],
  ['deleted', { blocked_reason: createSoftDeletedBlockedReason() }, 'account_deleted'],
] satisfies [string, Partial<typeof kilocode_users.$inferInsert>, string][])(
  'answers the %s status of a member with no WorkOS proof before sending it to SSO',
  async (label, status, reason) => {
    const { id, input } = await seedWorkosMember();
    // No WorkOS sign-in ran for this member, so the copy refuses it for an unsynced authority;
    // the owner's own row still answers the status first.
    const google = randomUUID();
    await db.insert(user_auth_provider).values({
      provider: 'google',
      provider_account_id: google,
      kilo_user_id: id,
      email: input.email,
      avatar_url: '',
    });
    await db.update(kilocode_users).set(status).where(eq(kilocode_users.id, id));

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // A blocked account is told so; a deleted one keeps the plain refusal.
      expect(await (await call({ provider: 'google', subject: google })).json()).toEqual(
        label === 'blocked'
          ? { outcome: 'refused', reason: 'account_blocked' }
          : { outcome: 'refused' }
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`"reason":"${reason}"`));
    } finally {
      warn.mockRestore();
    }
    expect(mockSend).not.toHaveBeenCalled();
  }
);

it('answers a blocked account without awaiting a stalled mirror load or refreshing its proof', async () => {
  const fixture = await seed('github');
  await db
    .update(kilocode_users)
    .set({ blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: 'abuse' })
    .where(eq(kilocode_users.id, fixture.id));
  mockMirror.mockImplementationOnce(() => new Promise(() => {}));
  expect(
    await (
      await call({ provider: 'github', subject: fixture.subject, emailHint: fixture.email })
    ).json()
  ).toEqual({ outcome: 'refused', reason: 'account_blocked' });
  expect(mockMirror).toHaveBeenCalledTimes(1);
  expect(await proofOf(fixture.id)).toBeNull();
  expect(mockSend).not.toHaveBeenCalled();
});

it('answers sso_required without a copy lookup for an active SSO member', async () => {
  const { id, input } = await seedWorkosMember();
  const google = randomUUID();
  await db.insert(user_auth_provider).values({
    provider: 'google',
    provider_account_id: google,
    kilo_user_id: id,
    email: input.email,
    avatar_url: '',
  });
  mockMirror.mockImplementationOnce(() => new Promise(() => {}));
  expect(await (await call({ provider: 'google', subject: google })).json()).toEqual({
    outcome: 'sso_required',
  });
  // A stalled provider-registration lookup never blocks the SSO answer.
  expect(mockMirror).toHaveBeenCalledTimes(1);
  expect(mockSend).not.toHaveBeenCalled();
});

it('retries an active account outside an SSO domain while the copy lookup is unavailable', async () => {
  const fixture = await seed('google');
  mockMirror.mockResolvedValueOnce({
    outcome: 'temporarily_unavailable',
    reason: 'uts_registration_unavailable',
    retryAfterMs: 0,
  });
  expect(await (await call({ provider: 'google', subject: fixture.subject })).json()).toEqual({
    outcome: 'retry',
  });
});

it.each([false, true])(
  'sends an exact Google method of an SSO member to SSO (WorkOS proven before: %s), and copies nothing',
  async provenBefore => {
    const { id, input } = await seedWorkosMember();
    if (provenBefore) {
      expect(await (await call(input)).json()).toEqual({ outcome: 'ready', accountId: id });
      mockSend.mockClear();
    }
    const google = randomUUID();
    await db.insert(user_auth_provider).values({
      provider: 'google',
      provider_account_id: google,
      kilo_user_id: id,
      email: input.email,
      avatar_url: '',
    });
    expect(await (await call({ provider: 'google', subject: google })).json()).toEqual({
      outcome: 'sso_required',
    });
    // An unlinked provider whose proven email names the SSO member goes to SSO too, as in Web.
    expect(
      await (await call({ provider: 'github', subject: 'unlinked', emailHint: input.email })).json()
    ).toEqual({ outcome: 'sso_required' });
    expect(mockSend).not.toHaveBeenCalled();
  }
);

it.each(['blacklist', 'blocked TLD'] as const)(
  'applies the existing %s before first-time WorkOS signup',
  async gate => {
    const input = await seedWorkosSignup(gate === 'blocked TLD' ? 'shop' : 'example.test');
    if (gate === 'blacklist') await db.insert(blacklisted_domains).values({ domain: input.domain });
    clearEmailBlacklistCache();
    try {
      expect(await (await call(input)).json()).toEqual({ outcome: 'refused' });
      expect(
        await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.google_user_email, input.email),
        })
      ).toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    } finally {
      if (gate === 'blacklist')
        await db.delete(blacklisted_domains).where(eq(blacklisted_domains.domain, input.domain));
      clearEmailBlacklistCache();
    }
  }
);

it('finds and enrolls a verified mixed-case primary with no normalized email', async () => {
  const fixture = await seed('google');
  await db
    .update(kilocode_users)
    .set({ google_user_email: fixture.email.toUpperCase(), normalized_email: null })
    .where(eq(kilocode_users.id, fixture.id));
  expect(await (await call({ provider: 'email', subject: fixture.email })).json()).toEqual({
    outcome: 'ready',
    accountId: fixture.id,
  });
  expect(mockSend).toHaveBeenCalledWith(
    expect.objectContaining({ app_user_id: fixture.id, primary_email: fixture.email })
  );
});

it('requires service authorization and a UTS deployment for exact copy', async () => {
  const fixture = await seed('google');
  admission.mockResolvedValueOnce({
    ok: false,
    response: new Response(null, { status: 403 }),
  });
  expect((await call({ provider: 'google', subject: fixture.subject })).status).toBe(403);
  const env = jest.replaceProperty(process, 'env', { ...process.env, VERCEL_ENV: 'preview' });
  try {
    expect((await call({ provider: 'google', subject: fixture.subject })).status).toBe(404);
    expect(mockSend).not.toHaveBeenCalled();
  } finally {
    env.restore();
  }
  expect(await (await call({ provider: 'google', subject: fixture.subject })).json()).toEqual({
    outcome: 'ready',
    accountId: fixture.id,
  });
});

it('moves a proven GitHub sign-in onto its own unproved method as the primary mailbox', async () => {
  const fixture = await seed('github');
  expect(
    await (
      await call({ provider: 'github', subject: fixture.subject, emailHint: fixture.email })
    ).json()
  ).toEqual({ outcome: 'ready', accountId: fixture.id });
  expect(mockSend).toHaveBeenCalledWith(
    expect.objectContaining({
      app_user_id: fixture.id,
      primary_email: fixture.email,
      verified_identities: [
        expect.objectContaining({
          provider: 'github',
          provider_subject: fixture.subject,
          verified_email: fixture.email,
        }),
      ],
    })
  );
  // The proof is written, not inferred: the drain and this resolve read one row under one version.
  expect(await proofOf(fixture.id)).toMatchObject({
    provider: 'github',
    providerAccountId: fixture.subject,
    subject: fixture.subject,
    clientId: 'fixture-uts-client',
    verifiedEmail: fixture.email,
  });
  const delivered = mockSend.mock.calls[0][0];
  const actual = jest.requireActual<typeof AccountSnapshotModule>(
    '@kilocode/web-shared/lib/uts-bff/account-snapshot'
  );
  expect(await actual.loadWebAccountMirror(fixture.id)).toEqual({
    outcome: 'snapshot',
    snapshot: delivered,
  });
  // No method is added or replaced.
  expect(
    await db
      .select({ provider: user_auth_provider.provider })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, fixture.id))
  ).toEqual([{ provider: 'github' }]);
});

it.each([
  ['pending authority', 'retry'],
  ['account block', 'refused'],
  ['deletion request', 'refused'],
] as const)('rechecks %s after the first snapshot', async (change, outcome) => {
  const fixture = await seed('github');
  const actual = jest.requireActual<typeof AccountSnapshotModule>(
    '@kilocode/web-shared/lib/uts-bff/account-snapshot'
  );
  const fence = jest.requireActual<{
    precomputeDeletionEmailHmac: (email: string) => Promise<unknown>;
  }>('@/lib/user/deletion-queue/deletion-identity-fence');
  // settleMirror runs loadWebAccountMirror in parallel with the initial owner check; wait until
  // that owner check has passed (signalled by precomputeDeletionEmailHmac) before mutating the
  // user row so the mutation deterministically hits deliverSnapshot's post-snapshot recheck.
  const ownerCheckPassed = Promise.withResolvers<void>();
  mockPrecomputeDeletionHmac.mockImplementationOnce(email => {
    ownerCheckPassed.resolve();
    return fence.precomputeDeletionEmailHmac(email);
  });
  mockMirror.mockImplementationOnce(async id => {
    const snapshot = await actual.loadWebAccountMirror(id);
    await ownerCheckPassed.promise;
    if (change === 'pending authority') {
      await db.insert(uts_web_authority_outbox).values({
        operation_id: randomUUID(),
        stream: 'user',
        subject: id,
        source_version: 3,
        kind: 'revoke',
        body: { actor: 'system:fixture', reason: 'access_block' },
      });
    } else {
      const now = new Date().toISOString();
      await db
        .update(kilocode_users)
        .set(
          change === 'account block'
            ? { blocked_at: now, blocked_reason: 'abuse' }
            : { account_deletion_requested_at: now }
        )
        .where(eq(kilocode_users.id, id));
    }
    return snapshot;
  });
  try {
    expect(
      await (
        await call({ provider: 'github', subject: fixture.subject, emailHint: fixture.email })
      ).json()
    ).toEqual({ outcome });
  } finally {
    ownerCheckPassed.resolve();
  }
  expect(await proofOf(fixture.id)).toBeNull();
  expect(mockSend).not.toHaveBeenCalled();
});

it('retries without recording live proof when a matching handoff starts after the snapshot', async () => {
  const fixture = await seed('github');
  const actual = jest.requireActual<typeof AccountSnapshotModule>(
    '@kilocode/web-shared/lib/uts-bff/account-snapshot'
  );
  mockMirror.mockImplementationOnce(async id => {
    const snapshot = await actual.loadWebAccountMirror(id);
    const expires = new Date(Date.now() + 60_000).toISOString();
    await db.insert(uts_auth_import_handoffs).values({
      id: randomUUID(),
      user_id: fixture.id,
      expires_at: expires,
      receipt_provider: 'github',
      receipt_method: fixture.subject,
      receipt_at: new Date().toISOString(),
      hold_until: expires,
    });
    return snapshot;
  });
  expect(
    await (
      await call({ provider: 'github', subject: fixture.subject, emailHint: fixture.email })
    ).json()
  ).toEqual({ outcome: 'retry' });
  expect(await proofOf(fixture.id)).toBeNull();
  expect(mockSend).not.toHaveBeenCalled();
});

it('keeps proof and authority unchanged for an expired receipt still within the observation window', async () => {
  const fixture = await seed('github');
  const now = Date.now();
  await db.insert(uts_auth_import_handoffs).values({
    id: randomUUID(),
    user_id: fixture.id,
    expires_at: new Date(now + 60_000).toISOString(),
    receipt_provider: 'github',
    receipt_method: fixture.subject,
    receipt_at: new Date(now - 15_000).toISOString(),
    hold_until: new Date(now - 5_000).toISOString(),
  });
  await db
    .insert(uts_web_authority_versions)
    .values({ stream: 'user', subject: fixture.id, source_version: 3 });
  const response = await call(
    { provider: 'github', subject: fixture.subject, emailHint: fixture.email },
    { ...workerHeaders, 'x-uts-provider-observed-at': new Date(now - 5_000).toISOString() }
  );
  expect(await response.json()).toEqual({ outcome: 'mailbox_unverified' });
  expect(await proofOf(fixture.id)).toBeNull();
  expect(
    await db.query.uts_web_authority_versions.findFirst({
      where: and(
        eq(uts_web_authority_versions.stream, 'user'),
        eq(uts_web_authority_versions.subject, fixture.id)
      ),
      columns: { source_version: true },
    })
  ).toEqual({ source_version: 3 });
});

it('replaces a historical staging proof with a development observation', async () => {
  const fixture = await seed('github');
  // A production copy refuses that proof first; the live sign-in is the fresh observation.
  mockMirror.mockResolvedValueOnce({
    outcome: 'unsupported_snapshot',
    reason: 'mailbox_proof_refresh_required',
  });
  await db
    .update(user_auth_provider)
    .set({
      uts_import_proof: {
        provider: 'github',
        providerAccountId: fixture.subject,
        subject: fixture.subject,
        issuer: 'https://github.com/login/oauth',
        clientId: 'fixture-app',
        verifiedEmail: fixture.email,
        observedAt: new Date(Date.now() - 60_000).toISOString(),
        sourceEnvironment: 'staging',
      },
    })
    .where(eq(user_auth_provider.kilo_user_id, fixture.id));
  expect(
    await (
      await call({ provider: 'github', subject: fixture.subject, emailHint: fixture.email })
    ).json()
  ).toEqual({ outcome: 'ready', accountId: fixture.id });
  expect(await proofOf(fixture.id)).toMatchObject({
    verifiedEmail: fixture.email,
    clientId: 'fixture-uts-client',
    sourceEnvironment: 'development',
  });
});

it.each(['negative proof', 'receipt only'])('keeps a production withdrawal (%s)', async shape => {
  const fixture = await seed('github');
  const receipt = {
    observedAt: new Date(Date.now() - 60_000).toISOString(),
    sourceEnvironment: 'production',
  };
  const observed =
    shape === 'receipt only'
      ? { ...receipt, receiptOrder: '17' }
      : {
          ...receipt,
          provider: 'github',
          providerAccountId: fixture.subject,
          subject: fixture.subject,
          issuer: 'https://github.com/login/oauth',
          clientId: 'fixture-app',
          verifiedEmail: null,
        };
  await db
    .insert(uts_web_authority_versions)
    .values({ stream: 'user', subject: fixture.id, source_version: 3 });
  await db
    .update(user_auth_provider)
    .set({ uts_import_proof: observed })
    .where(eq(user_auth_provider.kilo_user_id, fixture.id));
  const response = await call({
    provider: 'github',
    subject: fixture.subject,
    emailHint: fixture.email,
  });
  expect(await proofOf(fixture.id)).toEqual(observed);
  expect(
    await db.query.uts_web_authority_versions.findFirst({
      where: and(
        eq(uts_web_authority_versions.stream, 'user'),
        eq(uts_web_authority_versions.subject, fixture.id)
      ),
      columns: { source_version: true },
    })
  ).toEqual({ source_version: 3 });
  expect(await response.json()).toEqual({ outcome: 'mailbox_unverified' });
  expect(mockSend).not.toHaveBeenCalled();
});

it('does not trust a Google address Google is not authoritative for', async () => {
  const id = randomUUID();
  const subject = randomUUID();
  const email = `member-${id}@corp.example`;
  users.push(id);
  await db.insert(kilocode_users).values(defineTestUserInsert({ id, google_user_email: email }));
  await db.insert(user_auth_provider).values({
    provider: 'google',
    provider_account_id: subject,
    kilo_user_id: id,
    email,
    avatar_url: '',
  });
  expect(await (await call({ provider: 'google', subject, emailHint: email })).json()).toEqual({
    outcome: 'mailbox_unverified',
  });
  expect(await proofOf(id)).toBeNull();
  expect(mockSend).not.toHaveBeenCalled();
});

it('asks for one email confirmation when the sign-in proves no address at all', async () => {
  const fixture = await seed('github');
  expect(await (await call({ provider: 'github', subject: fixture.subject })).json()).toEqual({
    outcome: 'mailbox_unverified',
  });
  expect(mockSend).not.toHaveBeenCalled();
});

it('retries a no-hint sign-in while an unblock is pending', async () => {
  const fixture = await seed('github');
  await db.insert(uts_web_authority_outbox).values({
    operation_id: randomUUID(),
    stream: 'user',
    subject: fixture.id,
    source_version: 3,
    kind: 'unblock',
    body: { actor: 'system:fixture', reason: 'access_unblock' },
  });
  expect(await (await call({ provider: 'github', subject: fixture.subject })).json()).toEqual({
    outcome: 'retry',
  });
  expect(await proofOf(fixture.id)).toBeNull();
  expect(mockSend).not.toHaveBeenCalled();
});

it('records the provider observation instant the Worker sent', async () => {
  const fixture = await seed('github');
  const observedAt = new Date(Date.now() - 30_000).toISOString();
  expect(
    await (
      await call(
        { provider: 'github', subject: fixture.subject, emailHint: fixture.email },
        { ...workerHeaders, 'x-uts-provider-observed-at': observedAt }
      )
    ).json()
  ).toEqual({ outcome: 'ready', accountId: fixture.id });
  expect(await proofOf(fixture.id)).toMatchObject({ observedAt });
});

it.each([
  ['a missing', undefined],
  ['a stale', new Date(Date.now() - 11 * 60_000).toISOString()],
  ['a future', new Date(Date.now() + 2 * 60_000).toISOString()],
  ['an unparsable', 'yesterday-ish'],
])('records nothing from %s observation instant', async (_label, observedAt) => {
  const fixture = await seed('github');
  expect(
    await (
      await call(
        { provider: 'github', subject: fixture.subject, emailHint: fixture.email },
        {
          ...workerHeaders,
          ...(observedAt === undefined ? {} : { 'x-uts-provider-observed-at': observedAt }),
        }
      )
    ).json()
  ).toEqual({ outcome: 'mailbox_unverified' });
  expect(await proofOf(fixture.id)).toBeNull();
});

it('refuses email recovery for a held account without a verified primary mailbox', async () => {
  const fixture = await seed('github');
  await db.insert(uts_web_authority_versions).values({
    stream: 'user',
    subject: fixture.id,
    source_version: 3,
    hold_required: true,
  });
  expect(await (await call({ provider: 'github', subject: fixture.subject })).json()).toEqual({
    outcome: 'refused',
  });
});

it('leaves a hold-enrolled account alone when the copy already accepts it', async () => {
  const fixture = await seed('github');
  await db.insert(uts_web_authority_versions).values({
    stream: 'user',
    subject: fixture.id,
    source_version: 3,
    hold_required: true,
  });
  // An independent email method proves the primary, so the copy is ready before any proof write.
  await db.insert(user_auth_provider).values({
    provider: 'email',
    provider_account_id: fixture.email,
    kilo_user_id: fixture.id,
    email: fixture.email,
    avatar_url: '',
  });
  expect(
    await (
      await call({ provider: 'github', subject: fixture.subject, emailHint: fixture.email })
    ).json()
  ).toEqual({ outcome: 'ready', accountId: fixture.id });
  expect(await proofOf(fixture.id)).toBeNull();
});

it('keeps the refusal for a Worker that does not name the mailbox step', async () => {
  const fixture = await seed('github');
  expect(
    await (
      await call(
        { provider: 'github', subject: fixture.subject },
        { 'x-uts-provider-client': 'fixture-uts-client' }
      )
    ).json()
  ).toEqual({ outcome: 'refused' });
  expect(mockSend).not.toHaveBeenCalled();
});

it('keeps a continuity proof-refresh refusal out of the email-confirmation step', async () => {
  const fixture = await seed('github');
  mockMirror.mockResolvedValue({
    outcome: 'unsupported_snapshot',
    reason: 'mailbox_proof_refresh_required',
  });
  expect(
    await (
      await call({ provider: 'github', subject: fixture.subject, emailHint: fixture.email })
    ).json()
  ).toEqual({ outcome: 'refused' });
  expect(mockSend).not.toHaveBeenCalled();
});

const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACESTATE = 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7';
const INVALID_TRACESTATE = `bad=${'x'.repeat(512)}`;

const tracedHeaders = (traceparent: string, tracestate?: string) => ({
  ...workerHeaders,
  'x-uts-provider-observed-at': new Date().toISOString(),
  traceparent,
  ...(tracestate === undefined ? {} : { tracestate }),
});

it('correlates refusal and step-up logs with a valid inbound trace context', async () => {
  const fixture = await seed('linkedin');
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(
      await (
        await call(
          { provider: 'email', subject: fixture.email },
          tracedHeaders(TRACEPARENT, TRACESTATE)
        )
      ).json()
    ).toEqual({ outcome: 'refused' });
    expect(
      await (
        await call(
          { provider: 'email', subject: fixture.email },
          { ...stepUpHeaders(), traceparent: TRACEPARENT, tracestate: TRACESTATE }
        )
      ).json()
    ).toEqual({
      outcome: 'mailbox_step_up',
      accountId: fixture.id,
      providers: ['linkedin'],
    });
    expect(
      await (
        await call(
          { provider: 'google', subject: randomUUID(), emailHint: fixture.email },
          { ...stepUpHeaders(), traceparent: TRACEPARENT, tracestate: TRACESTATE }
        )
      ).json()
    ).toEqual({ outcome: 'email_in_use', providers: ['linkedin'] });
    const logs = warn.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(logs).toEqual([
      {
        event: 'uts.sign_in_resolve.refused',
        provider: 'email',
        reason: 'primary_unverified',
        traceId: TRACE_ID,
      },
      {
        event: 'uts.sign_in_resolve.step_up',
        provider: 'email',
        reason: 'primary_unverified',
        providers: ['linkedin'],
        traceId: TRACE_ID,
      },
      {
        event: 'uts.sign_in_resolve.step_up',
        provider: 'google',
        reason: 'collision_primary_unverified',
        providers: ['linkedin'],
        traceId: TRACE_ID,
      },
    ]);
    for (const log of logs) {
      expect(log).not.toHaveProperty('tracestate');
      expect(JSON.stringify(log)).not.toContain(TRACESTATE);
    }
  } finally {
    warn.mockRestore();
  }
});

it('drops malformed tracestate while keeping a valid traceparent', async () => {
  const fixture = await seed('google');
  let observed: ReturnType<typeof currentTraceContext> = {
    traceparent: 'unset',
    traceId: 'unset',
  };
  mockSend.mockImplementationOnce(async snapshot => {
    observed = currentTraceContext();
    return {
      status: 200,
      retryAfterMs: 0,
      result: { outcome: 'imported', source_version: snapshot.source_version },
    };
  });
  const ready = await call(
    { provider: 'google', subject: fixture.subject },
    tracedHeaders(TRACEPARENT, INVALID_TRACESTATE)
  );
  expect(await ready.json()).toEqual({ outcome: 'ready', accountId: fixture.id });
  expect(observed).toEqual({ traceparent: TRACEPARENT, traceId: TRACE_ID });

  const refusing = await seed('linkedin');
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(
      await (
        await call(
          { provider: 'email', subject: refusing.email },
          tracedHeaders(TRACEPARENT, INVALID_TRACESTATE)
        )
      ).json()
    ).toEqual({ outcome: 'refused' });
    const logged = JSON.parse(String(warn.mock.calls[0][0]));
    expect(logged).toEqual({
      event: 'uts.sign_in_resolve.refused',
      provider: 'email',
      reason: 'primary_unverified',
      traceId: TRACE_ID,
    });
  } finally {
    warn.mockRestore();
  }
});

it('drops the whole trace context when traceparent is malformed', async () => {
  const fixture = await seed('google');
  let observed: ReturnType<typeof currentTraceContext> = {
    traceparent: 'unset',
    traceId: 'unset',
  };
  mockSend.mockImplementationOnce(async snapshot => {
    observed = currentTraceContext();
    return {
      status: 200,
      retryAfterMs: 0,
      result: { outcome: 'imported', source_version: snapshot.source_version },
    };
  });
  const ready = await call(
    { provider: 'google', subject: fixture.subject },
    tracedHeaders(`00-${'0'.repeat(32)}-00f067aa0ba902b7-01`, TRACESTATE)
  );
  expect(await ready.json()).toEqual({ outcome: 'ready', accountId: fixture.id });
  expect(observed).toBeUndefined();

  const refusing = await seed('linkedin');
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(
      await (
        await call(
          { provider: 'email', subject: refusing.email },
          tracedHeaders(`00-${'0'.repeat(32)}-00f067aa0ba902b7-01`, TRACESTATE)
        )
      ).json()
    ).toEqual({ outcome: 'refused' });
    const logged = JSON.parse(String(warn.mock.calls[0][0]));
    expect(logged).toEqual({
      event: 'uts.sign_in_resolve.refused',
      provider: 'email',
      reason: 'primary_unverified',
    });
    expect(logged).not.toHaveProperty('traceId');
    expect(JSON.stringify(logged)).not.toContain(TRACESTATE);
  } finally {
    warn.mockRestore();
  }
});

it('includes traceId in resolve error logs without logging raw trace headers', async () => {
  const fixture = await seed(null);
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    mockDeletionFenceVerdict.mockRejectedValueOnce(
      Object.assign(new Error(`provider unavailable for ${fixture.email} ${fixture.id}`), {
        status: 503,
        cause: { code: 'E_PROVIDER' },
      })
    );
    const response = await call(
      { provider: 'email', subject: fixture.email },
      tracedHeaders(TRACEPARENT, TRACESTATE)
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ outcome: 'retry' });
    const logged = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(logged).toEqual({
      event: 'uts.sign_in_resolve.error',
      provider: 'email',
      error: { name: 'Error', status: 503, code: 'E_PROVIDER' },
      traceId: TRACE_ID,
    });
    const serialized = JSON.stringify(logged);
    expect(serialized).not.toContain(TRACEPARENT);
    expect(serialized).not.toContain(TRACESTATE);
    expect(serialized).not.toContain(fixture.email);
    expect(serialized).not.toContain(fixture.id);
  } finally {
    errorSpy.mockRestore();
  }
});
