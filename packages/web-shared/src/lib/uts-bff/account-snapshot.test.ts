import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organizations,
  passkey_credentials,
  user_auth_provider,
  uts_auth_import_handoffs,
  uts_mailbox_proof_corrections,
} from '@kilocode/db/schema';
import { AccountImportRequestSchema } from '@kilocode/uts-contracts';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  defineTestUserInsert,
  insertTestUser,
  insertTestUserAndGoogleAuth,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { utsAccountOperator } from './account-operator';
import {
  isUtsAccountCanary,
  loadUtsAccountSnapshot,
  loadUtsAccountSnapshots,
  readUtsAccountSnapshotPage,
  readUtsAccountSnapshotsByIds,
  UTS_ACCOUNT_SNAPSHOT_PAGE_SIZE,
} from './account-snapshot';

jest.mock('./account-operator', () => ({
  utsAccountOperator: { readImportContinuity: jest.fn() },
}));

it('only enables the configured user on the production deployment and target', () => {
  const env = {
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
    UTS_ACCOUNT_IMPORT_CANARY_ID: 'owned-fixture',
  };
  expect(isUtsAccountCanary('owned-fixture', env)).toBe(true);
  expect(isUtsAccountCanary('another-user', env)).toBe(false);
  expect(isUtsAccountCanary('owned-fixture', { ...env, VERCEL_ENV: 'preview' })).toBe(false);
  expect(isUtsAccountCanary('owned-fixture', { ...env, VERCEL_TARGET_ENV: 'staging' })).toBe(false);
  expect(
    isUtsAccountCanary('owned-fixture', {
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    })
  ).toBe(false);
});

const pageTransaction = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

it('keysets by the exact app ID and keeps per-account caps, missing IDs and SSO refusal reasons', async () => {
  const [before, atCap, overIdentities, overPasskeys, required, ambiguous, upper] = [
    '00',
    '10',
    '20',
    '30',
    '40',
    '50',
    '60',
  ].map(suffix => `oauth/snapshot-page/${suffix}`);
  const ids = [before, atCap, overIdentities, overPasskeys, required, ambiguous, upper];
  const users = ids.map((id, i) =>
    defineTestUserInsert({
      id,
      google_user_email: `page-${i}@${id === required ? 'sso-required' : id === ambiguous ? 'sso-ambiguous' : 'snapshot-page'}.example.test`,
    })
  );
  const names = [
    'Snapshot required',
    'Snapshot ambiguous 1',
    'Snapshot ambiguous 2',
    'Snapshot deleted claim',
  ];
  try {
    await db.insert(kilocode_users).values(users);
    await db.insert(organizations).values([
      { name: names[0], sso_domain: 'SSO-REQUIRED.example.test' },
      { name: names[1], sso_domain: 'SSO-AMBIGUOUS.example.test' },
      { name: names[2], sso_domain: 'sso-ambiguous.example.test' },
      {
        name: names[3],
        sso_domain: 'snapshot-page.example.test',
        deleted_at: new Date().toISOString(),
      },
    ]);
    await db.insert(user_auth_provider).values([
      ...users.map(user => ({
        kilo_user_id: user.id,
        provider: 'email' as const,
        provider_account_id: user.google_user_email,
        email: user.google_user_email,
        avatar_url: '',
      })),
      ...[atCap, overIdentities].flatMap(id =>
        Array.from({ length: id === atCap ? 31 : 80 }, (_, i) => ({
          kilo_user_id: id,
          provider: 'github' as const,
          provider_account_id: `${id}/${i}`,
          email: 'not-evidence@example.test',
          avatar_url: '',
        }))
      ),
    ]);
    await db.insert(passkey_credentials).values(
      [atCap, overPasskeys].flatMap(id =>
        Array.from({ length: id === atCap ? 16 : 50 }, (_, i) => ({
          kilo_user_id: id,
          credential_id: Buffer.from(`${id}/${i}`).toString('base64url'),
          public_key: 'a2V5',
          device_type: 'singleDevice',
        }))
      )
    );

    const [first, second] = await db.transaction(async tx => {
      const bounds = { lowerInclusive: atCap, upperExclusive: upper, limit: 3 };
      return [
        await readUtsAccountSnapshotPage(tx, { ...bounds, cursor: before }),
        await readUtsAccountSnapshotPage(tx, { ...bounds, cursor: overPasskeys }),
      ];
    }, pageTransaction);
    if (first.phase !== 'ready' || second.phase !== 'ready')
      throw new Error('Unexpected registration requirement');
    expect(first.entries).toMatchObject([
      { id: atCap, source: { outcome: 'snapshot', snapshot: { app_user_id: atCap } } },
      { id: overIdentities, source: { reason: 'too_many_identities' } },
      { id: overPasskeys, source: { reason: 'too_many_passkeys' } },
    ]);
    expect(second.entries).toMatchObject([
      { id: required, source: { reason: 'sso_domain_required' } },
      { id: ambiguous, source: { reason: 'sso_policy_misconfigured' } },
    ]);
    const [cap] = first.entries;
    if (cap.source.outcome !== 'snapshot') throw new Error('Expected the exact-cap snapshot');
    expect(cap.source.snapshot.verified_identities).toHaveLength(32);
    expect(cap.source.snapshot.passkeys).toHaveLength(16);
    expect(AccountImportRequestSchema.safeParse(cap.source.snapshot).success).toBe(true);

    const missing = 'oauth/snapshot-page/missing';
    const batch = await db.transaction(
      tx => readUtsAccountSnapshotsByIds(tx, [overPasskeys, missing, atCap, overPasskeys]),
      pageTransaction
    );
    if (batch.phase !== 'ready') throw new Error('Unexpected registration requirement');
    expect(batch.entries.map(entry => entry.id)).toEqual([overPasskeys, missing, atCap]);
    expect(batch.entries[1].source).toEqual({
      outcome: 'no_available_account',
      reason: 'account_missing',
    });
    expect(batch.entries[2].source).toEqual(cap.source);
  } finally {
    await db.delete(organizations).where(inArray(organizations.name, names));
    await db.delete(passkey_credentials).where(inArray(passkey_credentials.kilo_user_id, ids));
    await db.delete(user_auth_provider).where(inArray(user_auth_provider.kilo_user_id, ids));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, ids));
  }
});

it('uses the same repeatable-read view for candidate IDs, authority, methods and passkeys', async () => {
  const id = 'oauth/snapshot-rr/01';
  const nextId = 'oauth/snapshot-rr/02';
  const domain = 'snapshot-rr.example.test';
  const name = 'Snapshot repeatable-read SSO';
  const user = await insertTestUserAndGoogleAuth({
    id,
    google_user_email: `before@${domain}`,
    hosted_domain: domain,
  });
  const credentialId = randomBytes(32).toString('base64url');
  const bounds = {
    lowerInclusive: id,
    upperExclusive: 'oauth/snapshot-rr/03',
    cursor: null,
    limit: 500,
  };
  try {
    const before = await db.transaction(async tx => {
      // Establish the snapshot before a separate primary writer commits all four changes.
      await tx.execute(sql`select 1 from ${kilocode_users} where ${kilocode_users.id} = ${id}`);
      await db.transaction(async writer => {
        await writer.insert(kilocode_users).values(defineTestUserInsert({ id: nextId }));
        await writer.insert(organizations).values({ name, sso_domain: domain });
        await writer.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, id));
        await writer.insert(passkey_credentials).values({
          kilo_user_id: id,
          credential_id: credentialId,
          public_key: 'a2V5',
          device_type: 'singleDevice',
        });
      });
      return readUtsAccountSnapshotPage(tx, bounds);
    }, pageTransaction);
    if (before.phase !== 'ready') throw new Error('Unexpected registration requirement');
    expect(before.entries).toMatchObject([
      {
        id,
        source: {
          outcome: 'snapshot',
          snapshot: {
            source_version: Date.parse(user.updated_at),
            passkeys: [],
            verified_identities: [{ provider: 'google' }],
          },
        },
      },
    ]);

    const after = await db.transaction(
      tx => readUtsAccountSnapshotPage(tx, bounds),
      pageTransaction
    );
    if (after.phase !== 'ready') throw new Error('Unexpected registration requirement');
    expect(after.entries).toMatchObject([
      { id, source: { reason: 'sso_domain_required' } },
      { id: nextId, source: { reason: 'unverified_primary_email' } },
    ]);
  } finally {
    await db.delete(organizations).where(eq(organizations.name, name));
    await db.delete(passkey_credentials).where(eq(passkey_credentials.credential_id, credentialId));
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, id));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, [id, nextId]));
  }
});

it('rejects oversized candidate arrays and invalid page limits', async () => {
  await expect(
    loadUtsAccountSnapshots(Array(UTS_ACCOUNT_SNAPSHOT_PAGE_SIZE + 1).fill('never-read'))
  ).rejects.toThrow(RangeError);
  await db.transaction(async tx => {
    for (const limit of [0, 1.5, UTS_ACCOUNT_SNAPSHOT_PAGE_SIZE + 1]) {
      await expect(
        readUtsAccountSnapshotPage(tx, {
          lowerInclusive: null,
          upperExclusive: null,
          cursor: null,
          limit,
        })
      ).rejects.toThrow(RangeError);
    }
  }, pageTransaction);
});

it('reads one snapshot from Web and preserves mailbox spelling, verified subjects and passkey fields', async () => {
  const user = await insertTestUserAndGoogleAuth({
    google_user_email: 'Web.Fixture+canary@Example.test',
    normalized_email: 'webfixture@example.test',
    hosted_domain: 'example.test',
    blocked_reason: 'synthetic existing block',
  });
  const other = await insertTestUserAndGoogleAuth();
  const credentialId = randomBytes(32).toString('base64url');
  const key = randomBytes(64).toString('base64url');
  try {
    await db.insert(user_auth_provider).values([
      {
        kilo_user_id: user.id,
        provider: 'github',
        provider_account_id: '42',
        email: 'unverified@example.test',
        avatar_url: '',
      },
      {
        kilo_user_id: user.id,
        provider: 'email',
        provider_account_id: 'Linked.Mailbox@Example.test',
        email: 'Linked.Mailbox@Example.test',
        avatar_url: '',
      },
    ]);
    await db.insert(passkey_credentials).values({
      kilo_user_id: user.id,
      credential_id: credentialId,
      public_key: key,
      sign_count: 3,
      transports: ['internal'],
      device_type: 'multiDevice',
      backed_up: true,
    });
    const source = await loadUtsAccountSnapshot(user.id);
    expect(source.outcome).toBe('snapshot');
    if (source.outcome !== 'snapshot') throw new Error('The fixture account was not read');
    const snapshot = AccountImportRequestSchema.parse(source.snapshot);
    expect(snapshot).toMatchObject({
      app_user_id: user.id,
      primary_email: 'web.fixture+canary@example.test',
      status: 'blocked',
      sso_authority: null,
      source_version: Date.parse(user.updated_at),
    });
    expect(snapshot.verified_identities).toHaveLength(3);
    expect(snapshot.verified_identities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: 'google',
          provider_subject: `google-${user.id}`,
          verified_email: 'web.fixture+canary@example.test',
        }),
        expect.objectContaining({
          provider: 'github',
          provider_subject: '42',
          verified_email: null,
        }),
        {
          provider: 'email',
          provider_subject: 'linked.mailbox@example.test',
          verified_email: 'linked.mailbox@example.test',
          workos_connection_id: null,
          linked_at: expect.any(String),
        },
      ])
    );
    expect(snapshot.passkeys).toEqual([
      expect.objectContaining({
        credential_id: credentialId,
        public_key: key,
        sign_count: 3,
        backup_eligible: true,
        backed_up: true,
        user_handle: createHash('sha256').update(user.id).digest('base64url'),
      }),
    ]);
  } finally {
    await db.delete(passkey_credentials).where(eq(passkey_credentials.kilo_user_id, user.id));
    for (const id of [user.id, other.id]) {
      await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, id));
    }
  }
});

it('drops AAGUID metadata the strict parser rejects and keeps the rest of the passkey', async () => {
  const user = await insertTestUserAndGoogleAuth({
    google_user_email: 'aaguid.fixture@example.test',
    normalized_email: 'aaguidfixture@example.test',
    hosted_domain: 'example.test',
  });
  const passkeys = [
    // Web stores AAGUID metadata as text, so a value with a non-RFC variant nibble can exist.
    { name: 'Nonstandard variant', aaguid: '11111111-1111-1111-1111-111111111111', signCount: 4 },
    { name: 'Malformed value', aaguid: 'not-a-uuid', signCount: 5 },
    {
      name: 'RFC UUID',
      aaguid: '2e5f3c1a-9b8d-4e6f-8a7b-1c2d3e4f5a6b',
      signCount: 6,
    },
  ].map(passkey => ({
    ...passkey,
    credentialId: randomBytes(32).toString('base64url'),
    publicKey: randomBytes(64).toString('base64url'),
  }));
  try {
    await db.insert(passkey_credentials).values(
      passkeys.map(passkey => ({
        kilo_user_id: user.id,
        credential_id: passkey.credentialId,
        public_key: passkey.publicKey,
        sign_count: passkey.signCount,
        transports: ['internal'],
        device_type: 'multiDevice' as const,
        backed_up: true,
        aaguid: passkey.aaguid,
        name: passkey.name,
      }))
    );
    const source = await loadUtsAccountSnapshot(user.id);
    expect(source.outcome).toBe('snapshot');
    if (source.outcome !== 'snapshot') throw new Error('The fixture account was not read');
    const snapshot = AccountImportRequestSchema.parse(source.snapshot);
    const userHandle = createHash('sha256').update(user.id).digest('base64url');
    for (const passkey of passkeys) {
      expect(snapshot.passkeys).toContainEqual({
        credential_id: passkey.credentialId,
        public_key: passkey.publicKey,
        sign_count: passkey.signCount,
        transports: ['internal'],
        backup_eligible: true,
        backed_up: true,
        aaguid: passkey.name === 'RFC UUID' ? passkey.aaguid : null,
        name: passkey.name,
        user_handle: userHandle,
        created_at: expect.any(String),
      });
    }
  } finally {
    await db.delete(passkey_credentials).where(eq(passkey_credentials.kilo_user_id, user.id));
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it.each(['workos', 'openai', 'apple', 'anaconda', 'claude', 'linkedin'] as const)(
  'refuses accounts pending deletion or with an unsupported %s identity',
  async provider => {
    const user = await insertTestUser({ account_deletion_requested_at: new Date().toISOString() });
    try {
      expect(await loadUtsAccountSnapshot(user.id)).toEqual({
        outcome: 'no_available_account',
        reason: 'account_deletion_requested',
      });
      await db
        .update(kilocode_users)
        .set({ account_deletion_requested_at: null })
        .where(eq(kilocode_users.id, user.id));
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider,
        provider_account_id:
          provider === 'workos'
            ? 'workos-fixture'
            : provider === 'openai'
              ? 'https://auth.openai.com#fixture'
              : 'fixture',
        email: user.google_user_email,
        avatar_url: '',
      });
      expect(await loadUtsAccountSnapshot(user.id)).toEqual({
        outcome: 'unsupported_snapshot',
        reason: provider === 'workos' ? 'workos_authority_unsynced' : 'unsupported_provider',
      });
    } finally {
      await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  }
);

it('composes live OpenAI registration and production origin with the durable mailbox fence', async () => {
  const user = await insertTestUser({ google_user_email: 'provider-continuity@example.test' });
  const subject = 'fixture-subject';
  const accountId = `https://auth.openai.com#${subject}`;
  const proof = {
    provider: 'openai',
    providerAccountId: accountId,
    subject,
    issuer: 'https://auth.openai.com',
    clientId: 'oaiapp_fixture',
    sourceEnvironment: 'production',
    verifiedEmail: user.google_user_email,
    observedAt: '2026-01-03T04:05:06.000Z',
  };
  await db.insert(user_auth_provider).values({
    kilo_user_id: user.id,
    provider: 'openai',
    provider_account_id: accountId,
    email: user.google_user_email,
    avatar_url: '',
    uts_import_proof: proof,
  });
  const names = [
    'NODE_ENV',
    'VERCEL',
    'VERCEL_ENV',
    'VERCEL_TARGET_ENV',
    'UTS_ACCOUNT_IMPORT_PROVIDERS',
    'OPENAI_CLIENT_ID',
    'UTS_ACCOUNT_IMPORT_RECORD_PROOF',
    'UTS_ACCOUNT_IMPORT_LAZY',
  ] as const;
  const saved = names.map(name => [name, process.env[name]] as const);
  Object.assign(process.env, {
    NODE_ENV: 'production',
    VERCEL: '1',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
    UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai',
    OPENAI_CLIENT_ID: 'oaiapp_fixture',
    UTS_ACCOUNT_IMPORT_RECORD_PROOF: 'off',
    UTS_ACCOUNT_IMPORT_LAZY: 'off',
  });
  const legacy = { issuer: proof.issuer, clientId: proof.clientId, teamId: null };
  const pair = {
    sourceEnvironment: 'production',
    basis: 'public_oidc_subject',
    legacy,
    uts: { ...legacy, clientId: 'oaiapp_uts_fixture' },
    evidence: 'fixture',
    utsRegistrationVersion: `sha256:${'a'.repeat(64)}`,
  } as const;
  const read = jest.mocked(utsAccountOperator.readImportContinuity);
  read.mockResolvedValue({
    status: 'read',
    registrations: { openai: { status: 'attested', pair } },
  });
  try {
    const source = await loadUtsAccountSnapshot(user.id);
    expect(source).toMatchObject({
      outcome: 'snapshot',
      snapshot: {
        verified_identities: [
          {
            provider: 'openai',
            provider_subject: subject,
            legacy_provider_subject: accountId,
            verified_email: user.google_user_email,
            continuity: pair,
          },
        ],
      },
    });

    read.mockResolvedValueOnce({
      status: 'read',
      registrations: { openai: { status: 'mismatch' } },
    });
    expect(await loadUtsAccountSnapshot(user.id)).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'uts_registration_mismatch',
    });

    read.mockResolvedValueOnce({ status: 'invalid' });
    expect(await loadUtsAccountSnapshot(user.id)).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'uts_registration_evidence_invalid',
    });
    read.mockResolvedValueOnce({ status: 'unavailable', retryAfterMs: 2000 });
    expect(await loadUtsAccountSnapshot(user.id)).toEqual({
      outcome: 'temporarily_unavailable',
      reason: 'uts_registration_unavailable',
      retryAfterMs: 2000,
    });

    await db
      .update(user_auth_provider)
      .set({ uts_import_proof: { ...proof, sourceEnvironment: 'staging' } })
      .where(eq(user_auth_provider.kilo_user_id, user.id));
    expect(await loadUtsAccountSnapshot(user.id)).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'proof_environment_mismatch',
    });

    await db
      .update(user_auth_provider)
      .set({ uts_import_proof: { ...proof, subject: 'other-subject' } })
      .where(eq(user_auth_provider.kilo_user_id, user.id));
    expect(await loadUtsAccountSnapshot(user.id)).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'subject_mismatch',
    });

    await db
      .update(user_auth_provider)
      .set({ uts_import_proof: proof })
      .where(eq(user_auth_provider.kilo_user_id, user.id));
    const receipt = randomUUID();
    await db.insert(uts_auth_import_handoffs).values({
      id: receipt,
      user_id: user.id,
      receipt_provider: 'openai',
      receipt_method: accountId,
      receipt_at: sql`now()`,
      receipt_order: '1024',
      expires_at: sql`now() + interval '20 minutes'`,
      hold_until: sql`now() + interval '1 minute'`,
    });
    expect(await loadUtsAccountSnapshot(user.id)).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'mailbox_proof_pending',
    });
    await db
      .update(uts_auth_import_handoffs)
      .set({ hold_until: sql`now() - interval '1 second'` })
      .where(eq(uts_auth_import_handoffs.id, receipt));
    expect(await loadUtsAccountSnapshot(user.id)).toEqual({
      outcome: 'unverified_primary_email',
      reason: 'unverified_primary_email',
    });
    await db.insert(user_auth_provider).values({
      kilo_user_id: user.id,
      provider: 'email',
      provider_account_id: user.google_user_email,
      email: user.google_user_email,
      avatar_url: '',
    });
    expect(await loadUtsAccountSnapshot(user.id)).toMatchObject({
      outcome: 'snapshot',
      snapshot: {
        verified_identities: expect.arrayContaining([
          expect.objectContaining({
            provider: 'openai',
            provider_subject: subject,
            verified_email: null,
            continuity: pair,
          }),
        ]),
      },
    });

    const correction = randomUUID();
    read.mockImplementationOnce(async () => {
      await db.insert(uts_mailbox_proof_corrections).values({
        id: correction,
        user_id: user.id,
        provider: 'openai',
        provider_account_id: accountId,
        expected_verified_email: user.google_user_email,
        observed_at: sql`now()`,
      });
      return { status: 'read', registrations: { openai: { status: 'attested', pair } } };
    });
    for (const mode of ['manual', 'bulk'] as const) {
      expect(await loadUtsAccountSnapshot(user.id, mode)).toEqual({
        outcome: 'unsupported_snapshot',
        reason: 'mailbox_proof_correction_pending',
      });
    }
    await db
      .delete(uts_mailbox_proof_corrections)
      .where(eq(uts_mailbox_proof_corrections.id, correction));
    expect(await loadUtsAccountSnapshot(user.id)).toMatchObject({
      outcome: 'snapshot',
      snapshot: {
        verified_identities: expect.arrayContaining([
          expect.objectContaining({
            provider: 'openai',
            provider_subject: subject,
            verified_email: null,
            continuity: pair,
          }),
        ]),
      },
    });
  } finally {
    read.mockReset();
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else Reflect.set(process.env, name, value);
    }
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it.each([undefined, 'staging'] as const)(
  'requires fresh production mailbox evidence for %s provenance even without continuity approvals',
  async sourceEnvironment => {
    const user = await insertTestUser({ google_user_email: 'flag-off-refresh@example.test' });
    const method = 'flag-off-fixture-subject';
    const proof = {
      provider: 'github',
      providerAccountId: method,
      subject: method,
      issuer: 'https://github.com/login/oauth',
      clientId: 'fixture-app',
      verifiedEmail: user.google_user_email,
      observedAt: new Date().toISOString(),
      sourceEnvironment,
    };
    const names = ['VERCEL_ENV', 'VERCEL_TARGET_ENV', 'UTS_ACCOUNT_IMPORT_PROVIDERS'];
    const savedEnvironment = names.map(name => process.env[name]);
    Object.assign(process.env, {
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      UTS_ACCOUNT_IMPORT_PROVIDERS: '',
    });
    try {
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'github',
        provider_account_id: method,
        email: user.google_user_email,
        avatar_url: '',
        uts_import_proof: proof,
      });
      expect(await loadUtsAccountSnapshot(user.id)).toEqual({
        outcome: 'unsupported_snapshot',
        reason: 'mailbox_proof_refresh_required',
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'email',
        provider_account_id: user.google_user_email,
        email: user.google_user_email,
        avatar_url: '',
      });
      expect(await loadUtsAccountSnapshot(user.id)).toMatchObject({
        outcome: 'snapshot',
        snapshot: {
          verified_identities: expect.arrayContaining([
            expect.objectContaining({
              provider: 'github',
              provider_subject: method,
              verified_email: null,
            }),
          ]),
        },
      });
      await db
        .update(user_auth_provider)
        .set({ uts_import_proof: { ...proof, sourceEnvironment: 'production' } })
        .where(eq(user_auth_provider.provider_account_id, method));
      expect(await loadUtsAccountSnapshot(user.id)).toMatchObject({
        outcome: 'snapshot',
        snapshot: {
          verified_identities: expect.arrayContaining([
            expect.objectContaining({ provider: 'github', verified_email: user.google_user_email }),
          ]),
        },
      });
      expect(utsAccountOperator.readImportContinuity).not.toHaveBeenCalled();
    } finally {
      for (const [index, name] of names.entries()) {
        const value = savedEnvironment[index];
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else Reflect.set(process.env, name, value);
      }
      await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  }
);

it('preserves GitLab on the approval-off path with independent mailbox proof', async () => {
  const user = await insertTestUserAndGoogleAuth({ google_user_email: 'gitlab-fixture@gmail.com' });
  try {
    await db.insert(user_auth_provider).values({
      kilo_user_id: user.id,
      provider: 'gitlab',
      provider_account_id: '709',
      email: user.google_user_email,
      avatar_url: '',
    });
    expect(await loadUtsAccountSnapshot(user.id)).toMatchObject({
      outcome: 'snapshot',
      snapshot: {
        verified_identities: expect.arrayContaining([
          {
            provider: 'gitlab',
            provider_subject: '709',
            verified_email: null,
            workos_connection_id: null,
            linked_at: expect.any(String),
          },
        ]),
      },
    });
    expect(utsAccountOperator.readImportContinuity).not.toHaveBeenCalled();
  } finally {
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it('requires proof of the exact primary mailbox before importing a Discord account', async () => {
  const user = await insertTestUser({ google_user_email: 'primary+alias@example.test' });
  try {
    await db.insert(user_auth_provider).values({
      kilo_user_id: user.id,
      provider: 'discord',
      provider_account_id: 'discord-fixture',
      email: user.google_user_email,
      avatar_url: '',
    });
    expect((await loadUtsAccountSnapshot(user.id)).outcome).toBe('unverified_primary_email');

    await db.insert(user_auth_provider).values({
      kilo_user_id: user.id,
      provider: 'google',
      provider_account_id: 'google-other-mailbox-fixture',
      email: 'primary@example.test',
      hosted_domain: 'example.test',
      avatar_url: '',
    });
    expect((await loadUtsAccountSnapshot(user.id)).outcome).toBe('unverified_primary_email');
  } finally {
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it.each([null, hosted_domain_specials.non_workspace_google_account])(
  'does not promote a non-Gmail Google address without a hosted-domain claim (%s)',
  async hostedDomain => {
    const email = 'primary@external.example';
    // The account-wide field may reflect another sign-in; only the linked Google row is evidence.
    const user = await insertTestUser({ google_user_email: email, hosted_domain: 'other.example' });
    try {
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'google',
        provider_account_id: 'google-external-fixture',
        email,
        hosted_domain: hostedDomain,
        avatar_url: '',
      });
      expect((await loadUtsAccountSnapshot(user.id)).outcome).toBe('unverified_primary_email');

      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'email',
        provider_account_id: email,
        email,
        avatar_url: '',
      });
      expect(await loadUtsAccountSnapshot(user.id)).toMatchObject({
        outcome: 'snapshot',
        snapshot: {
          primary_email: email,
          verified_identities: expect.arrayContaining([
            expect.objectContaining({
              provider: 'google',
              provider_subject: 'google-external-fixture',
              verified_email: null,
            }),
            expect.objectContaining({
              provider: 'email',
              provider_subject: email,
              verified_email: email,
            }),
          ]),
        },
      });
    } finally {
      await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  }
);

it.each([
  [
    'GitHub verified primary',
    'github',
    'exact+login@example.test',
    null,
    'exact+login@example.test',
    undefined,
    true,
  ],
  [
    'GitHub distinct alias',
    'github',
    'exact+login@example.test',
    null,
    'exact@example.test',
    undefined,
    false,
  ],
  [
    'Discord verified mailbox',
    'discord',
    'exact+login@example.test',
    null,
    'exact+login@example.test',
    undefined,
    true,
  ],
  ['Google legacy Gmail', 'google', 'exact+login@gmail.com', null, undefined, undefined, true],
  ['Google fresh negative', 'google', 'exact+login@gmail.com', null, null, null, false],
  [
    'Google fresh Workspace',
    'google',
    'exact+login@example.test',
    null,
    'exact+login@example.test',
    'example.test',
    true,
  ],
  [
    'Google Workspace lost hd',
    'google',
    'exact+login@example.test',
    'example.test',
    'exact+login@example.test',
    null,
    false,
  ],
] as const)(
  'matches only current method-bound mailbox evidence: %s',
  async (_label, provider, email, hostedDomain, verifiedEmail, googleHostedDomain, eligible) => {
    const user = await insertTestUser({ google_user_email: email });
    const subject = '9001';
    const proof =
      verifiedEmail === undefined
        ? null
        : {
            provider,
            providerAccountId: subject,
            subject,
            issuer: 'https://provider.example.test',
            clientId: 'local-registration',
            observedAt: new Date().toISOString(),
            verifiedEmail,
            ...(provider === 'google' ? { googleHostedDomain } : {}),
          };
    try {
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider,
        provider_account_id: subject,
        email,
        hosted_domain: hostedDomain,
        avatar_url: '',
        uts_import_proof: proof,
      });
      const source = await loadUtsAccountSnapshot(user.id);
      if (eligible) {
        expect(source).toMatchObject({
          outcome: 'snapshot',
          snapshot: {
            primary_email: email,
            verified_identities: [{ provider, provider_subject: subject, verified_email: email }],
          },
        });
        if (proof !== null) {
          await db
            .update(user_auth_provider)
            .set({
              uts_import_proof: { ...proof, providerAccountId: 'different-subject' },
            })
            .where(eq(user_auth_provider.kilo_user_id, user.id));
          expect((await loadUtsAccountSnapshot(user.id)).outcome).toBe('unverified_primary_email');
        }
      } else {
        expect(source.outcome).toBe('unverified_primary_email');
      }
    } finally {
      await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  }
);
