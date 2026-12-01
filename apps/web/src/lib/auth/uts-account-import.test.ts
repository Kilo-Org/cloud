import { randomUUID } from 'node:crypto';
import type { Account } from 'next-auth';
import { eq } from 'drizzle-orm';
import {
  kilocode_users,
  user_auth_provider,
  uts_account_import_outbox,
  uts_auth_import_handoffs,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  observeUtsAuthMethod,
  recordAcceptedUtsAccountImport,
  scheduleUtsAuthObservation,
  verifiedGitHubPrimary,
} from './uts-account-import';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  GOOGLE_CLIENT_ID: 'local-google-registration',
  GITLAB_CLIENT_ID: 'local-gitlab-registration',
  DISCORD_OAUTH_CLIENT_ID: 'local-discord-registration',
}));

const mailbox = 'method+exact@example.test';
const secondary = 'method@example.test';
const primary = { email: mailbox, primary: true, verified: true };
const github = {
  provider: 'github',
  provider_account_id: '42',
  google_user_email: mailbox,
} as const;
const githubAccount = { provider: 'github', providerAccountId: '42', type: 'oauth' } as const;
const githubProfile = { id: 42, email: mailbox };
const receivedAt = '2026-01-01T00:00:00.000Z';

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: 'development',
    VERCEL_TARGET_ENV: 'development',
    VERCEL: undefined,
    UTS_ACCOUNT_IMPORT_LAZY: undefined,
    UTS_ACCOUNT_IMPORT_RECORD_PROOF: 'on',
    UTS_ACCOUNT_IMPORT_SCRUB: 'on',
  });
});

afterEach(() => jest.restoreAllMocks());

it('requires primary and verified on the same GitHub address entry', () => {
  expect(verifiedGitHubPrimary([primary])).toBe(mailbox);
  expect(
    verifiedGitHubPrimary([
      { ...primary, verified: false },
      { email: secondary, primary: false, verified: true },
    ])
  ).toBeNull();
  expect(verifiedGitHubPrimary([{ ...primary, primary: false }])).toBeNull();
  expect(verifiedGitHubPrimary([primary, { ...primary, email: secondary }])).toBeNull();
  expect(verifiedGitHubPrimary([{ ...primary, verified: 'true' }])).toBeNull();
});

it('records the authenticated GitHub subject and exact mailbox, never the token', async () => {
  const account = {
    ...githubAccount,
    access_token: 'synthetic-access',
    refresh_token: 'synthetic-refresh',
  };
  const proof = await observeUtsAuthMethod(
    github,
    account,
    githubProfile,
    async () => [primary],
    receivedAt
  );
  expect(proof).toEqual({
    provider: 'github',
    providerAccountId: '42',
    subject: '42',
    issuer: 'https://github.com/login/oauth',
    clientId: expect.any(String),
    verifiedEmail: mailbox,
    observedAt: expect.any(String),
  });
  await expect(
    observeUtsAuthMethod(
      github,
      account,
      { ...githubProfile, email: secondary },
      async () => [primary],
      receivedAt
    )
  ).resolves.toMatchObject({ verifiedEmail: mailbox });
  await expect(
    observeUtsAuthMethod(github, account, { id: 99 }, async () => [primary], receivedAt)
  ).resolves.toEqual({ observedAt: expect.any(String) });
});

it.each([
  [
    'google',
    {
      sub: '9',
      iss: 'https://accounts.google.com',
      email: mailbox,
      hd: 'example.test',
      email_verified: true,
    },
    mailbox,
    'example.test',
  ],
  [
    'google',
    {
      sub: '9',
      iss: 'https://accounts.google.com',
      email: mailbox,
      hd: '@@personal@@',
      email_verified: true,
    },
    mailbox,
    null,
  ],
  [
    'google',
    { sub: '9', iss: 'https://accounts.google.com', email: mailbox, email_verified: 'false' },
    null,
    null,
  ],
  ['discord', { id: '9', email: mailbox, verified: true }, mailbox, undefined],
  ['discord', { id: '9', email: mailbox, verified: false }, null, undefined],
  ['gitlab', { id: 9, email: mailbox, email_verified: true }, null, undefined],
] as const)(
  'requires provider-specific mailbox evidence for %s',
  async (provider, profile, email, hd) => {
    const method = { provider, provider_account_id: '9' };
    const account: Account = { provider, providerAccountId: '9', type: 'oauth' };
    const unused = jest.fn(async () => undefined);
    const proof = await observeUtsAuthMethod(method, account, profile, unused, receivedAt);
    expect(proof).toMatchObject({
      verifiedEmail: email,
      ...(hd !== undefined ? { googleHostedDomain: hd } : {}),
    });
    expect(unused).not.toHaveBeenCalled();
  }
);

it('does not attest a Google mailbox from another OIDC issuer', async () => {
  const account: Account = { provider: 'google', providerAccountId: '9', type: 'oauth' };
  const result = await observeUtsAuthMethod(
    { provider: 'google', provider_account_id: '9' },
    account,
    { sub: '9', iss: 'https://different.example.test', email: mailbox, email_verified: true },
    async () => undefined,
    receivedAt
  );
  expect(result).toEqual({ observedAt: expect.any(String) });
});

it('does not fetch provider proof or run accepted work when the flags are absent', async () => {
  delete process.env.UTS_ACCOUNT_IMPORT_RECORD_PROOF;
  const read = jest.fn(async () => [primary]);
  const observation = jest.fn(async () => undefined);
  await expect(
    observeUtsAuthMethod(github, githubAccount, githubProfile, read, receivedAt)
  ).resolves.toBeUndefined();
  await recordAcceptedUtsAccountImport('unused-user', github, observation);
  expect(read).not.toHaveBeenCalled();
  expect(observation).not.toHaveBeenCalled();
});

it('persists only on the exact owner and method, clears stale mailbox proof and refuses older assertions', async () => {
  const user = await insertTestUser();
  const oldSubject = randomUUID();
  const newSubject = randomUUID();
  const method = { ...github, provider_account_id: oldSubject };
  const old = {
    provider: 'github',
    providerAccountId: oldSubject,
    issuer: 'https://github.com/login/oauth',
    clientId: 'local-github-registration',
    subject: oldSubject,
    observedAt: new Date(Date.now() - 60_000).toISOString(),
    verifiedEmail: mailbox,
  } as const;
  const siblingProof = { ...old, providerAccountId: newSubject, subject: newSubject };
  await db.insert(user_auth_provider).values(
    [oldSubject, newSubject].map(subject => ({
      kilo_user_id: user.id,
      provider: 'github' as const,
      provider_account_id: subject,
      email: mailbox,
      avatar_url: '',
      uts_import_proof: subject === newSubject ? siblingProof : null,
    }))
  );
  const readProof = async () =>
    (
      await db.query.user_auth_provider.findFirst({
        where: eq(user_auth_provider.provider_account_id, oldSubject),
        columns: { uts_import_proof: true },
      })
    )?.uts_import_proof;
  try {
    await recordAcceptedUtsAccountImport('wrong-owner', method, old);
    expect(await readProof()).toBeNull();
    await recordAcceptedUtsAccountImport(user.id, method, old);
    expect(await readProof()).toEqual(old);
    const newer = { ...old, observedAt: new Date().toISOString(), verifiedEmail: secondary };
    await recordAcceptedUtsAccountImport(user.id, method, newer);
    expect(await readProof()).toEqual({ ...newer, verifiedEmail: null });
    await recordAcceptedUtsAccountImport(user.id, method, old);
    expect(await readProof()).toEqual({ ...newer, verifiedEmail: null });
    const sibling = await db.query.user_auth_provider.findFirst({
      where: eq(user_auth_provider.provider_account_id, newSubject),
      columns: { uts_import_proof: true },
    });
    expect(sibling?.uts_import_proof).toEqual(siblingProof);
  } finally {
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it('enqueues without reading OAuth proof only when the scrub gate is on', async () => {
  delete process.env.UTS_ACCOUNT_IMPORT_RECORD_PROOF;
  process.env.UTS_ACCOUNT_IMPORT_LAZY = 'on';
  const user = await insertTestUser();
  const observation = jest.fn(async () => ({ observedAt: new Date().toISOString() }));
  const readQueue = () =>
    db.query.uts_account_import_outbox.findFirst({
      where: eq(uts_account_import_outbox.user_id, user.id),
    });
  try {
    delete process.env.UTS_ACCOUNT_IMPORT_SCRUB;
    await recordAcceptedUtsAccountImport(user.id, github, observation);
    expect(await readQueue()).toBeUndefined();
    process.env.UTS_ACCOUNT_IMPORT_SCRUB = 'on';
    await recordAcceptedUtsAccountImport(user.id, github, observation);
    expect(observation).not.toHaveBeenCalled();
    expect(await readQueue()).toMatchObject({ status: 'pending' });
  } finally {
    await db
      .delete(uts_account_import_outbox)
      .where(eq(uts_account_import_outbox.user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it('joins an accepted sign-in with a later provider observation before enqueueing', async () => {
  process.env.UTS_ACCOUNT_IMPORT_LAZY = 'on';
  const user = await insertTestUser({ google_user_email: mailbox });
  const id = randomUUID();
  await db.insert(user_auth_provider).values({
    kilo_user_id: user.id,
    provider: 'github',
    provider_account_id: '42',
    email: mailbox,
    avatar_url: '',
  });
  const queued = () =>
    db.query.uts_account_import_outbox.findFirst({
      where: eq(uts_account_import_outbox.user_id, user.id),
    });
  try {
    await recordAcceptedUtsAccountImport(user.id, github, id);
    expect(await queued()).toBeUndefined();
    await scheduleUtsAuthObservation(id, user.id, () =>
      observeUtsAuthMethod(github, githubAccount, githubProfile, async () => [primary], receivedAt)
    );
    expect(await queued()).toMatchObject({ status: 'pending' });
    expect(
      await db.query.user_auth_provider.findFirst({
        where: eq(user_auth_provider.kilo_user_id, user.id),
      })
    ).toMatchObject({ uts_import_proof: { verifiedEmail: mailbox, observedAt: receivedAt } });
    expect(
      await db.query.uts_auth_import_handoffs.findFirst({
        where: eq(uts_auth_import_handoffs.id, id),
      })
    ).toBeUndefined();
  } finally {
    await db.delete(uts_auth_import_handoffs).where(eq(uts_auth_import_handoffs.id, id));
    await db
      .delete(uts_account_import_outbox)
      .where(eq(uts_account_import_outbox.user_id, user.id));
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});
