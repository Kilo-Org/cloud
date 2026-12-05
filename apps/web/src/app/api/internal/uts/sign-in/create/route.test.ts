import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import {
  blacklisted_domains,
  kilocode_users,
  organizations,
  user_auth_provider,
} from '@kilocode/db/schema';
import type { AccountImportDelivery, WebMirrorImportRequest } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { defineTestUserInsert } from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearEmailBlacklistCache } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { signupDecide } from '@kilocode/web-shared/lib/bouncer/client';
import { verifyServiceToken } from '@/lib/internal-api-auth';
import { clearUtsCopyFixtures } from '@/tests/helpers/uts-copy-fixtures';
import type * as AccountSnapshotModule from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { POST } from './route';

jest.mock('@/lib/internal-api-auth', () => ({
  webStsDeployment: () => ({ environment: 'development', origin: 'http://localhost:3000' }),
  verifyServiceToken: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/bouncer/client', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/bouncer/client'),
  signupDecide: jest.fn(),
}));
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
  }),
}));
jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  createStripeCustomer: async () => ({ id: `cus_${randomUUID()}` }),
  deleteStripeCustomer: async () => {},
}));

const users: string[] = [];
const organizationIds: string[] = [];
const initialSwitch = process.env.UTS_WEB_ACCOUNT_COPY;
const initialBrowser = process.env.UTS_BROWSER_SESSIONS;
const initialEmailSignups = process.env.EMAIL_SIGNUPS_ENABLED;
const grant = { workload: 'uts', caller: 'uts', scope: 'web:uts-sign-in.create' };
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
    clientIp: '203.0.113.41',
    ...overrides,
  };
}

function uniqueEmail(domain = 'example.com') {
  return `${randomUUID()}@${domain}`;
}

beforeEach(() => {
  process.env.UTS_WEB_ACCOUNT_COPY = 'on';
  process.env.EMAIL_SIGNUPS_ENABLED = 'true';
  jest.mocked(verifyServiceToken).mockResolvedValue({ ok: true, grant });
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
  jest.mocked(signupDecide).mockReset().mockResolvedValue({ enforced: false, flags: [] });
});

afterEach(async () => {
  if (initialSwitch === undefined) delete process.env.UTS_WEB_ACCOUNT_COPY;
  else process.env.UTS_WEB_ACCOUNT_COPY = initialSwitch;
  if (initialBrowser === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = initialBrowser;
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

it('creates an OAuth account, mirrors it, and answers ready', async () => {
  const input = oauthCreate(uniqueEmail('gmail.com'));
  const response = await callJson(input);
  expect(response).toEqual({ outcome: 'ready', accountId: expect.any(String) });
  users.push(response.accountId);
  expect(mockSend).toHaveBeenCalledWith(
    expect.objectContaining({
      app_user_id: response.accountId,
      primary_email: input.email,
      verified_identities: [
        expect.objectContaining({ provider: 'google', provider_subject: input.subject }),
      ],
    })
  );
  expect(
    await db.query.user_auth_provider.findFirst({
      where: eq(user_auth_provider.kilo_user_id, response.accountId),
      columns: { provider: true, hosted_domain: true },
    })
  ).toEqual({ provider: 'google', hosted_domain: '@@personal@@' });
});

it('creates an email account with its verified mailbox identity, and mirrors it', async () => {
  const email = uniqueEmail();
  const response = await callJson({
    provider: 'email',
    email,
    clientIp: '2001:db8::7',
  });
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

it('answers email_in_use for an email signup whose account already exists', async () => {
  const { email } = await seedUser('google', randomUUID());
  expect(await callJson({ provider: 'email', email, clientIp: '203.0.113.41' })).toEqual({
    outcome: 'email_in_use',
  });
});

it('refuses a signup into a domain whose organization requires SSO', async () => {
  const id = randomUUID();
  const domain = `${id}.example.test`;
  organizationIds.push(id);
  await db
    .insert(organizations)
    .values({ id, name: 'SSO Fixture', sso_domain: domain, require_seats: false });
  expect(await callJson(oauthCreate(`member@${domain}`))).toEqual({ outcome: 'sso_required' });
  expect(mockSend).not.toHaveBeenCalled();
  expect(
    await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.google_user_email, `member@${domain}`),
    })
  ).toBeUndefined();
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
  expect(
    await callJson({
      provider: 'email',
      email: `person+tag@${randomUUID()}.example.com`,
      clientIp: '203.0.113.41',
    })
  ).toEqual({ outcome: 'invalid_email' });
  expect(mockSend).not.toHaveBeenCalled();
});

it('answers email_signup_disabled for a new address when email signups are off', async () => {
  process.env.EMAIL_SIGNUPS_ENABLED = 'false';
  expect(
    await callJson({ provider: 'email', email: uniqueEmail(), clientIp: '203.0.113.41' })
  ).toEqual({ outcome: 'email_signup_disabled' });
  expect(mockSend).not.toHaveBeenCalled();
});

it('maps Bouncer rate limiting and step-up without creating an account', async () => {
  jest.mocked(signupDecide).mockResolvedValueOnce({
    enforced: true,
    code: 'signup_rate_limited',
    retryAfterMs: 1_000,
    flags: [],
  });
  expect(await callJson(oauthCreate(uniqueEmail()))).toEqual({ outcome: 'rate_limited' });
  jest.mocked(signupDecide).mockResolvedValueOnce({
    enforced: true,
    code: 'signup_step_up',
    methods: ['google', 'apple'],
    flags: [],
  });
  expect(await callJson(oauthCreate(uniqueEmail()))).toEqual({
    outcome: 'step_up',
    methods: ['google', 'apple'],
  });
  expect(mockSend).not.toHaveBeenCalled();
});

it('retries when Bouncer cannot answer', async () => {
  jest.mocked(signupDecide).mockResolvedValueOnce(null);
  expect(await callJson(oauthCreate(uniqueEmail()))).toEqual({ outcome: 'retry' });
  expect(mockSend).not.toHaveBeenCalled();
});

it('forwards the browser address and JA4 to Bouncer signup admission', async () => {
  await callJson(oauthCreate(uniqueEmail(), { ja4: 't13d1516h2_8daaf6152771_02713d6af862' }));
  expect(signupDecide).toHaveBeenCalledWith(
    expect.objectContaining({
      ip: '203.0.113.41',
      ja4: 't13d1516h2_8daaf6152771_02713d6af862',
      method: 'google',
    })
  );
});

it('retries and leaves the created account for a later resolve when the mirror is unavailable', async () => {
  const email = uniqueEmail('gmail.com');
  mockSend.mockResolvedValueOnce({
    status: 503,
    retryAfterMs: 2_000,
    result: { outcome: 'unavailable' },
  });
  expect(await callJson(oauthCreate(email))).toEqual({ outcome: 'retry' });
  const created = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.google_user_email, email),
    columns: { id: true },
  });
  expect(created).toBeDefined();
  if (created) users.push(created.id);
});

it('requires the STS create scope and the copy switch, and rejects a malformed body', async () => {
  jest.mocked(verifyServiceToken).mockResolvedValueOnce({
    ok: false,
    status: 403,
    error: 'insufficient_scope',
    reason: 'scope',
    response: new Response(null, { status: 403 }),
  });
  expect((await call(oauthCreate(uniqueEmail()))).status).toBe(403);

  delete process.env.UTS_WEB_ACCOUNT_COPY;
  process.env.UTS_BROWSER_SESSIONS = 'off';
  expect((await call(oauthCreate(uniqueEmail()))).status).toBe(404);

  delete process.env.UTS_WEB_ACCOUNT_COPY;
  process.env.UTS_BROWSER_SESSIONS = 'on';
  const malformed = await call({ provider: 'google' });
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toEqual({ error: 'invalid_request' });
  expect(mockSend).not.toHaveBeenCalled();
});
