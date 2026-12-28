import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
  passkey_credentials,
  user_auth_provider,
  uts_auth_import_handoffs,
  uts_mailbox_proof_corrections,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { createSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete-reasons';
import { AccountImportRequestSchema, UTS_WEB_MIRROR_PASSKEY_LIMIT } from '@kilocode/uts-contracts';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import {
  insertTestUser,
  insertTestUserAndGoogleAuth,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { utsAccountOperator } from './account-operator';
import {
  loadUtsAccountSnapshot,
  loadWebAccountMirror,
  loadWebAccountMirrors,
  type WebMirrorAccountRead,
  type WebMirrorSnapshotResult,
} from './account-snapshot';
import {
  invalidateUtsImportContinuityCache,
  type UtsImportContinuityReader,
} from './account-import-provider-registration';

jest.mock('./account-operator', () => ({
  utsAccountOperator: { readImportContinuity: jest.fn() },
}));

beforeEach(() => invalidateUtsImportContinuityCache());
afterEach(() => invalidateUtsImportContinuityCache());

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

it('treats a compatibility-spelled claim as SSO authority for the canonical address', async () => {
  const suffix = randomUUID();
  const canonicalDomain = `snapshot-sso-${suffix}.example.com`;
  const compatibilityDomain = `snapshot-sso-${suffix}.ｅｘａｍｐｌｅ.com`;
  const user = await insertTestUserAndGoogleAuth({
    google_user_email: `member@${canonicalDomain}`,
    normalized_email: `member@${canonicalDomain}`,
    hosted_domain: canonicalDomain,
  });
  const [organization] = await db
    .insert(organizations)
    .values({ name: `Compatibility SSO ${suffix}` })
    .returning({ id: organizations.id });
  try {
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: compatibilityDomain,
    });
    expect(await loadUtsAccountSnapshot(user.id)).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'sso_domain_required',
    });
  } finally {
    await db.delete(organizations).where(eq(organizations.id, organization.id));
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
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

    invalidateUtsImportContinuityCache();
    read.mockResolvedValueOnce({
      status: 'read',
      registrations: { openai: { status: 'mismatch' } },
    });
    expect(await loadUtsAccountSnapshot(user.id)).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'uts_registration_mismatch',
    });

    invalidateUtsImportContinuityCache();
    read.mockResolvedValueOnce({ status: 'invalid' });
    expect(await loadUtsAccountSnapshot(user.id)).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'uts_registration_evidence_invalid',
    });
    invalidateUtsImportContinuityCache();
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
      reason: 'mailbox_proof_refresh_required',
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

    invalidateUtsImportContinuityCache();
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

it('defers a mirror snapshot until a pending session end settles', async () => {
  const user = await insertTestUserAndGoogleAuth({ hosted_domain: 'example.test' });
  const operationId = randomUUID();
  const body = { actor: 'system:workos-relink', reason: 'workos_relink' };
  try {
    expect(await loadWebAccountMirror(user.id)).toMatchObject({ outcome: 'snapshot' });
    await db.insert(uts_web_authority_outbox).values({
      operation_id: operationId,
      stream: 'user',
      subject: user.id,
      source_version: 7,
      kind: 'end-browser-sessions',
      body,
    });
    expect(await loadWebAccountMirror(user.id)).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'authority_effect_pending',
    });
    expect(await loadWebAccountMirrors([user.id])).toEqual([
      { outcome: 'unsupported_snapshot', reason: 'authority_effect_pending' },
    ]);
    // A method removal must not hold the copy: the replacement snapshot has to publish first, or
    // UTS could remove the last mirrored method before its successor arrives.
    await db
      .update(uts_web_authority_outbox)
      .set({
        kind: 'credential-removal',
        body: {
          actor: 'system:workos-relink',
          credential: {
            kind: 'identity',
            provider: 'google',
            provider_subject: `google-${user.id}`,
          },
          assurance: { kind: 'not_attested' },
        },
      })
      .where(eq(uts_web_authority_outbox.operation_id, operationId));
    expect(await loadWebAccountMirror(user.id)).toMatchObject({ outcome: 'snapshot' });
    // A dead effect can never be delivered, so it must not hold the copy either.
    await db
      .update(uts_web_authority_outbox)
      .set({ kind: 'end-browser-sessions', body, dead_reason: 'invalid_event' })
      .where(eq(uts_web_authority_outbox.operation_id, operationId));
    expect(await loadWebAccountMirror(user.id)).toMatchObject({ outcome: 'snapshot' });
    await db
      .delete(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.operation_id, operationId));
    expect(await loadWebAccountMirror(user.id)).toMatchObject({ outcome: 'snapshot' });
  } finally {
    await db.delete(uts_web_authority_outbox).where(eq(uts_web_authority_outbox.subject, user.id));
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it('defers a mirror snapshot until a pending credential reset settles', async () => {
  const user = await insertTestUserAndGoogleAuth({ hosted_domain: 'example.test' });
  const operationId = randomUUID();
  try {
    expect(await loadWebAccountMirror(user.id)).toMatchObject({ outcome: 'snapshot' });
    await db.insert(uts_web_authority_outbox).values({
      operation_id: operationId,
      stream: 'user',
      subject: user.id,
      source_version: 7,
      kind: 'credential-reset',
      body: { actor: 'system:account-recovery', primary_email: user.google_user_email },
    });
    expect(await loadWebAccountMirror(user.id)).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'authority_effect_pending',
    });
    expect(await loadWebAccountMirrors([user.id])).toEqual([
      { outcome: 'unsupported_snapshot', reason: 'authority_effect_pending' },
    ]);
    // A reset UTS settled dead (quarantined) can never be delivered, so it holds nothing back.
    await db
      .update(uts_web_authority_outbox)
      .set({ dead_reason: 'credential_recovery_required' })
      .where(eq(uts_web_authority_outbox.operation_id, operationId));
    expect(await loadWebAccountMirror(user.id)).toMatchObject({ outcome: 'snapshot' });
  } finally {
    await db.delete(uts_web_authority_outbox).where(eq(uts_web_authority_outbox.subject, user.id));
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it('defers a mirror snapshot until a pending WorkOS relink settles', async () => {
  const user = await insertTestUserAndGoogleAuth({ hosted_domain: 'example.test' });
  const operationId = randomUUID();
  try {
    expect(await loadWebAccountMirror(user.id)).toMatchObject({ outcome: 'snapshot' });
    await db.insert(uts_web_authority_outbox).values({
      operation_id: operationId,
      stream: 'user',
      subject: user.id,
      source_version: 7,
      kind: 'workos-relink',
      body: {
        actor: 'system:workos-relink',
        provider_subject: 'user_01relink',
        verified_email: user.google_user_email,
        workos_connection_id: 'conn_01relink',
        delete_passkeys: true,
      },
    });
    expect(await loadWebAccountMirror(user.id)).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'authority_effect_pending',
    });
    expect(await loadWebAccountMirrors([user.id])).toEqual([
      { outcome: 'unsupported_snapshot', reason: 'authority_effect_pending' },
    ]);
    await db
      .update(uts_web_authority_outbox)
      .set({ dead_reason: 'credential_recovery_required' })
      .where(eq(uts_web_authority_outbox.operation_id, operationId));
    expect(await loadWebAccountMirror(user.id)).toMatchObject({ outcome: 'snapshot' });
  } finally {
    await db.delete(uts_web_authority_outbox).where(eq(uts_web_authority_outbox.subject, user.id));
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it('copies Apple and LinkedIn rows without a proof when UTS attests Web registration', async () => {
  const user = await insertTestUserAndGoogleAuth({
    google_user_email: 'registration-proof@example.test',
    hosted_domain: 'example.test',
  });
  await db.insert(user_auth_provider).values([
    {
      kilo_user_id: user.id,
      provider: 'apple',
      provider_account_id: 'apple-fixture-subject',
      email: 'relay@privaterelay.appleid.com',
      avatar_url: '',
    },
    {
      kilo_user_id: user.id,
      provider: 'linkedin',
      provider_account_id: 'linkedin-fixture-subject',
      email: user.google_user_email,
      avatar_url: '',
    },
  ]);
  const names = [
    'NODE_ENV',
    'VERCEL',
    'VERCEL_ENV',
    'VERCEL_TARGET_ENV',
    'UTS_ACCOUNT_IMPORT_PROVIDERS',
    'APPLE_CLIENT_ID',
    'APPLE_TEAM_ID',
    'LINKEDIN_CLIENT_ID',
  ] as const;
  const saved = names.map(name => [name, process.env[name]] as const);
  Object.assign(process.env, {
    NODE_ENV: 'production',
    VERCEL: '1',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
    UTS_ACCOUNT_IMPORT_PROVIDERS: 'apple,linkedin',
    APPLE_CLIENT_ID: 'apple.fixture',
    APPLE_TEAM_ID: 'TEAMFIXTURE',
    LINKEDIN_CLIENT_ID: 'linkedin-fixture',
  });
  const same = (registration: { issuer: string; clientId: string; teamId: string | null }) =>
    ({
      status: 'attested',
      pair: {
        sourceEnvironment: 'production',
        basis: 'same_registration',
        legacy: registration,
        uts: registration,
        evidence: 'fixture',
        utsRegistrationVersion: `sha256:${'b'.repeat(64)}`,
      },
    }) as const;
  const apple = same({
    issuer: 'https://appleid.apple.com',
    clientId: 'apple.fixture',
    teamId: 'TEAMFIXTURE',
  });
  const linkedin = same({
    issuer: 'https://www.linkedin.com/oauth',
    clientId: 'linkedin-fixture',
    teamId: null,
  });
  const read = jest.mocked(utsAccountOperator.readImportContinuity);
  read.mockResolvedValue({ status: 'read', registrations: { apple, linkedin } });
  try {
    const expected = expect.arrayContaining([
      expect.objectContaining({
        provider: 'apple',
        provider_subject: 'apple-fixture-subject',
        verified_email: null,
        continuity: apple.pair,
      }),
      expect.objectContaining({
        provider: 'linkedin',
        provider_subject: 'linkedin-fixture-subject',
        verified_email: null,
        continuity: linkedin.pair,
      }),
    ]);
    expect(await loadUtsAccountSnapshot(user.id)).toMatchObject({
      outcome: 'snapshot',
      snapshot: { verified_identities: expected },
    });
    expect(await loadWebAccountMirror(user.id)).toMatchObject({
      outcome: 'snapshot',
      snapshot: { verified_identities: expected },
    });

    invalidateUtsImportContinuityCache();
    read.mockResolvedValueOnce({
      status: 'read',
      registrations: { apple, linkedin: { status: 'unattested' } },
    });
    expect(await loadUtsAccountSnapshot(user.id)).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'proof_missing',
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

it('mirrors without pre-cutoff rows and never verifies a mailbox after a receipt-only observation', async () => {
  const user = await insertTestUserAndGoogleAuth({
    google_user_email: 'registration-cutoff@example.test',
    hosted_domain: 'example.test',
  });
  const openaiKey = 'https://auth.openai.com#openai-early';
  await db.insert(user_auth_provider).values([
    {
      kilo_user_id: user.id,
      provider: 'linkedin',
      provider_account_id: 'linkedin-early',
      email: user.google_user_email,
      avatar_url: '',
      created_at: '2026-01-20T00:00:00.000Z',
    },
    {
      kilo_user_id: user.id,
      provider: 'openai',
      provider_account_id: openaiKey,
      email: user.google_user_email,
      avatar_url: '',
      created_at: '2026-09-18T12:31:46.000Z',
    },
    {
      kilo_user_id: user.id,
      provider: 'anaconda',
      provider_account_id: 'anaconda-receipt',
      email: user.google_user_email,
      avatar_url: '',
      // A callback observed this method without asserting it: a receipt, not a proof.
      uts_import_proof: {
        observedAt: '2026-12-04T10:00:00.000Z',
        receiptOrder: '1',
        sourceEnvironment: 'production',
      },
    },
  ]);
  const names = [
    'NODE_ENV',
    'VERCEL',
    'VERCEL_ENV',
    'VERCEL_TARGET_ENV',
    'UTS_ACCOUNT_IMPORT_PROVIDERS',
    'LINKEDIN_CLIENT_ID',
    'OPENAI_CLIENT_ID',
    'ANACONDA_CLIENT_ID',
  ] as const;
  const saved = names.map(name => [name, process.env[name]] as const);
  Object.assign(process.env, {
    NODE_ENV: 'production',
    VERCEL: '1',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
    UTS_ACCOUNT_IMPORT_PROVIDERS: 'linkedin,openai,anaconda',
    LINKEDIN_CLIENT_ID: 'linkedin-fixture',
    OPENAI_CLIENT_ID: 'openai-fixture',
    ANACONDA_CLIENT_ID: 'anaconda-fixture',
  });
  const same = (issuer: string, clientId: string) => {
    const registration = { issuer, clientId, teamId: null };
    return {
      status: 'attested',
      pair: {
        sourceEnvironment: 'production',
        basis: 'same_registration',
        legacy: registration,
        uts: registration,
        evidence: 'fixture',
        utsRegistrationVersion: `sha256:${'c'.repeat(64)}`,
      },
    } as const;
  };
  const read = jest.mocked(utsAccountOperator.readImportContinuity);
  read.mockResolvedValue({
    status: 'read',
    registrations: {
      linkedin: same('https://www.linkedin.com/oauth', 'linkedin-fixture'),
      openai: same('https://auth.openai.com', 'openai-fixture'),
      anaconda: same('https://auth.anaconda.com/api/auth', 'anaconda-fixture'),
    },
  });
  try {
    const mirrored = await loadWebAccountMirror(user.id);
    if (mirrored.outcome !== 'snapshot')
      throw new Error(
        `mirror refused: ${
          mirrored.outcome === 'budget_exhausted' ? 'budget_exhausted' : mirrored.reason
        }`
      );
    if (mirrored.snapshot.status === 'deleted') throw new Error('mirror deleted the account');
    expect(mirrored.snapshot.verified_identities.map(identity => identity.provider).sort()).toEqual(
      ['anaconda', 'google']
    );
    expect(mirrored.snapshot.verified_identities).toContainEqual(
      expect.objectContaining({
        provider: 'anaconda',
        provider_subject: 'anaconda-receipt',
        verified_email: null,
      })
    );
    // An ordinary import still refuses the account: the early methods need a callback proof.
    expect(await loadUtsAccountSnapshot(user.id)).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'proof_required_before_registration',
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

it('proves a primary mailbox from an email method using the other domain spelling', async () => {
  const local = randomUUID();
  const unicodeEmail = `${local}@münchen.example`;
  const punycodeEmail = `${local}@xn--mnchen-3ya.example`;
  const user = await insertTestUser({ google_user_email: unicodeEmail });
  try {
    await db.insert(user_auth_provider).values({
      kilo_user_id: user.id,
      provider: 'email',
      provider_account_id: punycodeEmail,
      email: punycodeEmail,
      avatar_url: '',
    });
    expect(await loadUtsAccountSnapshot(user.id)).toMatchObject({
      outcome: 'snapshot',
      snapshot: {
        primary_email: unicodeEmail,
        verified_identities: expect.arrayContaining([
          expect.objectContaining({
            provider: 'email',
            provider_subject: punycodeEmail,
            verified_email: punycodeEmail,
          }),
        ]),
      },
    });
    expect(await loadWebAccountMirror(user.id)).toMatchObject({
      outcome: 'snapshot',
      snapshot: {
        primary_email: unicodeEmail,
        verified_identities: expect.arrayContaining([
          expect.objectContaining({
            provider: 'email',
            provider_subject: punycodeEmail,
            verified_email: punycodeEmail,
          }),
        ]),
      },
    });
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
    'Google legacy Googlemail',
    'google',
    'exact+login@googlemail.com',
    null,
    undefined,
    undefined,
    true,
  ],
  ['Google Googlemail negative', 'google', 'exact+login@googlemail.com', null, null, null, false],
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

/** Stage the production environment an approved provider continuity read needs. */
function stageMirrorBatchEnvironment(clientId: string): () => void {
  const settings = {
    NODE_ENV: 'production',
    VERCEL: '1',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
    UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai',
    OPENAI_CLIENT_ID: clientId,
  };
  const saved = Object.keys(settings).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, settings);
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else Reflect.set(process.env, name, value);
    }
  };
}

type OpenAIProofFixture = {
  proof: {
    provider: 'openai';
    providerAccountId: string;
    subject: string;
    issuer: string;
    clientId: string;
    verifiedEmail: string;
    observedAt: string;
    sourceEnvironment: 'production';
  };
  pair: {
    sourceEnvironment: 'production';
    basis: 'same_registration';
    legacy: { issuer: string; clientId: string; teamId: null };
    uts: { issuer: string; clientId: string; teamId: null };
    evidence: string;
    utsRegistrationVersion: string;
  };
};

function openaiProofFixture(
  primaryEmail: string,
  clientId: string,
  suffix: string
): OpenAIProofFixture {
  const issuer = 'https://auth.openai.com';
  return {
    proof: {
      provider: 'openai',
      providerAccountId: `${issuer}#parity-${suffix}`,
      subject: `parity-${suffix}`,
      issuer,
      clientId,
      verifiedEmail: primaryEmail,
      observedAt: '2026-12-05T00:00:00.000Z',
      sourceEnvironment: 'production',
    },
    pair: {
      sourceEnvironment: 'production',
      basis: 'same_registration',
      legacy: { issuer, clientId, teamId: null },
      // Same registration: UTS attests the one client both sides sign in with.
      uts: { issuer, clientId, teamId: null },
      evidence: 'fixture',
      utsRegistrationVersion: `sha256:${'e'.repeat(64)}`,
    },
  };
}

it('answers a mixed batch exactly as reading each account alone, across one continuity read', async () => {
  const suffix = randomUUID().slice(0, 8);
  const normalDomain = `parity-normal-${suffix}.example.test`;
  const ssoDomain = `parity-sso-${suffix}.example.test`;
  const clientId = `parity-openai-${suffix}`;
  const restoreEnvironment = stageMirrorBatchEnvironment(clientId);
  const ids = {
    normal: `mirror-parity-normal-${suffix}`,
    unverified: `mirror-parity-unverified-${suffix}`,
    bot: `mirror-parity-bot-${suffix}`,
    missing: `mirror-parity-missing-${suffix}`,
    deleted: `mirror-parity-deleted-${suffix}`,
    correction: `mirror-parity-correction-${suffix}`,
    sso: `mirror-parity-sso-${suffix}`,
    registration: `mirror-parity-registration-${suffix}`,
    native: `uts_mirror-parity_${suffix}`,
    demo: `sales-demo-member-mirror-parity-${suffix}`,
  };
  const users: string[] = [ids.normal, ids.unverified, ids.bot, ids.deleted, ids.correction];
  let organizationId = '';
  try {
    const normal = await insertTestUserAndGoogleAuth({
      id: ids.normal,
      google_user_email: `normal-${suffix}@${normalDomain}`,
      hosted_domain: normalDomain,
    });
    users.push(normal.id);
    const authorityVersion = 1_700_000_000_000 + suffix.length;
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: normal.id,
      source_version: authorityVersion,
    });
    await db.insert(user_auth_provider).values([
      {
        kilo_user_id: normal.id,
        provider: 'github',
        provider_account_id: `github-parity-${suffix}`,
        email: `alias-${suffix}@example.test`,
        avatar_url: '',
      },
      {
        kilo_user_id: normal.id,
        provider: 'email',
        provider_account_id: normal.google_user_email,
        email: normal.google_user_email,
        avatar_url: '',
      },
    ]);
    await db.insert(passkey_credentials).values({
      kilo_user_id: normal.id,
      credential_id: randomBytes(32).toString('base64url'),
      public_key: randomBytes(64).toString('base64url'),
      sign_count: 7,
      transports: ['internal'],
      device_type: 'multiDevice',
      backed_up: true,
      name: 'Parity passkey',
    });

    const unverifiedEmail = `unverified-${suffix}@unverified-${suffix}.example.test`;
    await insertTestUser({ id: ids.unverified, google_user_email: unverifiedEmail });
    await db.insert(user_auth_provider).values({
      kilo_user_id: ids.unverified,
      provider: 'discord',
      provider_account_id: `discord-parity-${suffix}`,
      email: unverifiedEmail,
      avatar_url: '',
    });
    await insertTestUser({ id: ids.bot, is_bot: true });
    await insertTestUser({
      id: ids.deleted,
      blocked_reason: createSoftDeletedBlockedReason(),
    });
    // Both prefix accounts are otherwise importable, so only the prefix guard refuses them.
    for (const [id, prefix] of [
      [ids.native, 'native'],
      [ids.demo, 'demo'],
    ] as const) {
      const user = await insertTestUserAndGoogleAuth({
        id,
        google_user_email: `${prefix}-${suffix}@${prefix}-${suffix}.example.test`,
        hosted_domain: `${prefix}-${suffix}.example.test`,
      });
      users.push(user.id);
    }

    const correction = await insertTestUserAndGoogleAuth({
      id: ids.correction,
      google_user_email: `correction-${suffix}@correction-${suffix}.example.test`,
      hosted_domain: `correction-${suffix}.example.test`,
    });
    await db.insert(uts_mailbox_proof_corrections).values({
      user_id: correction.id,
      provider: 'google',
      provider_account_id: `google-${correction.id}`,
      expected_verified_email: correction.google_user_email,
      observed_at: sql`now()`,
    });

    const [organization] = await db
      .insert(organizations)
      .values({ name: `Mirror parity ${suffix}` })
      .returning();
    organizationId = organization.id;
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: organization.id, domain: ssoDomain });
    const ssoEmail = `member-${suffix}@${ssoDomain}`;
    const ssoUser = await insertTestUserAndGoogleAuth({
      id: ids.sso,
      google_user_email: ssoEmail,
      hosted_domain: ssoDomain,
    });
    users.push(ssoUser.id);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: ssoUser.id,
      role: 'owner',
    });
    await db.insert(user_auth_provider).values({
      kilo_user_id: ssoUser.id,
      provider: 'workos',
      provider_account_id: `workos-${suffix}`,
      email: ssoEmail,
      avatar_url: '',
      uts_import_proof: {
        provider: 'workos',
        providerAccountId: `workos-${suffix}`,
        subject: `workos-${suffix}`,
        issuer: 'https://api.workos.com',
        clientId: `workos-client-${suffix}`,
        verifiedEmail: null,
        workosConnectionId: `connection-${suffix}`,
        workosOrganizationId: `organization-${suffix}`,
        observedAt: '2026-12-05T00:00:00.000Z',
        sourceEnvironment: 'production',
      },
    });

    const registration = await insertTestUserAndGoogleAuth({
      id: ids.registration,
      google_user_email: `registration-${suffix}@registration-${suffix}.example.test`,
      hosted_domain: `registration-${suffix}.example.test`,
    });
    users.push(registration.id);
    const { proof, pair } = openaiProofFixture(registration.google_user_email, clientId, suffix);
    await db.insert(user_auth_provider).values({
      kilo_user_id: registration.id,
      provider: 'openai',
      provider_account_id: proof.providerAccountId,
      email: registration.google_user_email,
      avatar_url: '',
      uts_import_proof: proof,
    });

    const read = jest.fn<
      ReturnType<UtsImportContinuityReader>,
      Parameters<UtsImportContinuityReader>
    >(async () => ({ status: 'read', registrations: { openai: { status: 'attested', pair } } }));
    const inputs = [
      ids.normal,
      ids.unverified,
      ids.bot,
      ids.missing,
      ids.deleted,
      ids.correction,
      ids.sso,
      ids.registration,
      ids.native,
      ids.demo,
      ids.normal,
    ];
    const batch = await loadWebAccountMirrors(inputs, read);
    expect(batch).toHaveLength(inputs.length);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await loadWebAccountMirrors([], read)).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);

    const byId = new Map(inputs.map((id, index) => [id, batch[index]]));
    expect(byId.get(ids.normal)).toMatchObject({
      outcome: 'snapshot',
      snapshot: {
        mode: 'web_mirror',
        app_user_id: ids.normal,
        source_version: 1_700_000_000_000 + suffix.length,
        passkeys: [expect.objectContaining({ name: 'Parity passkey' })],
      },
    });
    const sso = byId.get(ids.sso);
    if (sso?.outcome !== 'snapshot' || sso.snapshot.status === 'deleted')
      throw new Error('Expected a live SSO mirror snapshot');
    expect(sso.snapshot.sso_authority).toEqual({
      app_organization_id: organization.id,
      workos_connection_id: `connection-${suffix}`,
      workos_organization_id: `organization-${suffix}`,
    });
    expect(byId.get(ids.registration)).toMatchObject({
      outcome: 'snapshot',
      snapshot: {
        verified_identities: expect.arrayContaining([
          expect.objectContaining({
            provider: 'openai',
            provider_subject: `parity-${suffix}`,
            continuity: pair,
          }),
        ]),
      },
    });
    expect(byId.get(ids.bot)).toEqual({
      outcome: 'no_available_account',
      reason: 'account_missing',
    });
    expect(byId.get(ids.missing)).toEqual({
      outcome: 'no_available_account',
      reason: 'account_missing',
    });
    expect(byId.get(ids.native)).toEqual({
      outcome: 'no_available_account',
      reason: 'account_missing',
    });
    expect(byId.get(ids.demo)).toEqual({
      outcome: 'no_available_account',
      reason: 'account_missing',
    });
    expect(byId.get(ids.deleted)).toMatchObject({
      outcome: 'snapshot',
      snapshot: { mode: 'web_mirror', status: 'deleted' },
    });
    expect(byId.get(ids.unverified)).toEqual({
      outcome: 'unverified_primary_email',
      reason: 'unverified_primary_email',
    });
    expect(byId.get(ids.correction)).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'mailbox_proof_correction_pending',
    });

    const singles: WebMirrorSnapshotResult[] = [];
    for (const id of inputs) singles.push(await loadWebAccountMirror(id, read));
    expect(batch).toEqual(singles);
  } finally {
    restoreEnvironment();
    await db
      .delete(uts_mailbox_proof_corrections)
      .where(inArray(uts_mailbox_proof_corrections.user_id, users));
    await db.delete(passkey_credentials).where(inArray(passkey_credentials.kilo_user_id, users));
    await db.delete(user_auth_provider).where(inArray(user_auth_provider.kilo_user_id, users));
    await db
      .delete(uts_web_authority_versions)
      .where(inArray(uts_web_authority_versions.subject, users));
    if (organizationId !== '')
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, organizationId));
    if (organizationId !== '')
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, users));
  }
});

it.each(['budget_exhausted', 'unavailable', 'invalid'] as const)(
  'applies a batch continuity readback %s to the accounts that need it, as a single read does',
  async status => {
    const suffix = randomUUID().slice(0, 8);
    const clientId = `parity-refusal-${suffix}`;
    const restoreEnvironment = stageMirrorBatchEnvironment(clientId);
    const users: string[] = [];
    try {
      const plain = await insertTestUserAndGoogleAuth({
        google_user_email: `plain-${suffix}@plain-${suffix}.example.test`,
        hosted_domain: `plain-${suffix}.example.test`,
      });
      const registration = await insertTestUserAndGoogleAuth({
        google_user_email: `needs-${suffix}@needs-${suffix}.example.test`,
        hosted_domain: `needs-${suffix}.example.test`,
      });
      users.push(plain.id, registration.id);
      const { proof } = openaiProofFixture(registration.google_user_email, clientId, suffix);
      await db.insert(user_auth_provider).values({
        kilo_user_id: registration.id,
        provider: 'openai',
        provider_account_id: proof.providerAccountId,
        email: registration.google_user_email,
        avatar_url: '',
        uts_import_proof: proof,
      });
      const readback =
        status === 'unavailable'
          ? { status, retryAfterMs: 2_000 }
          : status === 'invalid'
            ? { status }
            : { status };
      const read: UtsImportContinuityReader = async () => readback;
      const inputs = [plain.id, registration.id];
      const batch = await loadWebAccountMirrors(inputs, read);
      const singles: WebMirrorSnapshotResult[] = [];
      for (const id of inputs) singles.push(await loadWebAccountMirror(id, read));
      expect(batch).toEqual(singles);
      expect(batch[0]).toMatchObject({ outcome: 'snapshot' });
      expect(batch[1]).toMatchObject(
        status === 'unavailable'
          ? { outcome: 'temporarily_unavailable', retryAfterMs: 2_000 }
          : status === 'invalid'
            ? { outcome: 'unsupported_snapshot', reason: 'uts_registration_evidence_invalid' }
            : { outcome: 'budget_exhausted' }
      );
    } finally {
      restoreEnvironment();
      await db.delete(user_auth_provider).where(inArray(user_auth_provider.kilo_user_id, users));
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, users));
    }
  }
);

it.each(['budget_exhausted', 'unavailable', 'invalid'] as const)(
  'translates a continuity readback %s identically for legacy and mirror snapshot reads',
  async status => {
    const suffix = randomUUID().slice(0, 8);
    const clientId = `readback-parity-${suffix}`;
    const restoreEnvironment = stageMirrorBatchEnvironment(clientId);
    const users: string[] = [];
    try {
      const registration = await insertTestUserAndGoogleAuth({
        google_user_email: `readback-${suffix}@readback-${suffix}.example.test`,
        hosted_domain: `readback-${suffix}.example.test`,
      });
      users.push(registration.id);
      const { proof } = openaiProofFixture(registration.google_user_email, clientId, suffix);
      await db.insert(user_auth_provider).values({
        kilo_user_id: registration.id,
        provider: 'openai',
        provider_account_id: proof.providerAccountId,
        email: registration.google_user_email,
        avatar_url: '',
        uts_import_proof: proof,
      });
      const readback =
        status === 'unavailable'
          ? { status, retryAfterMs: 2_000 }
          : status === 'invalid'
            ? { status }
            : { status };
      const read: UtsImportContinuityReader = async () => readback;
      const expected =
        status === 'unavailable'
          ? {
              outcome: 'temporarily_unavailable',
              reason: 'uts_registration_unavailable',
              retryAfterMs: 2_000,
            }
          : status === 'invalid'
            ? {
                outcome: 'unsupported_snapshot',
                reason: 'uts_registration_evidence_invalid',
              }
            : { outcome: 'budget_exhausted' };
      expect(await loadUtsAccountSnapshot(registration.id, 'manual', read)).toEqual(expected);
      expect(await loadWebAccountMirror(registration.id, read)).toEqual(expected);
      expect(await loadWebAccountMirrors([registration.id], read)).toEqual([expected]);
    } finally {
      restoreEnvironment();
      await db.delete(user_auth_provider).where(inArray(user_auth_provider.kilo_user_id, users));
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, users));
    }
  }
);

it('isolates a continuity readback throw to accounts that need registration', async () => {
  const suffix = randomUUID().slice(0, 8);
  const clientId = `readback-throw-${suffix}`;
  const restoreEnvironment = stageMirrorBatchEnvironment(clientId);
  const users: string[] = [];
  try {
    const plain = await insertTestUserAndGoogleAuth({
      google_user_email: `plain-${suffix}@plain-${suffix}.example.test`,
      hosted_domain: `plain-${suffix}.example.test`,
    });
    const registration = await insertTestUserAndGoogleAuth({
      google_user_email: `needs-${suffix}@needs-${suffix}.example.test`,
      hosted_domain: `needs-${suffix}.example.test`,
    });
    users.push(plain.id, registration.id);
    const { proof } = openaiProofFixture(registration.google_user_email, clientId, suffix);
    await db.insert(user_auth_provider).values({
      kilo_user_id: registration.id,
      provider: 'openai',
      provider_account_id: proof.providerAccountId,
      email: registration.google_user_email,
      avatar_url: '',
      uts_import_proof: proof,
    });
    const error = new Error('continuity readback failed');
    const read: UtsImportContinuityReader = async () => {
      throw error;
    };
    const batch = await loadWebAccountMirrors([plain.id, registration.id], read);
    expect(batch[0]).toMatchObject({ outcome: 'snapshot' });
    expect(batch[1]).toEqual({ outcome: 'read_failed', error });
    await expect(loadWebAccountMirror(registration.id, read)).rejects.toBe(error);
    await expect(loadUtsAccountSnapshot(registration.id, 'manual', read)).rejects.toBe(error);
  } finally {
    restoreEnvironment();
    await db.delete(user_auth_provider).where(inArray(user_auth_provider.kilo_user_id, users));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, users));
  }
});

it('loads ten mirror accounts with a constant number of statements, not one set each', async () => {
  const suffix = randomUUID().slice(0, 8);
  const domain = `mirror-query-${suffix}.example.test`;
  const users = [];
  try {
    for (let index = 0; index < 10; index++)
      users.push(
        await insertTestUserAndGoogleAuth({
          id: `mirror-query-${suffix}-${index}`,
          google_user_email: `query-${index}-${suffix}@${domain}`,
          hosted_domain: domain,
        })
      );
    const read: UtsImportContinuityReader = async () => ({ status: 'read', registrations: {} });
    // Warm the pool and the drizzle session so connection setup is not counted.
    await loadWebAccountMirror(users[0].id, read);

    const query = jest.spyOn(Client.prototype, 'query');
    const before = query.mock.calls.length;
    const results = await loadWebAccountMirrors(
      users.map(user => user.id),
      read
    );
    const batched = query.mock.calls.length - before;
    query.mockRestore();
    expect(results.every(result => result.outcome === 'snapshot')).toBe(true);
    expect(batched).toBeLessThanOrEqual(5);

    const single = jest.spyOn(Client.prototype, 'query');
    const singleBefore = single.mock.calls.length;
    for (const user of users) {
      expect((await loadWebAccountMirror(user.id, read)).outcome).toBe('snapshot');
    }
    const individual = single.mock.calls.length - singleBefore;
    single.mockRestore();
    expect(individual).toBeGreaterThanOrEqual(users.length);
    expect(batched).toBeLessThan(individual);
  } finally {
    await db.delete(user_auth_provider).where(
      inArray(
        user_auth_provider.kilo_user_id,
        users.map(user => user.id)
      )
    );
    await db.delete(kilocode_users).where(
      inArray(
        kilocode_users.id,
        users.map(user => user.id)
      )
    );
  }
});

it('applies a hold committed during the shared readback to only the changed account', async () => {
  const suffix = randomUUID().slice(0, 8);
  const clientId = `parity-readback-${suffix}`;
  const restoreEnvironment = stageMirrorBatchEnvironment(clientId);
  const users: string[] = [];
  try {
    const changed = await insertTestUserAndGoogleAuth({
      google_user_email: `changed-${suffix}@changed-${suffix}.example.test`,
      hosted_domain: `changed-${suffix}.example.test`,
    });
    const unchanged = await insertTestUserAndGoogleAuth({
      google_user_email: `unchanged-${suffix}@unchanged-${suffix}.example.test`,
      hosted_domain: `unchanged-${suffix}.example.test`,
    });
    users.push(changed.id, unchanged.id);
    const changedFixture = openaiProofFixture(changed.google_user_email, clientId, `${suffix}-a`);
    const unchangedFixture = openaiProofFixture(
      unchanged.google_user_email,
      clientId,
      `${suffix}-b`
    );
    await db.insert(user_auth_provider).values([
      {
        kilo_user_id: changed.id,
        provider: 'openai',
        provider_account_id: changedFixture.proof.providerAccountId,
        email: changed.google_user_email,
        avatar_url: '',
        uts_import_proof: changedFixture.proof,
      },
      {
        kilo_user_id: unchanged.id,
        provider: 'openai',
        provider_account_id: unchangedFixture.proof.providerAccountId,
        email: unchanged.google_user_email,
        avatar_url: '',
        uts_import_proof: unchangedFixture.proof,
      },
    ]);
    const read = jest.fn<
      ReturnType<UtsImportContinuityReader>,
      Parameters<UtsImportContinuityReader>
    >(async () => {
      // A mailbox correction commits while the one shared readback is in flight.
      await db.insert(uts_mailbox_proof_corrections).values({
        user_id: changed.id,
        provider: 'google',
        provider_account_id: `google-${changed.id}`,
        expected_verified_email: changed.google_user_email,
        observed_at: sql`now()`,
      });
      return {
        status: 'read',
        registrations: { openai: { status: 'attested', pair: changedFixture.pair } },
      };
    });
    const batch = await loadWebAccountMirrors([changed.id, unchanged.id], read);
    expect(read).toHaveBeenCalledTimes(1);
    expect(batch[0]).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'mailbox_proof_correction_pending',
    });
    expect(batch[1]).toMatchObject({
      outcome: 'snapshot',
      snapshot: {
        app_user_id: unchanged.id,
        verified_identities: expect.arrayContaining([
          expect.objectContaining({
            provider: 'openai',
            continuity: unchangedFixture.pair,
          }),
        ]),
      },
    });
  } finally {
    restoreEnvironment();
    await db
      .delete(uts_mailbox_proof_corrections)
      .where(inArray(uts_mailbox_proof_corrections.user_id, users));
    await db.delete(user_auth_provider).where(inArray(user_auth_provider.kilo_user_id, users));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, users));
  }
});

it('caps provider methods and passkeys per account in one read', async () => {
  const suffix = randomUUID().slice(0, 8);
  const domain = `bounds-${suffix}.example.test`;
  const users: string[] = [];
  try {
    const methodsAtLimit = await insertTestUserAndGoogleAuth({
      google_user_email: `methods-at-${suffix}@${domain}`,
      hosted_domain: domain,
    });
    const methodsOverLimit = await insertTestUserAndGoogleAuth({
      google_user_email: `methods-over-${suffix}@${domain}`,
      hosted_domain: domain,
    });
    const passkeysAtLimit = await insertTestUserAndGoogleAuth({
      google_user_email: `passkeys-at-${suffix}@${domain}`,
      hosted_domain: domain,
    });
    const passkeysOverLimit = await insertTestUserAndGoogleAuth({
      google_user_email: `passkeys-over-${suffix}@${domain}`,
      hosted_domain: domain,
    });
    users.push(methodsAtLimit.id, methodsOverLimit.id, passkeysAtLimit.id, passkeysOverLimit.id);
    const github = (id: string, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        kilo_user_id: id,
        provider: 'github' as const,
        provider_account_id: `${id}-github-${index}`,
        email: `github-${index}-${suffix}@example.test`,
        avatar_url: '',
      }));
    // The Google row counts too: 32 methods sits at the cap, 40 goes over it.
    await db
      .insert(user_auth_provider)
      .values([...github(methodsAtLimit.id, 31), ...github(methodsOverLimit.id, 39)]);
    const passkey = (id: string, index: number) => ({
      kilo_user_id: id,
      credential_id: randomBytes(32).toString('base64url'),
      public_key: randomBytes(64).toString('base64url'),
      sign_count: 0,
      transports: ['internal'],
      device_type: 'multiDevice' as const,
      backed_up: true,
      name: `Bound passkey ${index}`,
    });
    await db
      .insert(passkey_credentials)
      .values(
        Array.from({ length: UTS_WEB_MIRROR_PASSKEY_LIMIT }, (_, index) =>
          passkey(passkeysAtLimit.id, index)
        )
      );
    await db
      .insert(passkey_credentials)
      .values(
        Array.from({ length: UTS_WEB_MIRROR_PASSKEY_LIMIT + 5 }, (_, index) =>
          passkey(passkeysOverLimit.id, index)
        )
      );

    const read: UtsImportContinuityReader = async () => ({ status: 'read', registrations: {} });
    const inputs = [
      methodsAtLimit.id,
      methodsOverLimit.id,
      passkeysAtLimit.id,
      passkeysOverLimit.id,
    ];
    // Capture the batched read's query results, then group the transferred rows by owner.
    const execute = jest.spyOn(db, 'execute');
    let batch: WebMirrorAccountRead[] = [];
    const settled: unknown[] = [];
    try {
      batch = await loadWebAccountMirrors(inputs, read);
      for (const entry of execute.mock.results) {
        if (entry.type === 'return') settled.push(await Promise.resolve(entry.value));
      }
    } finally {
      execute.mockRestore();
    }
    expect(batch[0]).toMatchObject({ outcome: 'snapshot' });
    expect(batch[1]).toEqual({
      outcome: 'unsupported_snapshot',
      reason: 'too_many_identities',
    });
    expect(batch[2]).toMatchObject({ outcome: 'snapshot' });
    expect(batch[3]).toEqual({ outcome: 'unsupported_snapshot', reason: 'too_many_passkeys' });
    for (const [index, id] of inputs.entries()) {
      expect(await loadWebAccountMirror(id, read)).toEqual(batch[index]);
    }

    // The database itself transfers exactly the deciding row set per owner, not every row.
    const transferred = settled.flatMap(value => {
      if (typeof value !== 'object' || value === null || !('rows' in value)) return [];
      return Array.isArray(value.rows) ? value.rows : [];
    });
    const owners = new Map<string, { methods: number; passkeys: number }>();
    for (const row of transferred) {
      if (typeof row !== 'object' || row === null) continue;
      if ('owner_id' in row && typeof row.owner_id === 'string') {
        const counts = owners.get(row.owner_id) ?? { methods: 0, passkeys: 0 };
        if ('methods' in row && Array.isArray(row.methods)) counts.methods += row.methods.length;
        if ('passkeys' in row && Array.isArray(row.passkeys))
          counts.passkeys += row.passkeys.length;
        owners.set(row.owner_id, counts);
      }
    }
    expect(owners.get(methodsOverLimit.id)?.methods).toBe(33);
    expect(owners.get(passkeysOverLimit.id)?.passkeys).toBe(UTS_WEB_MIRROR_PASSKEY_LIMIT + 1);
  } finally {
    await db.delete(passkey_credentials).where(inArray(passkey_credentials.kilo_user_id, users));
    await db.delete(user_auth_provider).where(inArray(user_auth_provider.kilo_user_id, users));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, users));
  }
});
