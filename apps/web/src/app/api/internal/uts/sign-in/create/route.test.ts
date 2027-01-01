import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import {
  blocked_openai_identities,
  blacklisted_domains,
  kilocode_users,
  organization_sso_domains,
  organizations,
  user_auth_provider,
} from '@kilocode/db/schema';
import type { AccountImportDelivery, WebMirrorImportRequest } from '@kilocode/uts-contracts';
import { CLAUDE_OIDC_ISSUER } from '@kilocode/web-shared/lib/auth/claude/config';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';
import { prepareOpenAiIdentityHasher } from '@/lib/user/blocked-openai-identities';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { defineTestUserInsert } from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearEmailBlacklistCache } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { signupDecide } from '@kilocode/web-shared/lib/bouncer/client';
import {
  resolveSsoAuthorityForDomain,
  type SsoDomainAuthority,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  continuityContextFromEnv,
  createUtsImportContinuityReader,
} from '@kilocode/web-shared/lib/uts-bff/account-import-provider-registration';
import type {
  ContinuityContext,
  ContinuityProvider,
} from '@kilocode/web-shared/lib/uts-bff/account-import-provider-continuity';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import { planSignupImport } from '@/lib/auth/uts-signup-import';
import type * as SignupImportModule from '@/lib/auth/uts-signup-import';
import { precomputeDeletionEmailHmac } from '@/lib/user/deletion-queue/deletion-identity-fence';
import type * as DeletionFenceModule from '@/lib/user/deletion-queue/deletion-identity-fence';
import { clearUtsCopyFixtures } from '@/tests/helpers/uts-copy-fixtures';
import type * as AccountSnapshotModule from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { POST } from './route';

const mockCaptureException = jest.fn();

jest.mock('@/lib/auth/uts-signup-import', () => {
  const actual = jest.requireActual<typeof SignupImportModule>('@/lib/auth/uts-signup-import');
  return { ...actual, planSignupImport: jest.fn(actual.planSignupImport) };
});
jest.mock('@/lib/user/deletion-queue/deletion-identity-fence', () => {
  const actual = jest.requireActual<typeof DeletionFenceModule>(
    '@/lib/user/deletion-queue/deletion-identity-fence'
  );
  return { ...actual, precomputeDeletionEmailHmac: jest.fn(actual.precomputeDeletionEmailHmac) };
});
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));
jest.mock('@/lib/internal-api-auth', () => ({
  verifyInternalServiceCall: jest.fn(),
}));
const mockCreateStripeCustomer = jest.fn(async (..._args: unknown[]) => ({
  id: `cus_${randomUUID()}`,
}));
const mockDeleteStripeCustomer = jest.fn();
jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  createStripeCustomer: (...args: unknown[]) => mockCreateStripeCustomer(...args),
  deleteStripeCustomer: (...args: unknown[]) => mockDeleteStripeCustomer(...args),
}));
jest.mock('@kilocode/web-shared/lib/bouncer/client', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/bouncer/client'),
  signupDecide: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    resolveSsoAuthorityForDomain: jest.fn(actual.resolveSsoAuthorityForDomain),
  };
});
jest.mock('@kilocode/web-shared/lib/uts-bff/account-import-provider-registration', () => {
  const actual = jest.requireActual(
    '@kilocode/web-shared/lib/uts-bff/account-import-provider-registration'
  );
  return {
    ...actual,
    continuityContextFromEnv: jest.fn(actual.continuityContextFromEnv),
    createUtsImportContinuityReader: jest.fn(actual.createUtsImportContinuityReader),
  };
});
const mockSend = jest.fn<Promise<AccountImportDelivery>, [WebMirrorImportRequest]>();
const mockEmailReserved = jest.fn<Promise<boolean | null>, [string, string]>();
const mockMirror = jest.fn<Promise<unknown>, [string]>();
jest.mock('@kilocode/web-shared/lib/uts-bff/account-snapshot', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/account-snapshot'),
  loadWebAccountMirror: (subject: string) => mockMirror(subject),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-operator', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/account-operator'),
  webMirrorAccountOperator: () => ({
    deliverAccountImport: mockSend,
    emailExists: async () => false,
    emailReserved: mockEmailReserved,
    prime: () => undefined,
  }),
}));

const users: string[] = [];
const organizationIds: string[] = [];
const initialBrowserSessions = process.env.UTS_BROWSER_SESSIONS;
const initialEmailSignups = process.env.EMAIL_SIGNUPS_ENABLED;
const development = {
  environment: 'development',
  issuer: 'http://localhost:3000',
  origin: 'http://localhost:3000',
} as const;
const production = { ...development, environment: 'production' } as const;
const call = (body: object) =>
  POST(
    new Request('http://localhost:3000/api/internal/uts/sign-in/create', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  );
const callJson = async (body: object) => (await call(body)).json();

function oauthCreate(email: string, overrides: object = {}) {
  return {
    provider: 'google' as const,
    subject: randomUUID(),
    email,
    emailVerified: true,
    admissionId: randomUUID(),
    clientId: `uts-${randomUUID()}`,
    clientIp: '203.0.113.41',
    ...overrides,
  };
}

function emailCreate(email: string, overrides: object = {}) {
  return {
    provider: 'email' as const,
    email,
    admissionId: randomUUID(),
    clientIp: '203.0.113.41',
    ...overrides,
  };
}

function uniqueEmail(domain = 'example.com') {
  return `${randomUUID()}@${domain}`;
}

const ssoPolicy = jest.mocked(resolveSsoAuthorityForDomain);
const continuityContext = jest.mocked(continuityContextFromEnv);
const continuityReader = jest.mocked(createUtsImportContinuityReader);
const admission = jest.mocked(verifyInternalServiceCall);

beforeEach(() => {
  process.env.UTS_BROWSER_SESSIONS = 'on';
  process.env.EMAIL_SIGNUPS_ENABLED = 'true';
  admission.mockReset().mockResolvedValue({ ok: true, deployment: development });
  mockCaptureException.mockReset();
  const actual = jest.requireActual<typeof AccountSnapshotModule>(
    '@kilocode/web-shared/lib/uts-bff/account-snapshot'
  );
  mockMirror.mockReset().mockImplementation(subject => actual.loadWebAccountMirror(subject));
  mockEmailReserved.mockReset().mockResolvedValue(false);
  mockSend.mockReset().mockImplementation(async snapshot => ({
    status: 200,
    retryAfterMs: 0,
    result: { outcome: 'imported', source_version: snapshot.source_version },
  }));
  mockCreateStripeCustomer.mockReset().mockResolvedValue({ id: `cus_${randomUUID()}` });
  mockDeleteStripeCustomer.mockReset().mockResolvedValue(undefined);
  jest.mocked(planSignupImport).mockClear();
  jest.mocked(precomputeDeletionEmailHmac).mockClear();
  ssoPolicy
    .mockReset()
    .mockImplementation(
      jest.requireActual('@kilocode/web-shared/lib/organizations/organization-sso-policy')
        .resolveSsoAuthorityForDomain
    );
  const registration = jest.requireActual(
    '@kilocode/web-shared/lib/uts-bff/account-import-provider-registration'
  );
  continuityContext.mockReset().mockImplementation(registration.continuityContextFromEnv);
  continuityReader.mockReset().mockImplementation(registration.createUtsImportContinuityReader);
  jest.mocked(signupDecide).mockReset().mockResolvedValue({ enforced: false, flags: [] });
});

afterEach(async () => {
  if (initialBrowserSessions === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = initialBrowserSessions;
  if (initialEmailSignups === undefined) delete process.env.EMAIL_SIGNUPS_ENABLED;
  else process.env.EMAIL_SIGNUPS_ENABLED = initialEmailSignups;
  if (organizationIds.length > 0) {
    await db.delete(organizations).where(inArray(organizations.id, organizationIds));
    organizationIds.length = 0;
  }
  if (users.length === 0) return;
  await clearUtsCopyFixtures(users);
  await db.delete(user_auth_provider).where(inArray(user_auth_provider.kilo_user_id, users));
  await db.delete(kilocode_users).where(inArray(kilocode_users.id, users));
  users.length = 0;
});

async function seedUser(provider: 'google' | 'linkedin', subject: string) {
  const id = randomUUID();
  const email = uniqueEmail('gmail.com');
  users.push(id);
  await db.insert(kilocode_users).values(defineTestUserInsert({ id, google_user_email: email }));
  await db
    .insert(user_auth_provider)
    .values({ provider, provider_account_id: subject, kilo_user_id: id, email, avatar_url: '' });
  return { id, email };
}

const CONTINUITY_VERSION = `sha256:${'a'.repeat(64)}`;

/** A production continuity context where every provider is approved, registered and attested. */
function productionContext(): ContinuityContext {
  const web = {
    apple: { issuer: 'https://appleid.apple.com', clientId: 'apple-web', teamId: 'TEAM1' },
    openai: { issuer: OPENAI_ISSUER, clientId: 'openai-web', teamId: null },
    claude: { issuer: CLAUDE_OIDC_ISSUER, clientId: 'claude-web', teamId: null },
    anaconda: {
      issuer: 'https://auth.anaconda.com/api/auth',
      clientId: 'anaconda-web',
      teamId: null,
    },
    linkedin: {
      issuer: 'https://www.linkedin.com/oauth',
      clientId: 'linkedin-web',
      teamId: null,
    },
  } as const;
  const pair = (provider: keyof typeof web) => {
    const legacy = web[provider];
    const uts = provider === 'anaconda' ? { ...legacy, clientId: 'anaconda-uts' } : legacy;
    return {
      sourceEnvironment: 'production' as const,
      basis:
        provider === 'anaconda' ? ('public_oidc_subject' as const) : ('same_registration' as const),
      legacy,
      uts,
      utsRegistrationVersion: CONTINUITY_VERSION,
      evidence: 'evidence-1',
    };
  };
  return {
    approvedProviders: new Set<ContinuityProvider>([
      'apple',
      'openai',
      'claude',
      'anaconda',
      'linkedin',
    ]),
    registrations: web,
    uts: {
      apple: { status: 'attested', pair: pair('apple') },
      openai: { status: 'attested', pair: pair('openai') },
      anthropic: { status: 'attested', pair: pair('claude') },
      anaconda: { status: 'attested', pair: pair('anaconda') },
      linkedin: { status: 'attested', pair: pair('linkedin') },
    },
    sourceEnvironment: 'production',
  };
}

it('creates a Google account, stores its proof, and mirrors the verified identity', async () => {
  const input = oauthCreate(uniqueEmail('gmail.com'));
  const response = await callJson(input);
  expect(response).toEqual({ outcome: 'ready', accountId: expect.any(String) });
  users.push(response.accountId);
  // Signup write, pre-delivery fence, and post-delivery fence each compute a fresh HMAC so
  // a key rotation between signup and settlement cannot be missed.
  expect(precomputeDeletionEmailHmac).toHaveBeenCalledTimes(3);
  expect(precomputeDeletionEmailHmac).toHaveBeenNthCalledWith(1, input.email);
  expect(precomputeDeletionEmailHmac).toHaveBeenNthCalledWith(2, input.email);
  expect(precomputeDeletionEmailHmac).toHaveBeenNthCalledWith(3, input.email);
  expect(jest.mocked(precomputeDeletionEmailHmac).mock.invocationCallOrder[1]).toBeLessThan(
    mockSend.mock.invocationCallOrder[0]
  );
  expect(jest.mocked(precomputeDeletionEmailHmac).mock.invocationCallOrder[2]).toBeGreaterThan(
    mockSend.mock.invocationCallOrder[0]
  );
  expect(mockSend).toHaveBeenCalledWith(
    expect.objectContaining({
      app_user_id: response.accountId,
      primary_email: input.email,
      verified_identities: [
        expect.objectContaining({
          provider: 'google',
          provider_subject: input.subject,
          verified_email: input.email,
        }),
      ],
    })
  );
  expect(
    await db.query.user_auth_provider.findFirst({
      where: eq(user_auth_provider.kilo_user_id, response.accountId),
      columns: { provider: true, hosted_domain: true, uts_import_proof: true },
    })
  ).toMatchObject({
    provider: 'google',
    hosted_domain: '@@personal@@',
    uts_import_proof: {
      provider: 'google',
      providerAccountId: input.subject,
      subject: input.subject,
      clientId: input.clientId,
      verifiedEmail: input.email,
      googleHostedDomain: null,
      sourceEnvironment: 'development',
    },
  });
});

it('creates an email account with its verified mailbox identity, and mirrors it', async () => {
  const email = uniqueEmail();
  const response = await callJson(emailCreate(email));
  expect(response).toEqual({ outcome: 'ready', accountId: expect.any(String) });
  users.push(response.accountId);
  expect(mockSend).toHaveBeenCalledWith(
    expect.objectContaining({
      app_user_id: response.accountId,
      verified_identities: [
        expect.objectContaining({
          provider: 'email',
          provider_subject: email,
          verified_email: email,
        }),
      ],
    })
  );
  expect(
    await db.query.user_auth_provider.findFirst({
      where: eq(user_auth_provider.kilo_user_id, response.accountId),
      columns: { provider: true, uts_import_proof: true },
    })
  ).toEqual({ provider: 'email', uts_import_proof: null });
});

it.each([
  ['no name', {}, 'local'],
  ['an empty name', { name: '' }, 'local'],
  ['a blank name', { name: '   ' }, 'local'],
  ['a name', { name: '  Ada Lovelace ' }, 'Ada Lovelace'],
] as const)('names an OAuth account whose provider sent %s', async (_case, overrides, expected) => {
  const local = randomUUID();
  const response = await callJson(oauthCreate(`${local}@gmail.com`, overrides));
  expect(response).toEqual({ outcome: 'ready', accountId: expect.any(String) });
  users.push(response.accountId);
  expect(
    await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, response.accountId),
      columns: { google_user_name: true },
    })
  ).toEqual({ google_user_name: expected === 'local' ? local : expected });
});

it('names an Anaconda account that arrives without a name by its local part', async () => {
  continuityContext.mockReturnValue(productionContext());
  admission.mockResolvedValue({ ok: true, deployment: production });
  const local = randomUUID();
  const response = await callJson(
    oauthCreate(`${local}@gmail.com`, { provider: 'anaconda', clientId: 'anaconda-uts' })
  );
  expect(response).toEqual({ outcome: 'ready', accountId: expect.any(String) });
  users.push(response.accountId);
  expect(
    await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, response.accountId),
      columns: { google_user_name: true },
    })
  ).toEqual({ google_user_name: local });
});

it('names an email account by its local part', async () => {
  const local = randomUUID();
  const response = await callJson(emailCreate(`${local}@example.com`));
  expect(response).toEqual({ outcome: 'ready', accountId: expect.any(String) });
  users.push(response.accountId);
  expect(
    await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, response.accountId),
      columns: { google_user_name: true },
    })
  ).toEqual({ google_user_name: local });
});

it('uses the admission id as the new account id', async () => {
  const admissionId = randomUUID();
  const response = await callJson(oauthCreate(uniqueEmail('gmail.com'), { admissionId }));
  expect(response).toEqual({ outcome: 'ready', accountId: admissionId });
  users.push(admissionId);
});

it.each([
  ['github', 'ready'],
  ['discord', 'ready'],
  ['gitlab', 'ready'],
  ['apple', 'refused'],
  ['openai', 'refused'],
  ['anthropic', 'refused'],
  ['anaconda', 'refused'],
  ['linkedin', 'refused'],
] as const)(
  'decides importability of a %s signup against the real mirror rules: %s',
  async (provider, expected) => {
    const email = uniqueEmail('gmail.com');
    const response = await callJson(oauthCreate(email, { provider }));
    expect(response.outcome).toBe(expected);
    if (response.outcome === 'ready') {
      users.push(response.accountId);
      expect(mockSend).toHaveBeenCalledWith(
        expect.objectContaining({
          verified_identities: [
            expect.objectContaining({
              provider,
              provider_subject: expect.any(String),
              verified_email: email,
            }),
          ],
        })
      );
    } else {
      expect(
        await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.google_user_email, email),
        })
      ).toBeUndefined();
    }
  }
);

it('refuses an approved and attested GitLab continuity signup for its missing mailbox', async () => {
  const context = productionContext();
  const gitlabLegacy = { issuer: 'https://gitlab.com', clientId: 'gitlab-web', teamId: null };
  const gitlabUts = { ...gitlabLegacy, clientId: 'gitlab-uts' };
  continuityContext.mockReturnValue({
    ...context,
    approvedProviders: new Set<ContinuityProvider>([
      'apple',
      'openai',
      'claude',
      'anaconda',
      'linkedin',
      'gitlab',
    ]),
    registrations: { ...context.registrations, gitlab: gitlabLegacy },
    uts: {
      ...context.uts,
      gitlab: {
        status: 'attested',
        pair: {
          sourceEnvironment: 'production',
          basis: 'gitlab_rest_id_equals_oidc_sub',
          legacy: gitlabLegacy,
          uts: gitlabUts,
          utsRegistrationVersion: CONTINUITY_VERSION,
          evidence: 'evidence-1',
        },
      },
    },
  });
  admission.mockResolvedValue({ ok: true, deployment: production });
  const email = uniqueEmail('gmail.com');
  expect(
    await callJson(
      oauthCreate(email, {
        provider: 'gitlab',
        clientId: 'gitlab-uts',
        subject: '12345',
      })
    )
  ).toEqual({ outcome: 'refused' });
  expect(
    await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.google_user_email, email) })
  ).toBeUndefined();
  expect(mockCreateStripeCustomer).not.toHaveBeenCalled();
});

it.each([
  ['apple', 'apple-web', 'apple'],
  ['openai', 'openai-web', 'openai'],
  ['anthropic', 'claude-web', 'anthropic'],
  ['anaconda', 'anaconda-uts', 'anaconda'],
  ['linkedin', 'linkedin-web', 'linkedin'],
] as const)(
  'imports an approved production %s signup through the real planner and mirror',
  async (provider, clientId, snapshotProvider) => {
    continuityContext.mockReturnValue(productionContext());
    admission.mockResolvedValue({ ok: true, deployment: production });
    const email = uniqueEmail('gmail.com');
    const response = await callJson(oauthCreate(email, { provider, clientId }));
    expect(response).toEqual({ outcome: 'ready', accountId: expect.any(String) });
    users.push(response.accountId);
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        verified_identities: [
          expect.objectContaining({
            provider: snapshotProvider,
            verified_email: email,
          }),
        ],
      })
    );
    const stored = await db.query.user_auth_provider.findFirst({
      where: eq(user_auth_provider.kilo_user_id, response.accountId),
      columns: { uts_import_proof: true },
    });
    if (provider === 'anaconda') {
      expect(stored?.uts_import_proof).toBeNull();
    } else {
      expect(stored?.uts_import_proof).toMatchObject({
        provider: provider === 'anthropic' ? 'claude' : provider,
        clientId,
      });
    }
  }
);

it('refuses an approved continuity signup whose UTS client is not the Web registration', async () => {
  continuityContext.mockReturnValue(productionContext());
  admission.mockResolvedValue({ ok: true, deployment: production });
  const email = uniqueEmail('gmail.com');
  expect(
    await callJson(oauthCreate(email, { provider: 'openai', clientId: 'different-client' }))
  ).toEqual({ outcome: 'refused' });
  expect(
    await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.google_user_email, email) })
  ).toBeUndefined();
  expect(mockDeleteStripeCustomer).not.toHaveBeenCalled();
});

it('refuses an Anaconda continuity signup whose callback client is not the attested UTS client', async () => {
  continuityContext.mockReturnValue(productionContext());
  admission.mockResolvedValue({ ok: true, deployment: production });
  const email = uniqueEmail('gmail.com');
  expect(
    await callJson(oauthCreate(email, { provider: 'anaconda', clientId: 'wrong-client' }))
  ).toEqual({ outcome: 'refused' });
  expect(
    await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.google_user_email, email) })
  ).toBeUndefined();
  expect(mockCreateStripeCustomer).not.toHaveBeenCalled();
  expect(signupDecide).not.toHaveBeenCalled();
});

it('retries a provider-specific UTS registration outage', async () => {
  const context = productionContext();
  continuityContext.mockReturnValue({
    ...context,
    uts: {
      ...context.uts,
      anaconda: { status: 'unavailable' },
    },
  });
  admission.mockResolvedValue({ ok: true, deployment: production });
  expect(await callJson(oauthCreate(uniqueEmail('gmail.com'), { provider: 'anaconda' }))).toEqual({
    outcome: 'retry',
  });
  expect(mockSend).not.toHaveBeenCalled();
});

it('names a ChatGPT identity that belongs to another account instead of refusing generically', async () => {
  continuityContext.mockReturnValue(productionContext());
  admission.mockResolvedValue({ ok: true, deployment: production });
  const subject = `chatgpt-${randomUUID()}`;
  const hashIdentity = await prepareOpenAiIdentityHasher();
  if (hashIdentity instanceof Error) throw hashIdentity;
  const hmac = hashIdentity(`${OPENAI_ISSUER}#${subject}`);
  await db.insert(blocked_openai_identities).values({ provider_account_hmac: hmac });
  try {
    expect(
      await callJson(
        oauthCreate(uniqueEmail('gmail.com'), {
          provider: 'openai',
          clientId: 'openai-web',
          subject,
        })
      )
    ).toEqual({ outcome: 'method_in_use' });
  } finally {
    await db
      .delete(blocked_openai_identities)
      .where(eq(blocked_openai_identities.provider_account_hmac, hmac));
  }
});

it('retries when the continuity registration read is unavailable', async () => {
  const context = { ...productionContext(), uts: undefined };
  continuityContext.mockReturnValue(context);
  continuityReader.mockReturnValue(async () => ({ status: 'unavailable', retryAfterMs: 5 }));
  admission.mockResolvedValue({ ok: true, deployment: production });
  expect(
    await callJson(
      oauthCreate(uniqueEmail('gmail.com'), { provider: 'openai', clientId: 'openai-web' })
    )
  ).toEqual({ outcome: 'retry' });
  expect(mockSend).not.toHaveBeenCalled();
});

it('refuses a signup whose mirror identity would exceed the contract bounds before writing', async () => {
  continuityContext.mockReturnValue(productionContext());
  admission.mockResolvedValue({ ok: true, deployment: production });
  const email = uniqueEmail('gmail.com');
  expect(
    await callJson(
      oauthCreate(email, {
        provider: 'openai',
        clientId: 'openai-web',
        subject: 's'.repeat(500),
      })
    )
  ).toEqual({ outcome: 'refused' });
  expect(
    await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.google_user_email, email) })
  ).toBeUndefined();
  expect(mockDeleteStripeCustomer).not.toHaveBeenCalled();
  expect(mockCreateStripeCustomer).not.toHaveBeenCalled();
  expect(signupDecide).not.toHaveBeenCalled();
});

it('refuses a non-Gmail Google signup without a hosted domain before any write', async () => {
  const email = uniqueEmail('example.com');
  expect(await callJson(oauthCreate(email))).toEqual({ outcome: 'refused' });
  expect(
    await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.google_user_email, email) })
  ).toBeUndefined();
  expect(mockSend).not.toHaveBeenCalled();
});

it('never links a signup onto an existing account: the email collision is email_in_use', async () => {
  const { email } = await seedUser('google', randomUUID());
  expect(await callJson(oauthCreate(email))).toEqual({ outcome: 'email_in_use' });
  expect(mockSend).not.toHaveBeenCalled();
  expect(
    await db.query.kilocode_users.findMany({
      where: eq(kilocode_users.google_user_email, email),
    })
  ).toHaveLength(1);
});

it('settles the exact provider identity a raced double-click already created', async () => {
  const subject = randomUUID();
  const { id, email } = await seedUser('google', subject);
  expect(await callJson(oauthCreate(email, { subject }))).toEqual({
    outcome: 'ready',
    accountId: id,
  });
  expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ app_user_id: id }));
});

it('keeps a deferred account copy retryable', async () => {
  const subject = randomUUID();
  const { id, email } = await seedUser('google', subject);
  mockMirror.mockResolvedValueOnce({
    outcome: 'unsupported_snapshot',
    reason: 'authority_effect_pending',
  });
  expect(await callJson(oauthCreate(email, { subject }))).toEqual({ outcome: 'retry' });
  expect(mockSend).not.toHaveBeenCalled();
  expect(id).toBeDefined();
});

it('refuses when the snapshot no longer carries the requested exact identity', async () => {
  const subject = randomUUID();
  const { id, email } = await seedUser('google', subject);
  mockMirror.mockResolvedValueOnce({
    outcome: 'snapshot',
    snapshot: {
      status: 'active',
      primary_email: email,
      verified_identities: [{ provider: 'email', provider_subject: email }],
      sso_authority: null,
    },
  });
  expect(await callJson(oauthCreate(email, { subject }))).toEqual({ outcome: 'refused' });
  expect(mockSend).not.toHaveBeenCalled();
  expect(id).toBeDefined();
});

it('answers email_in_use for an email signup whose account already exists', async () => {
  const { email } = await seedUser('google', randomUUID());
  expect(await callJson(emailCreate(email))).toEqual({ outcome: 'email_in_use' });
});

it('retries the same admission id after a mirror failure and then answers ready', async () => {
  const input = emailCreate(uniqueEmail());
  mockSend.mockResolvedValueOnce({
    status: 503,
    retryAfterMs: 2_000,
    result: { outcome: 'unavailable' },
  });
  expect(await callJson(input)).toEqual({ outcome: 'retry' });
  users.push(input.admissionId);
  expect(await callJson(input)).toEqual({
    outcome: 'ready',
    accountId: input.admissionId,
  });
});

it('resumes a concurrent admission that commits after the first lookup', async () => {
  const input = emailCreate(uniqueEmail());
  // The admission commits during the SSO precheck, after the route's first admission lookup.
  ssoPolicy.mockImplementationOnce(async () => {
    users.push(input.admissionId);
    const createdAt = new Date().toISOString();
    // Commit user and auth-provider atomically (matching createOrUpdateUser's transaction)
    // so parallel preflight reads cannot observe a half-written user row without its method.
    await db.transaction(async tx => {
      await tx.insert(kilocode_users).values(
        defineTestUserInsert({
          id: input.admissionId,
          google_user_email: input.email,
          created_at: createdAt,
        })
      );
      await tx.insert(user_auth_provider).values({
        provider: 'email',
        provider_account_id: input.email,
        kilo_user_id: input.admissionId,
        email: input.email,
        avatar_url: '',
        created_at: createdAt,
      });
    });
    return { status: 'not_required', domain: 'example.com' };
  });
  expect(await callJson(input)).toEqual({ outcome: 'ready', accountId: input.admissionId });
});

it('refuses a reused admission id for a different identity', async () => {
  const admissionId = randomUUID();
  const first = oauthCreate(uniqueEmail('gmail.com'), { admissionId });
  expect(await callJson(first)).toEqual({ outcome: 'ready', accountId: admissionId });
  users.push(admissionId);
  expect(await callJson(oauthCreate(uniqueEmail('gmail.com'), { admissionId }))).toEqual({
    outcome: 'refused',
  });
});

it('refuses an OAuth admission retry for the same subject but a different mailbox', async () => {
  const admissionId = randomUUID();
  const subject = randomUUID();
  const first = oauthCreate(uniqueEmail('gmail.com'), { admissionId, subject });
  expect(await callJson(first)).toEqual({ outcome: 'ready', accountId: admissionId });
  users.push(admissionId);
  expect(await callJson(oauthCreate(uniqueEmail('gmail.com'), { admissionId, subject }))).toEqual({
    outcome: 'refused',
  });
});

it('refuses an OAuth admission retry for a method linked later without a UTS proof', async () => {
  const admissionId = randomUUID();
  const first = oauthCreate(uniqueEmail('gmail.com'), { admissionId });
  expect(await callJson(first)).toEqual({ outcome: 'ready', accountId: admissionId });
  users.push(admissionId);
  const later = randomUUID();
  await db.insert(user_auth_provider).values({
    provider: 'google',
    provider_account_id: later,
    kilo_user_id: admissionId,
    email: first.email,
    avatar_url: '',
  });
  expect(await callJson(oauthCreate(first.email, { admissionId, subject: later }))).toEqual({
    outcome: 'refused',
  });
});

it('refuses an OAuth admission retry for a later link carrying a valid proof', async () => {
  const admissionId = randomUUID();
  const first = oauthCreate(uniqueEmail('gmail.com'), { admissionId });
  expect(await callJson(first)).toEqual({ outcome: 'ready', accountId: admissionId });
  users.push(admissionId);
  const later = randomUUID();
  await db.insert(user_auth_provider).values({
    provider: 'google',
    provider_account_id: later,
    kilo_user_id: admissionId,
    email: first.email,
    avatar_url: '',
    uts_import_proof: {
      provider: 'google',
      providerAccountId: later,
      subject: later,
      issuer: 'https://accounts.google.com',
      clientId: 'nextauth-web',
      verifiedEmail: first.email,
      googleHostedDomain: null,
      observedAt: new Date().toISOString(),
      sourceEnvironment: 'production',
    },
  });
  expect(await callJson(oauthCreate(first.email, { admissionId, subject: later }))).toEqual({
    outcome: 'refused',
  });
});

it('refuses an Anaconda admission retry after a later method is linked', async () => {
  continuityContext.mockReturnValue(productionContext());
  admission.mockResolvedValue({ ok: true, deployment: production });
  const admissionId = randomUUID();
  const first = oauthCreate(uniqueEmail('gmail.com'), {
    admissionId,
    provider: 'anaconda',
    clientId: 'anaconda-uts',
  });
  expect(await callJson(first)).toEqual({ outcome: 'ready', accountId: admissionId });
  users.push(admissionId);
  const later = randomUUID();
  await db.insert(user_auth_provider).values({
    provider: 'anaconda',
    provider_account_id: later,
    kilo_user_id: admissionId,
    email: first.email,
    avatar_url: '',
  });
  expect(await callJson({ ...first, subject: later })).toEqual({ outcome: 'refused' });
});

it('resumes an admission after a legacy callback refreshes the original method proof', async () => {
  const admissionId = randomUUID();
  const first = oauthCreate(uniqueEmail('gmail.com'), { admissionId });
  expect(await callJson(first)).toEqual({ outcome: 'ready', accountId: admissionId });
  users.push(admissionId);
  // persistAcceptedProof keeps the row and its created_at, replacing only the observation.
  await db
    .update(user_auth_provider)
    .set({
      uts_import_proof: {
        provider: 'google',
        providerAccountId: first.subject,
        subject: first.subject,
        issuer: 'https://accounts.google.com',
        clientId: 'callback-client',
        verifiedEmail: first.email,
        googleHostedDomain: null,
        observedAt: new Date().toISOString(),
        sourceEnvironment: 'production',
      },
    })
    .where(
      and(
        eq(user_auth_provider.kilo_user_id, admissionId),
        eq(user_auth_provider.provider, 'google'),
        eq(user_auth_provider.provider_account_id, first.subject)
      )
    );
  expect(await callJson(first)).toEqual({ outcome: 'ready', accountId: admissionId });
});

it('resumes an email admission after an unrelated method is linked', async () => {
  const input = emailCreate(uniqueEmail());
  expect(await callJson(input)).toEqual({ outcome: 'ready', accountId: input.admissionId });
  users.push(input.admissionId);
  await db.insert(user_auth_provider).values({
    provider: 'google',
    provider_account_id: randomUUID(),
    kilo_user_id: input.admissionId,
    email: input.email,
    avatar_url: '',
  });
  expect(await callJson(input)).toEqual({ outcome: 'ready', accountId: input.admissionId });
});

it('resumes an Anaconda admission after an unrelated method is linked', async () => {
  continuityContext.mockReturnValue(productionContext());
  admission.mockResolvedValue({ ok: true, deployment: production });
  const input = oauthCreate(uniqueEmail('gmail.com'), {
    admissionId: randomUUID(),
    provider: 'anaconda',
    clientId: 'anaconda-uts',
  });
  expect(await callJson(input)).toEqual({ outcome: 'ready', accountId: input.admissionId });
  users.push(input.admissionId);
  await db.insert(user_auth_provider).values({
    provider: 'google',
    provider_account_id: randomUUID(),
    kilo_user_id: input.admissionId,
    email: input.email,
    avatar_url: '',
  });
  expect(await callJson(input)).toEqual({ outcome: 'ready', accountId: input.admissionId });
});

it('keeps email_in_use for an existing email under a fresh admission id', async () => {
  const { email } = await seedUser('google', randomUUID());
  expect(await callJson(emailCreate(email, { admissionId: randomUUID() }))).toEqual({
    outcome: 'email_in_use',
  });
});

it('starts signup planning during preflight without letting its failure outrank SSO refusal', async () => {
  const planning = Promise.withResolvers<never>();
  void planning.promise.catch(() => undefined);
  const policy = Promise.withResolvers<SsoDomainAuthority>();
  const started = Promise.withResolvers<void>();
  jest.mocked(planSignupImport).mockReturnValueOnce(planning.promise);
  ssoPolicy.mockImplementationOnce(() => {
    started.resolve();
    return policy.promise;
  });
  const result = callJson(oauthCreate(uniqueEmail()));
  await started.promise;
  try {
    expect(planSignupImport).toHaveBeenCalledTimes(1);
    expect(mockCreateStripeCustomer).not.toHaveBeenCalled();
  } finally {
    planning.reject(new Error('planning unavailable'));
    policy.resolve({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: randomUUID(),
      workosOrganizationId: null,
    });
  }
  await expect(result).resolves.toEqual({ outcome: 'sso_required' });
  expect(mockCreateStripeCustomer).not.toHaveBeenCalled();
});

it('preloads an existing account mirror during the fallback SSO check without delivering it', async () => {
  const subject = randomUUID();
  const { id } = await seedUser('google', subject);
  // Both SQL and JavaScript strip spaces, but only the JS delivered-address
  // normalization strips the tab, so settlement needs the canonical resolver.
  const mailbox = uniqueEmail();
  await db
    .update(kilocode_users)
    .set({ google_user_email: `${mailbox}\t` })
    .where(eq(kilocode_users.id, id));
  const entered = Promise.withResolvers<void>();
  const policy = Promise.withResolvers<SsoDomainAuthority>();
  ssoPolicy
    .mockResolvedValueOnce({ status: 'not_required', domain: 'example.com' })
    .mockImplementationOnce(() => {
      entered.resolve();
      return policy.promise;
    });
  mockMirror.mockRejectedValueOnce(new Error('mirror unavailable'));

  const result = callJson(oauthCreate(mailbox, { subject }));
  await entered.promise;
  try {
    expect(mockMirror).toHaveBeenCalledWith(id);
    expect(mockSend).not.toHaveBeenCalled();
  } finally {
    policy.resolve({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: randomUUID(),
      workosOrganizationId: null,
    });
  }
  await expect(result).resolves.toEqual({ outcome: 'sso_required' });
  expect(mockSend).not.toHaveBeenCalled();
});

it('refuses a signup into a domain whose organization requires SSO', async () => {
  const id = randomUUID();
  const domain = `${id}.example.test`;
  organizationIds.push(id);
  await db.insert(organizations).values({ id, name: 'SSO Fixture', require_seats: false });
  await db.insert(organization_sso_domains).values({ organization_id: id, domain });
  expect(await callJson(oauthCreate(`member@${domain}`))).toEqual({ outcome: 'sso_required' });
  expect(mockSend).not.toHaveBeenCalled();
  expect(
    await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.google_user_email, `member@${domain}`),
    })
  ).toBeUndefined();
});

it('rolls back when the domain SSO policy becomes required inside the signup transaction', async () => {
  const email = uniqueEmail('gmail.com');
  ssoPolicy
    .mockResolvedValueOnce({ status: 'not_required', domain: 'gmail.com' })
    .mockResolvedValueOnce({
      status: 'required',
      domain: 'gmail.com',
      sourceOrganizationId: randomUUID(),
      workosOrganizationId: null,
    });
  const deletion = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  mockDeleteStripeCustomer.mockImplementationOnce(() => {
    started.resolve();
    return deletion.promise;
  });
  let settled = false;
  const response = callJson(oauthCreate(email)).then(result => {
    settled = true;
    return result;
  });
  await started.promise;
  try {
    // While the delete gate stays held, drain macrotasks: a missing await would settle here.
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(settled).toBe(false);
  } finally {
    deletion.resolve();
  }
  expect(await response).toEqual({ outcome: 'sso_required' });
  expect(
    await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.google_user_email, email) })
  ).toBeUndefined();
  expect(mockDeleteStripeCustomer).toHaveBeenCalledTimes(1);
  expect(mockSend).not.toHaveBeenCalled();
});

it.each(['blacklist', 'blocked TLD'] as const)('refuses a signup from a %s address', async gate => {
  const email = uniqueEmail(gate === 'blocked TLD' ? `${randomUUID()}.shop` : 'example.test');
  const domain = email.slice(email.lastIndexOf('@') + 1);
  if (gate === 'blacklist') await db.insert(blacklisted_domains).values({ domain });
  clearEmailBlacklistCache();
  try {
    expect(await callJson(oauthCreate(email))).toEqual({ outcome: 'refused' });
    expect(mockSend).not.toHaveBeenCalled();
  } finally {
    if (gate === 'blacklist')
      await db.delete(blacklisted_domains).where(eq(blacklisted_domains.domain, domain));
    clearEmailBlacklistCache();
  }
});

it('refuses an email signup address carrying a plus alias', async () => {
  expect(await callJson(emailCreate(`person+tag@${randomUUID()}.example.com`))).toEqual({
    outcome: 'invalid_email',
  });
  expect(mockSend).not.toHaveBeenCalled();
});

it('answers email_signup_disabled for a new address when email signups are off', async () => {
  process.env.EMAIL_SIGNUPS_ENABLED = 'false';
  expect(await callJson(emailCreate(uniqueEmail()))).toEqual({
    outcome: 'email_signup_disabled',
  });
  expect(mockSend).not.toHaveBeenCalled();
});

it('maps Bouncer rate limiting and step-up without creating an account', async () => {
  jest.mocked(signupDecide).mockResolvedValueOnce({
    enforced: true,
    code: 'signup_rate_limited',
    retryAfterMs: 1_000,
    flags: [],
  });
  expect(await callJson(oauthCreate(uniqueEmail('gmail.com')))).toEqual({
    outcome: 'rate_limited',
  });
  jest.mocked(signupDecide).mockResolvedValueOnce({
    enforced: true,
    code: 'signup_step_up',
    methods: ['google', 'apple'],
    flags: [],
  });
  expect(await callJson(oauthCreate(uniqueEmail('gmail.com')))).toEqual({
    outcome: 'step_up',
    methods: ['google', 'apple'],
  });
  expect(mockSend).not.toHaveBeenCalled();
});

it('retries when Bouncer cannot answer', async () => {
  jest.mocked(signupDecide).mockResolvedValueOnce(null);
  expect(await callJson(oauthCreate(uniqueEmail('gmail.com')))).toEqual({ outcome: 'retry' });
  expect(mockSend).not.toHaveBeenCalled();
});

it('retries, never refuses, when the signup deletion fence cannot be evaluated', async () => {
  // The signup write's precomputed HMAC: its credential could not be read.
  jest.mocked(precomputeDeletionEmailHmac).mockResolvedValueOnce({
    ok: false,
    verdict: 'unavailable',
  });
  const input = oauthCreate(uniqueEmail('gmail.com'));
  expect(await callJson(input)).toEqual({ outcome: 'retry' });
  expect(
    await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.google_user_email, input.email),
      columns: { id: true },
    })
  ).toBeUndefined();
  expect(mockDeleteStripeCustomer).toHaveBeenCalledTimes(1);
  expect(mockSend).not.toHaveBeenCalled();
});

it('forwards the browser address and JA4 to Bouncer signup admission', async () => {
  const response = await callJson(
    oauthCreate(uniqueEmail('gmail.com'), {
      ja4: 't13d1516h2_8daaf6152771_02713d6af862',
    })
  );
  expect(response).toEqual({ outcome: 'ready', accountId: expect.any(String) });
  users.push(response.accountId);
  expect(signupDecide).toHaveBeenCalledWith(
    expect.objectContaining({
      ip: '203.0.113.41',
      ja4: 't13d1516h2_8daaf6152771_02713d6af862',
      method: 'google',
    })
  );
});

it('retries and leaves the created account for its admission retry when the mirror is unavailable', async () => {
  const email = uniqueEmail('gmail.com');
  const admissionId = randomUUID();
  mockSend.mockResolvedValueOnce({
    status: 503,
    retryAfterMs: 2_000,
    result: { outcome: 'unavailable' },
  });
  expect(await callJson(oauthCreate(email, { admissionId }))).toEqual({ outcome: 'retry' });
  expect(
    await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, admissionId),
      columns: { id: true },
    })
  ).toEqual({ id: admissionId });
  users.push(admissionId);
});

it('keeps the email and account id out of every log on the transactional collision path', async () => {
  const info = jest.spyOn(console, 'info').mockImplementation(() => {});
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const email = `race.${randomUUID()}@gmail.com`;
    const normalized = normalizeEmail(email);
    let racingId: string | undefined;
    // Bouncer runs inside createOrUpdateUser, after the route's collision pre-check: the
    // competing primary commits where only the transaction's dedup can see it.
    jest.mocked(signupDecide).mockImplementationOnce(async () => {
      racingId = randomUUID();
      users.push(racingId);
      await db.insert(kilocode_users).values(
        defineTestUserInsert({
          id: racingId,
          google_user_email: normalized,
          normalized_email: normalized,
        })
      );
      return { enforced: false, flags: [] };
    });
    expect(await callJson(emailCreate(email))).toEqual({ outcome: 'email_in_use' });
    expect(racingId).toBeDefined();
    const serialized = JSON.stringify([
      ...info.mock.calls,
      ...warn.mock.calls,
      ...error.mock.calls,
    ]);
    expect(warn).toHaveBeenCalled();
    expect(serialized).not.toContain(email);
    expect(serialized).not.toContain(normalized);
    expect(serialized).not.toContain(racingId);
  } finally {
    info.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  }
});

it('captures structured safe details for a preflight rejection without leaking request PII', async () => {
  const email = uniqueEmail('gmail.com');
  const admissionId = randomUUID();
  const message = `upstream failure for ${email} admission ${admissionId} secret-token`;
  const failure = Object.assign(new Error(message), {
    name: 'UpstreamError',
    status: 502,
    cause: { code: 'provider_unavailable' },
  });
  ssoPolicy.mockRejectedValueOnce(failure);
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = await call(oauthCreate(email, { admissionId }));
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ outcome: 'retry' });

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(String(errorSpy.mock.calls[0]?.[0]));
    const details = { name: 'UpstreamError', status: 502, code: 'provider_unavailable' };
    expect(logged).toEqual({
      event: 'uts.sign_in_create.error',
      provider: 'google',
      error: details,
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const [capturedError, options] = mockCaptureException.mock.calls[0] as [
      Error,
      { tags: Record<string, string>; extra: { error: typeof details } },
    ];
    expect(capturedError).toBeInstanceOf(Error);
    expect(capturedError.message).toBe('UTS sign-in create failed');
    expect(options).toEqual({
      tags: { operation: 'uts_sign_in_create', provider: 'google' },
      extra: { error: details },
    });

    const serialized = JSON.stringify({
      logged,
      errorMessage: capturedError.message,
      options,
    });
    expect(serialized).not.toContain(email);
    expect(serialized).not.toContain(admissionId);
    expect(serialized).not.toContain(message);
    expect(serialized).not.toContain('secret-token');
  } finally {
    errorSpy.mockRestore();
  }
});

it('captures safe fallback details for a planning rejection with unsafe name and code', async () => {
  const email = uniqueEmail('gmail.com');
  const admissionId = randomUUID();
  const message = `planning failed for ${email} admission ${admissionId}`;
  const failure = Object.assign(new Error(message), {
    name: `unsafe name ${email}`,
    status: 502.5,
    code: `bad code ${admissionId}`,
  });
  jest.mocked(planSignupImport).mockRejectedValueOnce(failure);
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = await call(oauthCreate(email, { admissionId }));
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ outcome: 'retry' });

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(String(errorSpy.mock.calls[0]?.[0]));
    const details = { name: 'Error' };
    expect(logged).toEqual({
      event: 'uts.sign_in_create.error',
      provider: 'google',
      error: details,
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const [capturedError, options] = mockCaptureException.mock.calls[0] as [
      Error,
      { tags: Record<string, string>; extra: { error: typeof details } },
    ];
    expect(capturedError).toBeInstanceOf(Error);
    expect(capturedError.message).toBe('UTS sign-in create failed');
    expect(options).toEqual({
      tags: { operation: 'uts_sign_in_create', provider: 'google' },
      extra: { error: details },
    });

    const serialized = JSON.stringify({
      logged,
      errorMessage: capturedError.message,
      options,
    });
    expect(serialized).not.toContain(email);
    expect(serialized).not.toContain(admissionId);
    expect(serialized).not.toContain(message);
    expect(serialized).not.toContain('unsafe name');
    expect(serialized).not.toContain('bad code');
    expect(serialized).not.toContain('502.5');
  } finally {
    errorSpy.mockRestore();
  }
});

it('checks STS scope, deployment, and request shape', async () => {
  admission.mockResolvedValueOnce({
    ok: false,
    response: new Response(null, { status: 403 }),
  });
  expect((await call(oauthCreate(uniqueEmail('gmail.com')))).status).toBe(403);

  const env = jest.replaceProperty(process, 'env', { ...process.env, VERCEL_ENV: 'preview' });
  try {
    expect((await call(oauthCreate(uniqueEmail('gmail.com')))).status).toBe(404);
  } finally {
    env.restore();
  }
  const malformed = await call({ provider: 'google' });
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toEqual({ error: 'invalid_request' });
  expect(mockSend).not.toHaveBeenCalled();
});

it('forwards clientIp as x-vercel-forwarded-for so production sign-ups resolve signup_ip', async () => {
  const originalEnv = process.env.NODE_ENV;
  (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
  try {
    const email = uniqueEmail('gmail.com');
    const body = oauthCreate(email);
    const result = await callJson(body);
    expect(result).toMatchObject({ outcome: 'ready' });
    const [created] = await db
      .select({ signup_ip: kilocode_users.signup_ip })
      .from(kilocode_users)
      .where(eq(kilocode_users.google_user_email, email));
    expect(created?.signup_ip).toBe(body.clientIp);
  } finally {
    (process.env as Record<string, string | undefined>).NODE_ENV = originalEnv;
  }
});
