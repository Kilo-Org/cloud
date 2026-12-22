import '@/tests/setup/mock-device-session-realtime';
import { randomUUID } from 'node:crypto';
import {
  cloud_agent_webhook_triggers,
  device_sessions,
  kilocode_users,
  magic_link_tokens,
  openai_chatgpt_connections,
  organization_memberships,
  organizations,
  passkey_credentials,
  passkey_management_authorizations,
  passkey_sign_in_tickets,
  pending_auth_links,
  platform_bot_grants,
  user_activity_tokens,
  user_auth_provider,
  user_push_tokens,
  webhook_trigger_deletion_outbox,
  uts_account_import_outbox,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import type * as WebAuthorityHoldModule from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { loadWebAccountMirror } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { drainWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { utsRecoveryState } from './uts-recovery-state';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { sealedOpenAiChatGptConnectionColumns } from '@kilocode/web-shared/tests/helpers/openai-chatgpt-connection.helper';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
import { createPendingLink } from '@/lib/auth/pending-link';
import { RecoveryMailboxOwnedElsewhereError, resetAccountToMagicLink } from './account-recovery';
import {
  deleteWorkerTrigger,
  getWorkerTrigger,
  isWebhookAgentConfigured,
} from '@/lib/webhook-agent/webhook-agent-client';
import {
  dispatchWebhookTriggerDeletions,
  INLINE_TRIGGER_DELETION_LIMIT,
} from '@/lib/webhook-agent/trigger-deletion-outbox';

jest.mock('@/lib/webhook-agent/webhook-agent-client', () => ({
  deleteWorkerTrigger: jest.fn(async () => ({ success: true })),
  getWorkerTrigger: jest.fn(async () => ({ found: false })),
  isWebhookAgentConfigured: jest.fn(() => true),
}));

// The real hold reserves, re-plans and commits against the database; only the UTS round trip is a
// stand-in that prepares every request.
jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-hold', () => {
  const actual = jest.requireActual<typeof WebAuthorityHoldModule>(
    '@kilocode/web-shared/lib/uts-bff/web-authority-hold'
  );
  return {
    ...actual,
    runHeldWebAuthorityMutation: jest.fn(
      (mutation: Parameters<typeof actual.runHeldWebAuthorityMutation>[0]) =>
        actual.runHeldWebAuthorityMutation(mutation, {
          ready: async () => true,
          command: async (action, request) => {
            if (action === 'prepare') await mockOnPrepare?.();
            return {
              outcome: action === 'prepare' ? 'prepared' : 'committed',
              intent_id: request.intent_id,
              batch_digest: 'b'.repeat(64),
              applied_count: 0,
            };
          },
          cancel: async () => null,
          effect: async () => true,
        })
    ),
  };
});

const authoritySubjects: string[] = [];
let mockOnPrepare: (() => Promise<void>) | undefined;

async function withAuthority<T>(work: () => Promise<T>) {
  const previous = process.env;
  process.env = { ...previous, UTS_BROWSER_SESSIONS: 'on', UTS_WEB_AUTHORITY_HOLD: 'on' };
  try {
    return await work();
  } finally {
    process.env = previous;
  }
}

afterEach(async () => {
  mockOnPrepare = undefined;
  jest.mocked(deleteWorkerTrigger).mockReset();
  jest.mocked(deleteWorkerTrigger).mockResolvedValue({ success: true });
  jest.mocked(getWorkerTrigger).mockReset();
  jest.mocked(getWorkerTrigger).mockResolvedValue({ found: false });
  jest.mocked(isWebhookAgentConfigured).mockReset();
  jest.mocked(isWebhookAgentConfigured).mockReturnValue(true);
  const subjects = authoritySubjects.splice(0);
  if (subjects.length === 0) return;
  await db
    .delete(uts_account_import_outbox)
    .where(inArray(uts_account_import_outbox.user_id, subjects));
  await db
    .delete(uts_web_authority_outbox)
    .where(inArray(uts_web_authority_outbox.subject, subjects));
  await db
    .delete(uts_web_authority_intents)
    .where(inArray(uts_web_authority_intents.subject, subjects));
  await db
    .delete(uts_web_authority_versions)
    .where(inArray(uts_web_authority_versions.subject, subjects));
  const memberships = await db
    .select({ organizationId: organization_memberships.organization_id })
    .from(organization_memberships)
    .where(inArray(organization_memberships.kilo_user_id, subjects));
  const organizationIds = memberships.map(row => row.organizationId);
  await db
    .delete(webhook_trigger_deletion_outbox)
    .where(
      organizationIds.length > 0
        ? or(
            inArray(webhook_trigger_deletion_outbox.user_id, subjects),
            inArray(webhook_trigger_deletion_outbox.organization_id, organizationIds)
          )
        : inArray(webhook_trigger_deletion_outbox.user_id, subjects)
    );
});

async function insertRecoverableAccount({ withEmailMethod }: { withEmailMethod: boolean }) {
  const user = await insertTestUser({ google_user_email: `Owner-${randomUUID()}@Example.com` });
  authoritySubjects.push(user.id);
  const mailbox = user.google_user_email.toLowerCase();
  await db.insert(user_auth_provider).values([
    {
      kilo_user_id: user.id,
      provider: 'google',
      provider_account_id: `google-${user.id}`,
      email: user.google_user_email,
      avatar_url: '',
    },
    ...(withEmailMethod
      ? [
          {
            kilo_user_id: user.id,
            provider: 'email' as const,
            provider_account_id: mailbox,
            email: mailbox,
            avatar_url: '',
          },
        ]
      : []),
  ]);
  await db.insert(passkey_credentials).values({
    kilo_user_id: user.id,
    credential_id: `credential-${user.id}`,
    public_key: 'public-key',
  });
  return { user, mailbox };
}

function methodsOf(userId: string) {
  return db
    .select({
      provider: user_auth_provider.provider,
      provider_account_id: user_auth_provider.provider_account_id,
      email: user_auth_provider.email,
      avatar_url: user_auth_provider.avatar_url,
      created_at: user_auth_provider.created_at,
    })
    .from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, userId));
}

/** The reset marks the account copy pending, and the snapshot it sends lists only the mailbox. */
async function expectMailboxOnlyMirror(userId: string, mailbox: string) {
  const [version] = await db
    .select({
      source_version: uts_web_authority_versions.source_version,
      last_invalidating_version: uts_web_authority_versions.last_invalidating_version,
    })
    .from(uts_web_authority_versions)
    .where(eq(uts_web_authority_versions.subject, userId));
  expect(version?.last_invalidating_version).toBe(version?.source_version);
  const [copy] = await db
    .select({
      status: uts_account_import_outbox.status,
      source_version: uts_account_import_outbox.source_version,
    })
    .from(uts_account_import_outbox)
    .where(eq(uts_account_import_outbox.user_id, userId));
  expect(copy).toEqual({ status: 'pending', source_version: version?.source_version });
  // The reset carries the whole method set, so the copy waits until UTS settled it.
  expect(await withAuthority(() => loadWebAccountMirror(userId))).toEqual({
    outcome: 'unsupported_snapshot',
    reason: 'authority_effect_pending',
  });
  await db.delete(uts_web_authority_outbox).where(eq(uts_web_authority_outbox.subject, userId));
  const mirror = await withAuthority(() => loadWebAccountMirror(userId));
  if (mirror.outcome !== 'snapshot' || mirror.snapshot.status === 'deleted') {
    throw new Error(`expected a live mirror snapshot, got ${mirror.outcome}`);
  }
  expect(mirror.snapshot).toMatchObject({
    passkeys: [],
    source_version: Number(version?.source_version),
  });
  expect(mirror.snapshot.verified_identities).toEqual([
    expect.objectContaining({
      provider: 'email',
      provider_subject: mailbox,
      verified_email: mailbox,
    }),
  ]);
}

function outboxKinds(subject: string) {
  return db
    .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
    .from(uts_web_authority_outbox)
    .where(eq(uts_web_authority_outbox.subject, subject));
}

const resetOf = (mailbox: string) => ({
  kind: 'credential-reset',
  body: { actor: 'system:account-recovery', primary_email: mailbox },
});

async function insertEmailMethod(userId: string, address: string) {
  await db.insert(user_auth_provider).values({
    kilo_user_id: userId,
    provider: 'email',
    provider_account_id: address,
    email: address,
    avatar_url: '',
  });
}

async function enrollHeld(userId: string) {
  await db
    .insert(uts_web_authority_versions)
    .values({ stream: 'user', subject: userId, source_version: 40, hold_required: true });
}

async function committedIntent(userId: string) {
  const [intent] = await db
    .select({
      phase: uts_web_authority_intents.phase,
      request: uts_web_authority_intents.request,
    })
    .from(uts_web_authority_intents)
    .where(eq(uts_web_authority_intents.subject, userId));
  return intent;
}

describe('the sign-in method a reset leaves', () => {
  it('keeps the existing email method and queues no standalone credential removal', async () => {
    const { user, mailbox } = await insertRecoverableAccount({ withEmailMethod: true });
    const [kept] = (await methodsOf(user.id)).filter(row => row.provider === 'email');

    const result = await withAuthority(() => resetAccountToMagicLink(user.id));

    expect(result).toMatchObject({ removedProviders: ['google'], removedPasskeyCount: 1 });
    expect(await methodsOf(user.id)).toEqual([
      {
        provider: 'email',
        provider_account_id: mailbox,
        email: mailbox,
        avatar_url: '',
        created_at: kept?.created_at,
      },
    ]);
    expect(await outboxKinds(user.id)).toEqual([resetOf(mailbox)]);
    await expectMailboxOnlyMirror(user.id, mailbox);
  });

  it('adds the email method for the primary mailbox when the account had none', async () => {
    const { user, mailbox } = await insertRecoverableAccount({ withEmailMethod: false });

    const result = await withAuthority(() => resetAccountToMagicLink(user.id));

    expect(result).toMatchObject({ removedProviders: ['google'] });
    expect(await methodsOf(user.id)).toEqual([
      expect.objectContaining({ provider: 'email', provider_account_id: mailbox, email: mailbox }),
    ]);
    expect(await outboxKinds(user.id)).toEqual([resetOf(mailbox)]);
    await expectMailboxOnlyMirror(user.id, mailbox);
  });

  it('commits a held reset with the credential reset as its only effect', async () => {
    const { user, mailbox } = await insertRecoverableAccount({ withEmailMethod: false });
    await enrollHeld(user.id);

    await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.toMatchObject({
      removedProviders: ['google'],
      removedPasskeyCount: 1,
    });

    expect(await methodsOf(user.id)).toEqual([
      expect.objectContaining({ provider: 'email', provider_account_id: mailbox }),
    ]);
    const intent = await committedIntent(user.id);
    expect(intent?.phase).toBe('committed');
    expect(intent?.request).toMatchObject({
      effects: [
        {
          kind: 'credential-reset',
          body: expect.objectContaining({
            actor: 'system:account-recovery',
            primary_email: mailbox,
          }),
        },
      ],
    });
    const [version] = await db
      .select({ source_version: uts_web_authority_versions.source_version })
      .from(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, user.id));
    expect(version?.source_version).toBe(41);
  });

  it('refuses to take the email method another account signs in with', async () => {
    const { user, mailbox } = await insertRecoverableAccount({ withEmailMethod: false });
    const other = await insertTestUser();
    await db.insert(user_auth_provider).values({
      kilo_user_id: other.id,
      provider: 'email',
      provider_account_id: mailbox,
      email: mailbox,
      avatar_url: '',
    });

    await expect(withAuthority(() => resetAccountToMagicLink(user.id))).rejects.toBeInstanceOf(
      RecoveryMailboxOwnedElsewhereError
    );

    expect((await methodsOf(user.id)).map(row => row.provider)).toEqual(['google']);
    expect((await methodsOf(other.id)).map(row => row.provider)).toEqual(['email']);
    expect(await outboxKinds(user.id)).toEqual([]);
  });

  it('refuses the email method another account holds under another spelling', async () => {
    const { user, mailbox } = await insertRecoverableAccount({ withEmailMethod: false });
    const other = await insertTestUser();
    await insertEmailMethod(other.id, mailbox.toUpperCase());

    await expect(withAuthority(() => resetAccountToMagicLink(user.id))).rejects.toBeInstanceOf(
      RecoveryMailboxOwnedElsewhereError
    );

    expect((await methodsOf(user.id)).map(row => row.provider)).toEqual(['google']);
    expect(await outboxKinds(user.id)).toEqual([]);
  });

  it('refuses an email method another account creates while the reset runs', async () => {
    const { user } = await insertRecoverableAccount({ withEmailMethod: false });
    const other = await insertTestUser();
    const name = `claim_mailbox_${randomUUID().replaceAll('-', '')}`;
    // Fires on the reset's own insert, after its row lock found no method to lock.
    await db.execute(
      sql.raw(
        `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ` +
          `INSERT INTO user_auth_provider (kilo_user_id, provider, provider_account_id, email, avatar_url) ` +
          `VALUES ('${other.id}', 'email', NEW.provider_account_id, NEW.email, ''); RETURN NEW; END $$`
      )
    );
    await db.execute(
      sql.raw(
        `CREATE TRIGGER ${name} BEFORE INSERT ON user_auth_provider FOR EACH ROW ` +
          `WHEN (NEW.kilo_user_id = '${user.id}' AND NEW.provider = 'email') EXECUTE FUNCTION ${name}()`
      )
    );
    try {
      await expect(withAuthority(() => resetAccountToMagicLink(user.id))).rejects.toBeInstanceOf(
        RecoveryMailboxOwnedElsewhereError
      );
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER ${name} ON user_auth_provider`));
      await db.execute(sql.raw(`DROP FUNCTION ${name}()`));
    }

    expect((await methodsOf(user.id)).map(row => row.provider)).toEqual(['google']);
    expect(await outboxKinds(user.id)).toEqual([]);
  });

  it('completes a held reset when the mailbox is claimed after UTS prepared it', async () => {
    const { user, mailbox } = await insertRecoverableAccount({ withEmailMethod: false });
    const other = await insertTestUser();
    await enrollHeld(user.id);
    mockOnPrepare = () => insertEmailMethod(other.id, mailbox);

    await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.toMatchObject({
      removedProviders: ['google'],
      removedPasskeyCount: 1,
    });

    expect(await methodsOf(user.id)).toEqual([]);
    expect(await committedIntent(user.id)).toMatchObject({
      phase: 'committed',
      request: { effects: [expect.objectContaining({ kind: 'credential-reset' })] },
    });
  });

  it('shows the account as quarantined when UTS refuses the reset', async () => {
    const { user } = await insertRecoverableAccount({ withEmailMethod: false });
    await withAuthority(() => resetAccountToMagicLink(user.id));

    await expect(
      withAuthority(() =>
        drainWebAuthority({
          send: async row => {
            expect(row.kind).toBe('credential-reset');
            return { state: 'dead', reason: 'credential_recovery_required' };
          },
        })
      )
    ).resolves.toMatchObject({ dead: 1 });

    expect(await utsRecoveryState(user.id)).toBe('quarantined');
  });
});

it('schedules close-all only after the recovery commits device revocation', async () => {
  const user = await insertTestUser();
  const [device] = await db
    .insert(device_sessions)
    .values({ kilo_user_id: user.id })
    .returning({ id: device_sessions.id });
  const schedule = jest.mocked(scheduleDeviceSessionRealtimeClose);
  schedule.mockImplementationOnce(async () => {
    const [row] = await db
      .select({ revokedAt: device_sessions.revoked_at })
      .from(device_sessions)
      .where(eq(device_sessions.id, device.id));
    expect(row?.revokedAt).not.toBeNull();
  });
  await expect(resetAccountToMagicLink(user.id)).resolves.toMatchObject({
    revokedDeviceSessionCount: 1,
  });
  expect(schedule).toHaveBeenCalledWith({ kiloUserId: user.id });
});

it('retires mixed-case and unowned +tag tokens but preserves a token for a distinct account', async () => {
  const user = await insertTestUser({ google_user_email: 'user@example.com' });
  await insertTestUser({ google_user_email: 'User+Other@Example.com' });
  const tokenHashes = [
    'mixed-case-link',
    'plus-tag-code',
    'other-account-link',
    'other-mailbox-link',
  ];
  const futureDate = new Date(Date.now() + 1000 * 60 * 60).toISOString();
  await db.insert(magic_link_tokens).values([
    {
      token_hash: 'mixed-case-link',
      email: 'User@Example.com',
      expires_at: futureDate,
      purpose: 'magic_link',
    },
    {
      token_hash: 'plus-tag-code',
      email: 'user+tag@example.com',
      expires_at: futureDate,
      purpose: 'sign_in_code',
      challenge_id: crypto.randomUUID(),
    },
    {
      token_hash: 'other-account-link',
      email: 'user+other@example.com',
      expires_at: futureDate,
      purpose: 'magic_link',
    },
    {
      token_hash: 'other-mailbox-link',
      email: 'other@example.com',
      expires_at: futureDate,
      purpose: 'magic_link',
    },
  ]);

  await expect(resetAccountToMagicLink(user.id)).resolves.not.toBeNull();

  const remaining = await db
    .select({ token_hash: magic_link_tokens.token_hash })
    .from(magic_link_tokens)
    .where(inArray(magic_link_tokens.token_hash, tokenHashes));
  expect(remaining.map(row => row.token_hash).sort()).toEqual([
    'other-account-link',
    'other-mailbox-link',
  ]);
});

it('deletes claimed pending links so a pre-reset claim cannot reattach a provider', async () => {
  const user = await insertTestUser();
  const { pendingLink } = await createPendingLink({
    kiloUserId: user.id,
    kind: 'existing_account',
    identity: {
      google_user_email: user.google_user_email,
      google_user_name: 'Claimed',
      google_user_image_url: '',
      hosted_domain: null,
      provider: 'github',
      provider_account_id: 'claimed-github-account',
    },
    emailCodeAllowed: true,
  });
  // The claim already spent the row before the reset lands.
  await db
    .update(pending_auth_links)
    .set({ consumed_at: new Date().toISOString() })
    .where(eq(pending_auth_links.id, pendingLink.id));

  await expect(resetAccountToMagicLink(user.id)).resolves.not.toBeNull();

  const remaining = await db
    .select({ id: pending_auth_links.id })
    .from(pending_auth_links)
    .where(eq(pending_auth_links.kilo_user_id, user.id));
  expect(remaining).toEqual([]);
});

it('deletes personal webhook triggers but preserves organization and other users triggers', async () => {
  const { user } = await insertRecoverableAccount({ withEmailMethod: true });
  const other = await insertTestUser();
  const [org] = await db
    .insert(organizations)
    .values({ name: `recovery-org-${randomUUID()}` })
    .returning({ id: organizations.id });
  await db.insert(cloud_agent_webhook_triggers).values([
    {
      trigger_id: `personal-${randomUUID()}`,
      user_id: user.id,
      github_repo: 'owner/repo',
    },
    {
      trigger_id: `other-${randomUUID()}`,
      user_id: other.id,
      github_repo: 'owner/repo',
    },
    {
      trigger_id: `organization-${randomUUID()}`,
      organization_id: org.id,
      github_repo: 'owner/repo',
    },
  ]);
  const [personal] = await db
    .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
    .from(cloud_agent_webhook_triggers)
    .where(eq(cloud_agent_webhook_triggers.user_id, user.id));

  await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();

  const remainingPersonal = await db
    .select({ id: cloud_agent_webhook_triggers.id })
    .from(cloud_agent_webhook_triggers)
    .where(eq(cloud_agent_webhook_triggers.user_id, user.id));
  const remainingOther = await db
    .select({ id: cloud_agent_webhook_triggers.id })
    .from(cloud_agent_webhook_triggers)
    .where(eq(cloud_agent_webhook_triggers.user_id, other.id));
  const remainingOrg = await db
    .select({ id: cloud_agent_webhook_triggers.id })
    .from(cloud_agent_webhook_triggers)
    .where(eq(cloud_agent_webhook_triggers.organization_id, org.id));
  expect(remainingPersonal).toEqual([]);
  expect(remainingOther).toHaveLength(1);
  expect(remainingOrg).toHaveLength(1);
  expect(jest.mocked(deleteWorkerTrigger)).toHaveBeenCalledTimes(1);
  expect(jest.mocked(deleteWorkerTrigger)).toHaveBeenCalledWith(
    user.id,
    undefined,
    personal?.triggerId
  );
});

it('deletes organization triggers that run as the recovered user and preserves other organization triggers', async () => {
  const { user } = await insertRecoverableAccount({ withEmailMethod: true });
  const other = await insertTestUser();
  const [org] = await db
    .insert(organizations)
    .values({ name: `recovery-org-${randomUUID()}` })
    .returning({ id: organizations.id });
  await db.insert(organization_memberships).values({
    organization_id: org.id,
    kilo_user_id: user.id,
    role: 'member',
  });
  const runAsUserId = `run-as-user-${randomUUID()}`;
  const runAsOtherId = `run-as-other-${randomUUID()}`;
  const orgBotId = `org-bot-${randomUUID()}`;
  await db.insert(cloud_agent_webhook_triggers).values([
    {
      trigger_id: runAsUserId,
      organization_id: org.id,
      github_repo: 'owner/repo',
      execution_user_id: user.id,
      runs_as_creator: true,
    },
    {
      trigger_id: runAsOtherId,
      organization_id: org.id,
      github_repo: 'owner/repo',
      execution_user_id: other.id,
      runs_as_creator: true,
    },
    {
      trigger_id: orgBotId,
      organization_id: org.id,
      github_repo: 'owner/repo',
      runs_as_creator: false,
    },
  ]);

  await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();

  const remaining = await db
    .select({
      triggerId: cloud_agent_webhook_triggers.trigger_id,
      executionUserId: cloud_agent_webhook_triggers.execution_user_id,
    })
    .from(cloud_agent_webhook_triggers)
    .where(eq(cloud_agent_webhook_triggers.organization_id, org.id));
  expect(remaining.map(row => row.triggerId).sort()).toEqual([orgBotId, runAsOtherId].sort());
  expect(jest.mocked(getWorkerTrigger)).not.toHaveBeenCalled();
  expect(jest.mocked(deleteWorkerTrigger)).toHaveBeenCalledTimes(1);
  expect(jest.mocked(deleteWorkerTrigger)).toHaveBeenCalledWith(undefined, org.id, runAsUserId);
});

it('does not consult the worker for organization-run triggers recorded at creation', async () => {
  const { user } = await insertRecoverableAccount({ withEmailMethod: false });
  const [org] = await db
    .insert(organizations)
    .values({ name: `recovery-org-${randomUUID()}` })
    .returning({ id: organizations.id });
  await db.insert(organization_memberships).values({
    organization_id: org.id,
    kilo_user_id: user.id,
    role: 'member',
  });
  const orgBotId = `org-bot-${randomUUID()}`;
  await db.insert(cloud_agent_webhook_triggers).values({
    trigger_id: orgBotId,
    organization_id: org.id,
    github_repo: 'owner/repo',
    runs_as_creator: false,
  });
  jest.mocked(isWebhookAgentConfigured).mockReturnValue(false);

  await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();

  expect(jest.mocked(getWorkerTrigger)).not.toHaveBeenCalled();
  expect(jest.mocked(deleteWorkerTrigger)).not.toHaveBeenCalled();
  const remaining = await db
    .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
    .from(cloud_agent_webhook_triggers)
    .where(eq(cloud_agent_webhook_triggers.organization_id, org.id));
  expect(remaining).toEqual([{ triggerId: orgBotId }]);
});

it('resolves organization triggers created before the execution user was recorded', async () => {
  const { user } = await insertRecoverableAccount({ withEmailMethod: true });
  const other = await insertTestUser();
  const [org] = await db
    .insert(organizations)
    .values({ name: `recovery-org-${randomUUID()}` })
    .returning({ id: organizations.id });
  await db.insert(organization_memberships).values({
    organization_id: org.id,
    kilo_user_id: user.id,
    role: 'member',
  });
  const legacyRunAsUserId = `legacy-run-as-user-${randomUUID()}`;
  const legacyOtherId = `legacy-other-${randomUUID()}`;
  await db.insert(cloud_agent_webhook_triggers).values([
    {
      trigger_id: legacyRunAsUserId,
      organization_id: org.id,
      github_repo: 'owner/repo',
    },
    {
      trigger_id: legacyOtherId,
      organization_id: org.id,
      github_repo: 'owner/repo',
    },
  ]);
  jest.mocked(getWorkerTrigger).mockImplementation(async (_userId, _organizationId, triggerId) => {
    if (triggerId === legacyRunAsUserId) {
      return {
        found: true,
        config: { executionUserId: user.id } as never,
      };
    }
    if (triggerId === legacyOtherId) {
      return {
        found: true,
        config: { executionUserId: other.id } as never,
      };
    }
    return { found: false };
  });

  await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();

  const remaining = await db
    .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
    .from(cloud_agent_webhook_triggers)
    .where(eq(cloud_agent_webhook_triggers.organization_id, org.id));
  expect(remaining.map(row => row.triggerId)).toEqual([legacyOtherId]);
  expect(jest.mocked(getWorkerTrigger)).toHaveBeenCalledWith(undefined, org.id, legacyRunAsUserId);
  expect(jest.mocked(deleteWorkerTrigger)).toHaveBeenCalledWith(
    undefined,
    org.id,
    legacyRunAsUserId
  );
});

it('refuses recovery when a legacy organization trigger cannot be resolved', async () => {
  const { user } = await insertRecoverableAccount({ withEmailMethod: false });
  const [org] = await db
    .insert(organizations)
    .values({ name: `recovery-org-${randomUUID()}` })
    .returning({ id: organizations.id });
  await db.insert(organization_memberships).values({
    organization_id: org.id,
    kilo_user_id: user.id,
    role: 'member',
  });
  const unverifiedTriggerId = `legacy-unverified-${randomUUID()}`;
  await db.insert(cloud_agent_webhook_triggers).values({
    trigger_id: unverifiedTriggerId,
    organization_id: org.id,
    github_repo: 'owner/repo',
  });
  jest.mocked(getWorkerTrigger).mockResolvedValueOnce({
    found: 'error',
    error: 'worker unavailable',
    status: 503,
  });

  await expect(withAuthority(() => resetAccountToMagicLink(user.id))).rejects.toThrow(
    'Unable to resolve the execution user of organization trigger'
  );

  expect(jest.mocked(deleteWorkerTrigger)).not.toHaveBeenCalled();
  expect((await methodsOf(user.id)).map(row => row.provider)).toEqual(['google']);
  const remaining = await db
    .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
    .from(cloud_agent_webhook_triggers)
    .where(eq(cloud_agent_webhook_triggers.organization_id, org.id));
  expect(remaining).toEqual([{ triggerId: unverifiedTriggerId }]);
});

it('refuses recovery when a legacy organization trigger cannot be checked', async () => {
  const { user } = await insertRecoverableAccount({ withEmailMethod: false });
  const [org] = await db
    .insert(organizations)
    .values({ name: `recovery-org-${randomUUID()}` })
    .returning({ id: organizations.id });
  await db.insert(organization_memberships).values({
    organization_id: org.id,
    kilo_user_id: user.id,
    role: 'member',
  });
  const unverifiedTriggerId = `legacy-unchecked-${randomUUID()}`;
  await db.insert(cloud_agent_webhook_triggers).values({
    trigger_id: unverifiedTriggerId,
    organization_id: org.id,
    github_repo: 'owner/repo',
  });
  jest.mocked(getWorkerTrigger).mockRejectedValueOnce(new Error('network down'));

  await expect(withAuthority(() => resetAccountToMagicLink(user.id))).rejects.toThrow(
    'Unable to resolve the execution user of organization trigger'
  );

  expect(jest.mocked(deleteWorkerTrigger)).not.toHaveBeenCalled();
  expect((await methodsOf(user.id)).map(row => row.provider)).toEqual(['google']);
});

it('refuses recovery when legacy organization triggers exist without a webhook agent', async () => {
  const { user } = await insertRecoverableAccount({ withEmailMethod: false });
  const [org] = await db
    .insert(organizations)
    .values({ name: `recovery-org-${randomUUID()}` })
    .returning({ id: organizations.id });
  await db.insert(organization_memberships).values({
    organization_id: org.id,
    kilo_user_id: user.id,
    role: 'member',
  });
  await db.insert(cloud_agent_webhook_triggers).values({
    trigger_id: `legacy-unconfigured-${randomUUID()}`,
    organization_id: org.id,
    github_repo: 'owner/repo',
  });
  jest.mocked(isWebhookAgentConfigured).mockReturnValue(false);

  await expect(withAuthority(() => resetAccountToMagicLink(user.id))).rejects.toThrow(
    'Unable to resolve the execution user of organization triggers'
  );

  expect(jest.mocked(deleteWorkerTrigger)).not.toHaveBeenCalled();
  expect((await methodsOf(user.id)).map(row => row.provider)).toEqual(['google']);
});

it('dispatches newly queued trigger deletions ahead of older pending outbox rows', async () => {
  const { user } = await insertRecoverableAccount({ withEmailMethod: true });
  await db.insert(webhook_trigger_deletion_outbox).values(
    Array.from({ length: INLINE_TRIGGER_DELETION_LIMIT }, (_, index) => ({
      user_id: user.id,
      trigger_id: `older-pending-${randomUUID()}`,
      created_at: new Date(Date.now() - 60_000 - index).toISOString(),
    }))
  );
  const newTriggerId = `personal-${randomUUID()}`;
  await db.insert(cloud_agent_webhook_triggers).values({
    trigger_id: newTriggerId,
    user_id: user.id,
    github_repo: 'owner/repo',
  });

  await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();

  expect(jest.mocked(deleteWorkerTrigger)).toHaveBeenCalledWith(user.id, undefined, newTriggerId);
});

it('queues worker deletions when the webhook agent is not configured or a deletion fails', async () => {
  const { user } = await insertRecoverableAccount({ withEmailMethod: true });
  const firstTriggerId = `personal-${randomUUID()}`;
  await db.insert(cloud_agent_webhook_triggers).values({
    trigger_id: firstTriggerId,
    user_id: user.id,
    github_repo: 'owner/repo',
  });
  jest.mocked(isWebhookAgentConfigured).mockReturnValue(false);

  await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();
  expect(jest.mocked(deleteWorkerTrigger)).not.toHaveBeenCalled();
  const [notConfigured] = await db
    .select({
      status: webhook_trigger_deletion_outbox.status,
      attempts: webhook_trigger_deletion_outbox.attempts,
      triggerId: webhook_trigger_deletion_outbox.trigger_id,
    })
    .from(webhook_trigger_deletion_outbox)
    .where(eq(webhook_trigger_deletion_outbox.user_id, user.id));
  expect(notConfigured).toEqual({ status: 'pending', attempts: 0, triggerId: firstTriggerId });

  const second = await insertRecoverableAccount({ withEmailMethod: true });
  const secondTriggerId = `personal-${randomUUID()}`;
  await db.insert(cloud_agent_webhook_triggers).values({
    trigger_id: secondTriggerId,
    user_id: second.user.id,
    github_repo: 'owner/repo',
  });
  jest.mocked(isWebhookAgentConfigured).mockReturnValue(true);
  jest.mocked(deleteWorkerTrigger).mockRejectedValueOnce(new Error('worker unavailable'));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    await expect(
      withAuthority(() => resetAccountToMagicLink(second.user.id))
    ).resolves.not.toBeNull();
  } finally {
    warn.mockRestore();
  }
  const remaining = await db
    .select({ id: cloud_agent_webhook_triggers.id })
    .from(cloud_agent_webhook_triggers)
    .where(eq(cloud_agent_webhook_triggers.user_id, second.user.id));
  expect(remaining).toEqual([]);
  const [retryRow] = await db
    .select({
      status: webhook_trigger_deletion_outbox.status,
      attempts: webhook_trigger_deletion_outbox.attempts,
      lastError: webhook_trigger_deletion_outbox.last_error,
      triggerId: webhook_trigger_deletion_outbox.trigger_id,
    })
    .from(webhook_trigger_deletion_outbox)
    .where(eq(webhook_trigger_deletion_outbox.user_id, second.user.id));
  expect(retryRow).toEqual({
    status: 'pending',
    attempts: 1,
    lastError: 'worker unavailable',
    triggerId: secondTriggerId,
  });

  await expect(
    withAuthority(() => resetAccountToMagicLink(second.user.id))
  ).resolves.not.toBeNull();
  expect(jest.mocked(deleteWorkerTrigger)).toHaveBeenCalledWith(
    second.user.id,
    undefined,
    secondTriggerId
  );
  const [delivered] = await db
    .select({ status: webhook_trigger_deletion_outbox.status })
    .from(webhook_trigger_deletion_outbox)
    .where(eq(webhook_trigger_deletion_outbox.user_id, second.user.id));
  expect(delivered?.status).toBe('delivered');

  await expect(dispatchWebhookTriggerDeletions()).resolves.toMatchObject({ delivered: 1 });
  expect(jest.mocked(deleteWorkerTrigger)).toHaveBeenCalledWith(user.id, undefined, firstTriggerId);
});

it('does not delete personal triggers or call the worker when recovery rolls back', async () => {
  const { user, mailbox } = await insertRecoverableAccount({ withEmailMethod: false });
  const other = await insertTestUser();
  await insertEmailMethod(other.id, mailbox);
  await db.insert(cloud_agent_webhook_triggers).values({
    trigger_id: `personal-${randomUUID()}`,
    user_id: user.id,
    github_repo: 'owner/repo',
  });
  await db.insert(user_push_tokens).values({
    user_id: user.id,
    token: `legacy-push-${randomUUID()}`,
    platform: 'ios',
  });
  await db.insert(user_activity_tokens).values({
    user_id: user.id,
    token: `legacy-activity-${randomUUID()}`,
    kind: 'ios_push_to_start',
    platform: 'ios',
  });

  await expect(withAuthority(() => resetAccountToMagicLink(user.id))).rejects.toBeInstanceOf(
    RecoveryMailboxOwnedElsewhereError
  );

  expect(jest.mocked(deleteWorkerTrigger)).not.toHaveBeenCalled();
  const [trigger] = await db
    .select({ id: cloud_agent_webhook_triggers.id })
    .from(cloud_agent_webhook_triggers)
    .where(eq(cloud_agent_webhook_triggers.user_id, user.id));
  const push = await db
    .select({ id: user_push_tokens.id })
    .from(user_push_tokens)
    .where(eq(user_push_tokens.user_id, user.id));
  const activity = await db
    .select({ id: user_activity_tokens.id })
    .from(user_activity_tokens)
    .where(eq(user_activity_tokens.user_id, user.id));
  expect(trigger).toBeDefined();
  expect(push).toHaveLength(1);
  expect(activity).toHaveLength(1);
  const outbox = await db
    .select({ id: webhook_trigger_deletion_outbox.id })
    .from(webhook_trigger_deletion_outbox)
    .where(eq(webhook_trigger_deletion_outbox.user_id, user.id));
  expect(outbox).toEqual([]);
});

it('rolls back trigger, outbox, and device deletions when recovery fails after them', async () => {
  const { user, mailbox } = await insertRecoverableAccount({ withEmailMethod: false });
  const other = await insertTestUser();
  await insertEmailMethod(other.id, mailbox);
  const triggerId = `personal-${randomUUID()}`;
  await db.insert(cloud_agent_webhook_triggers).values({
    trigger_id: triggerId,
    user_id: user.id,
    github_repo: 'owner/repo',
  });
  await db.insert(user_push_tokens).values({
    user_id: user.id,
    token: `legacy-push-${randomUUID()}`,
    platform: 'ios',
  });
  await db.insert(user_activity_tokens).values({
    user_id: user.id,
    token: `legacy-activity-${randomUUID()}`,
    kind: 'ios_push_to_start',
    platform: 'ios',
  });

  await expect(resetAccountToMagicLink(user.id)).rejects.toBeInstanceOf(
    RecoveryMailboxOwnedElsewhereError
  );

  expect(jest.mocked(deleteWorkerTrigger)).not.toHaveBeenCalled();
  const triggers = await db
    .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
    .from(cloud_agent_webhook_triggers)
    .where(eq(cloud_agent_webhook_triggers.user_id, user.id));
  const push = await db
    .select({ id: user_push_tokens.id })
    .from(user_push_tokens)
    .where(eq(user_push_tokens.user_id, user.id));
  const activity = await db
    .select({ id: user_activity_tokens.id })
    .from(user_activity_tokens)
    .where(eq(user_activity_tokens.user_id, user.id));
  const outbox = await db
    .select({ id: webhook_trigger_deletion_outbox.id })
    .from(webhook_trigger_deletion_outbox)
    .where(eq(webhook_trigger_deletion_outbox.user_id, user.id));
  expect(triggers).toEqual([{ triggerId }]);
  expect(push).toHaveLength(1);
  expect(activity).toHaveLength(1);
  expect(outbox).toEqual([]);
});

it('deletes push tokens and clears or retires activity tokens for the recovered user', async () => {
  const { user } = await insertRecoverableAccount({ withEmailMethod: true });
  const other = await insertTestUser();
  const grantedWidgetToken = `granted-widget-${randomUUID()}`;
  const retiredWidgetToken = `retired-widget-${randomUUID()}`;
  const previousRetiredAt = '2026-01-02T03:04:05.000Z';
  await db.insert(user_push_tokens).values([
    { user_id: user.id, token: `legacy-push-${randomUUID()}`, platform: 'ios' },
    {
      user_id: user.id,
      token: `uts-push-${randomUUID()}`,
      platform: 'android',
      uts_sid: 'recovery-sid',
    },
    { user_id: other.id, token: `other-push-${randomUUID()}`, platform: 'ios' },
  ]);
  await db.insert(user_activity_tokens).values([
    {
      user_id: user.id,
      token: `legacy-activity-${randomUUID()}`,
      kind: 'ios_push_to_start',
      platform: 'ios',
    },
    {
      user_id: user.id,
      token: `uts-activity-${randomUUID()}`,
      kind: 'android_ongoing',
      platform: 'android',
      uts_sid: 'recovery-sid',
    },
    {
      user_id: user.id,
      token: `legacy-widget-${randomUUID()}`,
      kind: 'ios_widget',
      platform: 'ios',
      grant_id: null,
    },
    {
      user_id: user.id,
      token: grantedWidgetToken,
      kind: 'ios_widget',
      platform: 'ios',
      grant_id: randomUUID(),
      uts_sid: 'recovery-sid',
    },
    {
      user_id: user.id,
      token: retiredWidgetToken,
      kind: 'ios_widget',
      platform: 'ios',
      grant_id: randomUUID(),
      retired_at: previousRetiredAt,
    },
    {
      user_id: other.id,
      token: `other-activity-${randomUUID()}`,
      kind: 'ios_push_to_start',
      platform: 'ios',
    },
  ]);

  await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();

  const pushTokens = await db
    .select({ user_id: user_push_tokens.user_id })
    .from(user_push_tokens)
    .where(inArray(user_push_tokens.user_id, [user.id, other.id]));
  expect(pushTokens).toEqual([{ user_id: other.id }]);

  const activityTokens = await db
    .select({
      user_id: user_activity_tokens.user_id,
      token: user_activity_tokens.token,
      retired_at: user_activity_tokens.retired_at,
    })
    .from(user_activity_tokens)
    .where(inArray(user_activity_tokens.user_id, [user.id, other.id]));
  expect(activityTokens.filter(row => row.user_id === other.id)).toHaveLength(1);
  const remainingActivity = activityTokens
    .filter(row => row.user_id === user.id)
    .map(row => ({
      ...row,
      retired_at: row.retired_at ? new Date(row.retired_at).toISOString() : null,
    }));
  expect(remainingActivity).toHaveLength(2);
  expect(remainingActivity).toEqual(
    expect.arrayContaining([
      { user_id: user.id, token: grantedWidgetToken, retired_at: expect.any(String) },
      { user_id: user.id, token: retiredWidgetToken, retired_at: previousRetiredAt },
    ])
  );
});

it('revokes delegated grants and derived passkey proofs', async () => {
  const user = await insertTestUser({
    discord_server_membership_verified_at: new Date().toISOString(),
  });
  await db.insert(openai_chatgpt_connections).values({
    kilo_user_id: user.id,
    organization_id: null,
    ...sealedOpenAiChatGptConnectionColumns({
      access_token: 'recovery-token',
      refresh_token: 'refresh-recovery-token',
      expires_at: 1_800_000_000,
      issuer: 'https://auth.openai.com',
      client_id: 'client-id',
      subject: 'subject-1',
      connected_at: '2026-09-16T00:00:00.000Z',
      status: 'connected',
    }),
    created_by: user.id,
  });
  const grantId = randomUUID();
  await db.insert(platform_bot_grants).values({
    grant_id: grantId,
    environment: 'development',
    platform: 'discord',
    platform_integration_id: randomUUID(),
    provider_installation_id: 'test-guild',
    provider_account_id: 'test-discord-user',
    kilo_user_id: user.id,
  });
  const future = new Date(Date.now() + 60_000).toISOString();
  await db.insert(passkey_sign_in_tickets).values({
    ticket_hash: `recovery-ticket-${user.id}`,
    kilo_user_id: user.id,
    expires_at: future,
  });
  const authorizationId = randomUUID();
  await db.insert(passkey_management_authorizations).values({
    id: authorizationId,
    token_hash: `recovery-grant-${user.id}`,
    kilo_user_id: user.id,
    uts_sid: 'recovery-sid',
    operation: 'enroll',
    state: 'issued',
    expires_at: future,
  });

  await expect(resetAccountToMagicLink(user.id)).resolves.not.toBeNull();

  const connections = await db
    .select()
    .from(openai_chatgpt_connections)
    .where(
      and(
        eq(openai_chatgpt_connections.kilo_user_id, user.id),
        isNull(openai_chatgpt_connections.organization_id)
      )
    );
  expect(connections).toEqual([]);
  const [grant] = await db
    .select()
    .from(platform_bot_grants)
    .where(eq(platform_bot_grants.grant_id, grantId));
  expect(grant).toMatchObject({ provider_account_id: null, revoked_at: expect.any(String) });
  const [recovered] = await db
    .select({ discord: kilocode_users.discord_server_membership_verified_at })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, user.id));
  expect(recovered?.discord).toBeNull();
  const tickets = await db
    .select()
    .from(passkey_sign_in_tickets)
    .where(eq(passkey_sign_in_tickets.kilo_user_id, user.id));
  expect(tickets).toEqual([]);
  const authorizations = await db
    .select()
    .from(passkey_management_authorizations)
    .where(eq(passkey_management_authorizations.kilo_user_id, user.id));
  expect(authorizations).toEqual([]);
});
