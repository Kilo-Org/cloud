import { randomUUID } from 'node:crypto';

type Account = {
  type?: string;
  provider: string;
  providerAccountId: string;
  id_token?: string | null;
};
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  user_auth_provider,
  uts_account_import_outbox,
  uts_auth_import_handoffs,
  uts_mailbox_proof_corrections,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { loadUtsAccountSnapshot } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { clearUtsCopyFixtures } from '@/tests/helpers/uts-copy-fixtures';
import { drainUtsAccounts } from '@kilocode/web-shared/lib/uts-bff/account-import-drain';
import { cleanupExpiredPendingAuthLinks } from './pending-link';
import {
  discardUtsAuthHandoff,
  noteUtsAuthMethodReceipt,
  observeUtsAuthMethod,
  recordAcceptedUtsAccountImport,
  scheduleUtsAuthObservation,
  utsAuthMethodReceipt,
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
const receipt = { observedAt: receivedAt };

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: 'development',
    VERCEL_TARGET_ENV: 'development',
    VERCEL: undefined,
    UTS_ACCOUNT_IMPORT_LAZY: undefined,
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
    receipt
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
      receipt
    )
  ).resolves.toMatchObject({ verifiedEmail: mailbox });
  await expect(
    observeUtsAuthMethod(github, account, { id: 99 }, async () => [primary], receipt)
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
    const proof = await observeUtsAuthMethod(method, account, profile, unused, receipt);
    expect(proof).toMatchObject({
      verifiedEmail: email,
      ...(hd !== undefined ? { googleHostedDomain: hd } : {}),
    });
    expect(unused).not.toHaveBeenCalled();
  }
);

it('stamps the Discord client that authenticated the callback', async () => {
  const method = { provider: 'discord', provider_account_id: '9' } as const;
  const account: Account = { provider: 'discord', providerAccountId: '9', type: 'oauth' };
  const profile = { id: '9', email: mailbox, verified: true };
  const unused = async () => undefined;
  await expect(
    observeUtsAuthMethod(method, account, profile, unused, receipt, '1576007028156006440')
  ).resolves.toMatchObject({ issuer: 'https://discord.com', clientId: '1576007028156006440' });
  await expect(
    observeUtsAuthMethod(method, account, profile, unused, receipt)
  ).resolves.toMatchObject({ clientId: 'local-discord-registration' });
});

it('does not attest a Google mailbox from another OIDC issuer', async () => {
  const account: Account = { provider: 'google', providerAccountId: '9', type: 'oauth' };
  const result = await observeUtsAuthMethod(
    { provider: 'google', provider_account_id: '9' },
    account,
    { sub: '9', iss: 'https://different.example.test', email: mailbox, email_verified: true },
    async () => undefined,
    receipt
  );
  expect(result).toEqual({ observedAt: expect.any(String) });
});

it('skips proof and accepted work in previews', async () => {
  process.env.VERCEL_ENV = 'preview';
  const read = jest.fn(async () => [primary]);
  const observation = jest.fn(async () => undefined);
  await expect(
    observeUtsAuthMethod(github, githubAccount, githubProfile, read, receipt)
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
    receiptOrder: '19',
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
    const newer = { ...old, receiptOrder: '20', verifiedEmail: secondary };
    await recordAcceptedUtsAccountImport(user.id, method, newer);
    expect(await readProof()).toEqual({ ...newer, verifiedEmail: null });
    await recordAcceptedUtsAccountImport(user.id, method, old);
    expect(await readProof()).toEqual({ ...newer, verifiedEmail: null });
    await recordAcceptedUtsAccountImport(user.id, method, {
      ...old,
      receiptOrder: newer.receiptOrder,
    });
    expect(await readProof()).toEqual({ ...newer, verifiedEmail: null });
    const sibling = await db.query.user_auth_provider.findFirst({
      where: eq(user_auth_provider.provider_account_id, newSubject),
      columns: { uts_import_proof: true },
    });
    expect(sibling?.uts_import_proof).toEqual(siblingProof);
  } finally {
    await clearUtsCopyFixtures([user.id]);
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it('enqueues only when Web account copy is enabled', async () => {
  Object.assign(process.env, {
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'preview',
    UTS_ACCOUNT_IMPORT_LAZY: 'on',
  });
  const user = await insertTestUser();
  const observation = jest.fn(async () => ({ observedAt: new Date().toISOString() }));
  const readQueue = () =>
    db.query.uts_account_import_outbox.findFirst({
      where: eq(uts_account_import_outbox.user_id, user.id),
    });
  try {
    await recordAcceptedUtsAccountImport(user.id, github, observation);
    expect(observation).not.toHaveBeenCalled();
    expect(await readQueue()).toBeUndefined();
    delete process.env.VERCEL;
    process.env.VERCEL_ENV = 'development';
    process.env.VERCEL_TARGET_ENV = 'development';
    await recordAcceptedUtsAccountImport(user.id, github, observation);
    expect(observation).toHaveBeenCalled();
    expect(await readQueue()).toMatchObject({ status: 'pending' });
  } finally {
    await clearUtsCopyFixtures([user.id]);
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it('enqueues accepted sign-in independently and consumes a later observation after joining', async () => {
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
    expect(await queued()).toMatchObject({ status: 'pending' });
    await scheduleUtsAuthObservation(id, user.id, () =>
      observeUtsAuthMethod(github, githubAccount, githubProfile, async () => [primary], receipt)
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
    await clearUtsCopyFixtures([user.id]);
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it('erases a refused staged observation and fences a provider response which completes afterward', async () => {
  const user = await insertTestUser();
  const staged = randomUUID();
  const inFlight = randomUUID();
  const read = () =>
    observeUtsAuthMethod(github, githubAccount, githubProfile, async () => [primary], receipt);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    await scheduleUtsAuthObservation(staged, user.id, read);
    const pending = scheduleUtsAuthObservation(inFlight, user.id, async () => {
      started.resolve();
      await release.promise;
      return read();
    });
    await started.promise;
    try {
      await discardUtsAuthHandoff(staged);
      await discardUtsAuthHandoff(inFlight);
    } finally {
      release.resolve();
    }
    await pending;
    for (const id of [staged, inFlight]) {
      expect(
        await db.query.uts_auth_import_handoffs.findFirst({
          where: eq(uts_auth_import_handoffs.id, id),
        })
      ).toMatchObject({ cancelled: true, observation: null, settlement: null, user_id: null });
    }
  } finally {
    await db.delete(uts_auth_import_handoffs).where(eq(uts_auth_import_handoffs.id, staged));
    await db.delete(uts_auth_import_handoffs).where(eq(uts_auth_import_handoffs.id, inFlight));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it('does not stage proof for a known ordinarily blocked account', async () => {
  const user = await insertTestUser({ blocked_reason: 'Fixture account access block' });
  const id = randomUUID();
  try {
    await scheduleUtsAuthObservation(id, user.id, () =>
      observeUtsAuthMethod(github, githubAccount, githubProfile, async () => [primary], receipt)
    );
    expect(
      await db.query.uts_auth_import_handoffs.findFirst({
        where: eq(uts_auth_import_handoffs.id, id),
      })
    ).toBeUndefined();
  } finally {
    await db.delete(uts_auth_import_handoffs).where(eq(uts_auth_import_handoffs.id, id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it('keeps proof and accepted settlement available when their joined transaction fails', async () => {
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
  const observe = () =>
    scheduleUtsAuthObservation(id, user.id, () =>
      observeUtsAuthMethod(github, githubAccount, githubProfile, async () => [primary], receipt)
    );
  const getHandoff = () =>
    db.query.uts_auth_import_handoffs.findFirst({ where: eq(uts_auth_import_handoffs.id, id) });
  try {
    await recordAcceptedUtsAccountImport(user.id, github, id);
    await db.execute(
      sql`ALTER TABLE user_auth_provider ADD CONSTRAINT reject_uts_proof_fixture CHECK (uts_import_proof->>'subject' IS DISTINCT FROM '42') NOT VALID`
    );
    try {
      await observe();
      expect(await getHandoff()).toMatchObject({
        observation: { subject: '42' },
        settlement: { userId: user.id },
      });
      expect(
        await db.query.uts_account_import_outbox.findFirst({
          where: eq(uts_account_import_outbox.user_id, user.id),
        })
      ).toMatchObject({ status: 'pending' });
    } finally {
      await db.execute(
        sql`ALTER TABLE user_auth_provider DROP CONSTRAINT reject_uts_proof_fixture`
      );
    }
    await observe();
    expect(await getHandoff()).toBeUndefined();
  } finally {
    await db.delete(uts_auth_import_handoffs).where(eq(uts_auth_import_handoffs.id, id));
    await clearUtsCopyFixtures([user.id]);
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it.each([false, true])(
  'fences an older mailbox proof and records its withdrawal (already imported: %s)',
  async imported => {
    process.env.UTS_ACCOUNT_IMPORT_LAZY = 'on';
    const user = await insertTestUser({ google_user_email: mailbox });
    const account = { ...githubAccount };
    await db.insert(user_auth_provider).values({
      kilo_user_id: user.id,
      provider: 'github',
      provider_account_id: account.providerAccountId,
      email: mailbox,
      avatar_url: '',
      uts_import_proof: {
        provider: 'github',
        providerAccountId: account.providerAccountId,
        subject: account.providerAccountId,
        issuer: 'https://github.com/login/oauth',
        clientId: 'local-github-registration',
        verifiedEmail: mailbox,
        observedAt: new Date(Date.now() - 30000).toISOString(),
      },
    });
    try {
      expect(await loadUtsAccountSnapshot(user.id)).toMatchObject({ outcome: 'snapshot' });
      if (imported) {
        await recordAcceptedUtsAccountImport(user.id, github);
        await db
          .update(uts_account_import_outbox)
          .set({ status: 'completed' })
          .where(eq(uts_account_import_outbox.user_id, user.id));
      }
      const id = noteUtsAuthMethodReceipt(account);
      const current = await utsAuthMethodReceipt(account);
      if (!id || !current) throw Error('Missing primary receipt');
      await recordAcceptedUtsAccountImport(user.id, github, id);
      expect(await loadUtsAccountSnapshot(user.id)).toEqual({
        outcome: 'unsupported_snapshot',
        reason: 'mailbox_proof_pending',
      });
      await db
        .update(uts_auth_import_handoffs)
        .set({ hold_until: sql`now() - interval '1 second'` })
        .where(eq(uts_auth_import_handoffs.id, id));
      expect(await loadUtsAccountSnapshot(user.id)).toMatchObject({
        outcome: 'unverified_primary_email',
      });
      if (imported) {
        await scheduleUtsAuthObservation(id, user.id, () =>
          observeUtsAuthMethod(
            github,
            account,
            githubProfile,
            async () => [{ ...primary, verified: false }],
            current
          )
        );
      } else {
        await db
          .update(uts_auth_import_handoffs)
          .set({ expires_at: sql`now() - interval '1 second'` })
          .where(eq(uts_auth_import_handoffs.id, id));
        await cleanupExpiredPendingAuthLinks();
      }
      const [method] = await db
        .select()
        .from(user_auth_provider)
        .where(eq(user_auth_provider.kilo_user_id, user.id));
      expect(method).toMatchObject({
        provider_account_id: account.providerAccountId,
        uts_import_proof: { observedAt: current.observedAt },
      });
      const correction = await db.query.uts_mailbox_proof_corrections.findFirst({
        where: eq(uts_mailbox_proof_corrections.user_id, user.id),
      });
      expect(correction).toMatchObject({
        provider: 'github',
        provider_account_id: account.providerAccountId,
        expected_verified_email: mailbox,
      });
      // A distinct, verified method would qualify the account without the correction fence.
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'email',
        provider_account_id: mailbox,
        email: mailbox,
        avatar_url: '',
      });
      delete process.env.UTS_ACCOUNT_IMPORT_LAZY;
      expect(await loadUtsAccountSnapshot(user.id)).toEqual({
        outcome: 'unsupported_snapshot',
        reason: 'mailbox_proof_correction_pending',
      });
      if (!imported) {
        const send = jest.fn(async () => {
          throw Error('Correction fence must prevent transport');
        });
        expect(
          await drainUtsAccounts(
            { mode: 'canary', userId: user.id },
            send,
            AbortSignal.timeout(2000)
          )
        ).toMatchObject({ refusals: { mailbox_proof_correction_pending: 1 } });
        expect(send).not.toHaveBeenCalled();
      }
      expect(
        await db.query.uts_account_import_outbox.findFirst({
          where: eq(uts_account_import_outbox.user_id, user.id),
        })
      ).toMatchObject({ status: 'pending' });
      if (!correction) throw Error('Missing exact correction obligation');
      if (imported) {
        await db
          .delete(uts_mailbox_proof_corrections)
          .where(eq(uts_mailbox_proof_corrections.id, correction.id));
      } else {
        await db
          .delete(user_auth_provider)
          .where(
            and(
              eq(user_auth_provider.kilo_user_id, user.id),
              eq(user_auth_provider.provider, 'github')
            )
          );
      }
      expect(
        await db.query.uts_mailbox_proof_corrections.findFirst({
          where: eq(uts_mailbox_proof_corrections.user_id, user.id),
        })
      ).toBeUndefined();
      const source = await loadUtsAccountSnapshot(user.id);
      expect(source.outcome).toBe('snapshot');
      if (imported) {
        expect(source).toMatchObject({
          snapshot: {
            verified_identities: expect.arrayContaining([
              {
                provider: 'github',
                provider_subject: account.providerAccountId,
                verified_email: null,
                linked_at: expect.any(String),
                workos_connection_id: null,
              },
            ]),
          },
        });
      }
    } finally {
      await db
        .delete(uts_auth_import_handoffs)
        .where(eq(uts_auth_import_handoffs.user_id, user.id));
      await clearUtsCopyFixtures([user.id]);
      await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  }
);

it.each([1, 33])(
  'retries accepted expired withdrawals after whole cleanup (receipts: %s)',
  async count => {
    process.env.UTS_ACCOUNT_IMPORT_LAZY = 'on';
    const user = await insertTestUser({ google_user_email: mailbox });
    const method = { provider: 'github', provider_account_id: randomUUID() } as const;
    const oldProof = {
      provider: method.provider,
      providerAccountId: method.provider_account_id,
      subject: method.provider_account_id,
      issuer: 'https://github.com/login/oauth',
      clientId: 'local-github-registration',
      verifiedEmail: mailbox,
      observedAt: new Date(Date.now() - 60_000).toISOString(),
    };
    await db.insert(user_auth_provider).values({
      ...method,
      kilo_user_id: user.id,
      email: mailbox,
      avatar_url: '',
      uts_import_proof: oldProof,
    });
    const expired = new Date(Date.now() - 20_000).toISOString();
    const settlement = {
      userId: user.id,
      method,
      acceptedAt: new Date().toISOString(),
      enqueue: true,
    };
    const ids = Array.from({ length: count }, () => randomUUID());
    const readHandoffs = () =>
      db.select().from(uts_auth_import_handoffs).where(inArray(uts_auth_import_handoffs.id, ids));
    const readCorrections = () =>
      db
        .select()
        .from(uts_mailbox_proof_corrections)
        .where(eq(uts_mailbox_proof_corrections.user_id, user.id));
    try {
      await recordAcceptedUtsAccountImport(user.id, method);
      await db
        .update(uts_account_import_outbox)
        .set({ status: 'completed' })
        .where(eq(uts_account_import_outbox.user_id, user.id));
      await db.insert(uts_auth_import_handoffs).values(
        ids.map((id, index) => ({
          id,
          user_id: user.id,
          receipt_provider: method.provider,
          receipt_method: method.provider_account_id,
          receipt_at: expired,
          receipt_order: String(index + 1),
          observation: oldProof,
          settlement,
          hold_until: expired,
          expires_at: new Date(Date.parse(expired) + index).toISOString(),
        }))
      );
      if (count === 1) {
        await db.execute(
          sql`ALTER TABLE ${uts_mailbox_proof_corrections} ADD CONSTRAINT refuse_expired_correction_fixture CHECK (false) NOT VALID`
        );
        try {
          await cleanupExpiredPendingAuthLinks();
          expect(await readHandoffs()).toMatchObject([
            { id: ids[0], settlement, observation: oldProof, cancelled: false },
          ]);
          expect(await readCorrections()).toHaveLength(0);
          expect(await loadUtsAccountSnapshot(user.id)).toMatchObject({
            reason: 'unverified_primary_email',
          });
        } finally {
          await db.execute(
            sql`ALTER TABLE ${uts_mailbox_proof_corrections} DROP CONSTRAINT refuse_expired_correction_fixture`
          );
        }
      } else {
        await cleanupExpiredPendingAuthLinks();
        expect((await readHandoffs()).filter(row => row.settlement !== null)).toMatchObject([
          { id: ids[32], settlement, observation: oldProof, cancelled: false },
        ]);
      }
      await cleanupExpiredPendingAuthLinks();
      const corrections = await readCorrections();
      expect(corrections).toMatchObject([{ ...method, expected_verified_email: mailbox }]);
      const handoffs = await readHandoffs();
      expect(handoffs).toHaveLength(count);
      expect(
        handoffs.every(row => row.cancelled && row.settlement === null && row.observation === null)
      ).toBe(true);
      await cleanupExpiredPendingAuthLinks();
      expect(await readCorrections()).toEqual(corrections);
      expect(
        await db.query.user_auth_provider.findFirst({
          where: eq(user_auth_provider.kilo_user_id, user.id),
        })
      ).toMatchObject({
        ...method,
        uts_import_proof: { observedAt: expired, receiptOrder: String(count) },
      });
    } finally {
      await db.delete(uts_auth_import_handoffs).where(inArray(uts_auth_import_handoffs.id, ids));
      await clearUtsCopyFixtures([user.id]);
      await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  }
);

it('rotates expired accepted receipts past a subsequently blocked owner without losing evidence', async () => {
  const blocked = await insertTestUser({ google_user_email: `${randomUUID()}@example.test` });
  const eligible = await insertTestUser({ google_user_email: `${randomUUID()}@example.test` });
  const owners = [blocked.id, eligible.id];
  const makeMethod = (userId: string, email: string) => {
    const providerAccountId = randomUUID();
    return {
      provider: 'github' as const,
      provider_account_id: providerAccountId,
      kilo_user_id: userId,
      email,
      avatar_url: '',
      uts_import_proof: {
        provider: 'github',
        providerAccountId,
        subject: providerAccountId,
        issuer: 'https://github.com/login/oauth',
        clientId: 'local-github-registration',
        verifiedEmail: email,
        observedAt: new Date(Date.now() - 60_000).toISOString(),
      },
    };
  };
  const blockedMethod = makeMethod(blocked.id, blocked.google_user_email);
  const eligibleMethod = makeMethod(eligible.id, eligible.google_user_email);
  const ids = Array.from({ length: 33 }, () => randomUUID());
  const receipts = inArray(uts_auth_import_handoffs.id, ids);
  const ownerCorrections = inArray(uts_mailbox_proof_corrections.user_id, owners);
  const readCorrections = () =>
    db.select().from(uts_mailbox_proof_corrections).where(ownerCorrections);
  const readBlockedEvidence = () =>
    db
      .select({
        observation: uts_auth_import_handoffs.observation,
        settlement: uts_auth_import_handoffs.settlement,
        expiresAt: uts_auth_import_handoffs.expires_at,
        receiptAt: uts_auth_import_handoffs.receipt_at,
        holdUntil: uts_auth_import_handoffs.hold_until,
        receiptOrder: uts_auth_import_handoffs.receipt_order,
        cancelled: uts_auth_import_handoffs.cancelled,
      })
      .from(uts_auth_import_handoffs)
      .where(eq(uts_auth_import_handoffs.user_id, blocked.id))
      .orderBy(uts_auth_import_handoffs.id);
  try {
    await db.insert(user_auth_provider).values([blockedMethod, eligibleMethod]);
    const expiry = Date.now() - 20_000;
    const acceptedAt = new Date().toISOString();
    await db.insert(uts_auth_import_handoffs).values(
      ids.map((id, index) => {
        const row = index < 32 ? blockedMethod : eligibleMethod;
        const method = { provider: row.provider, provider_account_id: row.provider_account_id };
        const expiresAt = new Date(expiry + index).toISOString();
        return {
          id,
          user_id: row.kilo_user_id,
          receipt_provider: row.provider,
          receipt_method: row.provider_account_id,
          receipt_at: expiresAt,
          receipt_order: String(index + 1),
          hold_until: expiresAt,
          expires_at: expiresAt,
          observation: row.uts_import_proof,
          settlement: { userId: row.kilo_user_id, method, acceptedAt, enqueue: false },
        };
      })
    );
    const evidence = await readBlockedEvidence();
    expect(evidence).toHaveLength(32);
    await db
      .update(kilocode_users)
      .set({ blocked_at: acceptedAt })
      .where(eq(kilocode_users.id, blocked.id));

    await cleanupExpiredPendingAuthLinks();
    await cleanupExpiredPendingAuthLinks();
    expect(await readCorrections()).toMatchObject([
      {
        user_id: eligible.id,
        provider_account_id: eligibleMethod.provider_account_id,
        expected_verified_email: eligibleMethod.email,
      },
    ]);
    expect(await readBlockedEvidence()).toEqual(evidence);

    await db
      .update(kilocode_users)
      .set({ blocked_at: null })
      .where(eq(kilocode_users.id, blocked.id));
    await cleanupExpiredPendingAuthLinks();
    const corrections = await readCorrections();
    expect(corrections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          user_id: blocked.id,
          provider_account_id: blockedMethod.provider_account_id,
          expected_verified_email: blockedMethod.email,
        }),
      ])
    );
    expect(corrections).toHaveLength(2);
    expect(await readBlockedEvidence()).toHaveLength(0);
  } finally {
    await db.delete(uts_auth_import_handoffs).where(receipts);
    await clearUtsCopyFixtures(owners);
    await db.delete(user_auth_provider).where(inArray(user_auth_provider.kilo_user_id, owners));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, owners));
  }
});

it('prunes expired handoffs while retaining the newest receipt fence per method', async () => {
  const user = await insertTestUser({ google_user_email: `${randomUUID()}@example.test` });
  const method = () => ({ provider: 'github' as const, provider_account_id: randomUUID() });
  const retainedMethod = method();
  const supersededMethod = method();
  const tieMethod = method();
  const settledMethod = method();
  const liveMethod = method();
  const providers = [retainedMethod, supersededMethod, tieMethod, settledMethod, liveMethod];
  const expired = new Date(Date.now() - 60_000).toISOString();
  const older = new Date(Date.now() - 120_000).toISOString();
  const newerExpired = new Date(Date.now() - 30_000).toISOString();
  const future = new Date(Date.now() + 60_000).toISOString();
  const tieIds = [randomUUID(), randomUUID()].sort();
  const tieLow = tieIds[0]!;
  const tieHigh = tieIds[1]!;
  const ids = {
    observation: randomUUID(),
    fenceNew: randomUUID(),
    fenceOld: randomUUID(),
    tieLow,
    tieHigh,
    settledNew: randomUUID(),
    settledOld: randomUUID(),
    liveOld: randomUUID(),
    liveNew: randomUUID(),
    unreceipted: randomUUID(),
    nullBoth: randomUUID(),
    nullMethod: randomUUID(),
  };
  const allIds = Object.values(ids);
  try {
    await db.insert(user_auth_provider).values(
      providers.map(provider => ({
        ...provider,
        kilo_user_id: user.id,
        email: user.google_user_email,
        avatar_url: '',
      }))
    );
    await db.insert(uts_auth_import_handoffs).values([
      {
        id: ids.observation,
        user_id: user.id,
        receipt_provider: retainedMethod.provider,
        receipt_method: retainedMethod.provider_account_id,
        receipt_at: older,
        observation: { observedAt: older },
        expires_at: expired,
      },
      {
        id: ids.fenceNew,
        user_id: user.id,
        receipt_provider: supersededMethod.provider,
        receipt_method: supersededMethod.provider_account_id,
        receipt_at: newerExpired,
        expires_at: expired,
      },
      {
        id: ids.fenceOld,
        user_id: user.id,
        receipt_provider: supersededMethod.provider,
        receipt_method: supersededMethod.provider_account_id,
        receipt_at: older,
        expires_at: expired,
      },
      {
        id: ids.tieLow,
        user_id: user.id,
        receipt_provider: tieMethod.provider,
        receipt_method: tieMethod.provider_account_id,
        receipt_at: older,
        expires_at: expired,
      },
      {
        id: ids.tieHigh,
        user_id: user.id,
        receipt_provider: tieMethod.provider,
        receipt_method: tieMethod.provider_account_id,
        receipt_at: older,
        expires_at: expired,
      },
      {
        id: ids.settledNew,
        user_id: null,
        receipt_provider: settledMethod.provider,
        receipt_method: settledMethod.provider_account_id,
        receipt_at: newerExpired,
        settlement: { marker: 'settled' },
        expires_at: expired,
      },
      {
        id: ids.settledOld,
        user_id: user.id,
        receipt_provider: settledMethod.provider,
        receipt_method: settledMethod.provider_account_id,
        receipt_at: older,
        expires_at: expired,
      },
      {
        id: ids.liveOld,
        user_id: user.id,
        receipt_provider: liveMethod.provider,
        receipt_method: liveMethod.provider_account_id,
        receipt_at: older,
        observation: { observedAt: older },
        expires_at: expired,
      },
      {
        id: ids.liveNew,
        user_id: user.id,
        receipt_provider: liveMethod.provider,
        receipt_method: liveMethod.provider_account_id,
        receipt_at: future,
        observation: { observedAt: future },
        expires_at: future,
      },
      {
        id: ids.unreceipted,
        user_id: user.id,
        expires_at: expired,
      },
      {
        id: ids.nullBoth,
        user_id: user.id,
        receipt_at: older,
        expires_at: expired,
      },
      {
        id: ids.nullMethod,
        user_id: user.id,
        receipt_provider: 'github',
        receipt_at: older,
        expires_at: expired,
      },
    ]);

    await cleanupExpiredPendingAuthLinks();

    const remaining = await db
      .select({
        id: uts_auth_import_handoffs.id,
        observation: uts_auth_import_handoffs.observation,
        settlement: uts_auth_import_handoffs.settlement,
      })
      .from(uts_auth_import_handoffs)
      .where(inArray(uts_auth_import_handoffs.id, allIds));
    const byId = new Map(remaining.map(row => [row.id, row]));

    expect(byId.get(ids.observation)).toMatchObject({ observation: null });
    expect(byId.get(ids.fenceNew)).toBeDefined();
    expect(byId.has(ids.fenceOld)).toBe(false);
    expect(byId.get(ids.tieHigh)).toBeDefined();
    expect(byId.has(ids.tieLow)).toBe(false);
    expect(byId.get(ids.settledNew)).toMatchObject({ settlement: { marker: 'settled' } });
    expect(byId.has(ids.settledOld)).toBe(false);
    expect(byId.get(ids.liveOld)).toMatchObject({ observation: null });
    expect(byId.get(ids.liveNew)).toMatchObject({ observation: { observedAt: future } });
    expect(byId.has(ids.unreceipted)).toBe(false);
    expect(byId.has(ids.nullBoth)).toBe(true);
    expect(byId.has(ids.nullMethod)).toBe(true);
  } finally {
    await db.delete(uts_auth_import_handoffs).where(inArray(uts_auth_import_handoffs.id, allIds));
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});
