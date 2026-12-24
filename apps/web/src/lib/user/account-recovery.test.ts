import '@/tests/setup/mock-device-session-realtime';
import { randomUUID } from 'node:crypto';
import {
  cloud_agent_webhook_triggers,
  device_sessions,
  external_side_effect_outbox,
  kilocode_users,
  magic_link_tokens,
  openai_chatgpt_connections,
  organization_membership_removals,
  organization_memberships,
  passkey_credentials,
  passkey_management_authorizations,
  passkey_sign_in_tickets,
  pending_auth_links,
  platform_bot_grants,
  user_activity_tokens,
  user_auth_provider,
  user_push_tokens,
  uts_account_import_outbox,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { webhookTriggerErasureOutboxId } from '@kilocode/db/external-side-effect-outbox';
import type * as WebAuthorityHoldModule from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import type * as WebhookAgentClientModule from '@/lib/webhook-agent/webhook-agent-client';
import { loadWebAccountMirror } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { drainWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { utsRecoveryState } from './uts-recovery-state';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { sealedOpenAiChatGptConnectionColumns } from '@kilocode/web-shared/tests/helpers/openai-chatgpt-connection.helper';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
import { createPendingLink } from '@/lib/auth/pending-link';
import { RecoveryMailboxOwnedElsewhereError, resetAccountToMagicLink } from './account-recovery';

const mockDeleteWorkerTrigger = jest.fn(
  async (..._args: unknown[]): Promise<{ success: boolean; error?: string }> => ({
    success: true,
  })
);
const mockUpdateWorkerTrigger = jest.fn(
  async (
    ..._args: unknown[]
  ): Promise<{ success: boolean; error?: string; isNotFound?: boolean }> => ({
    success: true,
  })
);
type ExecutionUserIdsResult = Awaited<
  ReturnType<(typeof WebhookAgentClientModule)['getOrgWorkerTriggerExecutionUserIds']>
>;
type WorkerTriggerResult = Awaited<
  ReturnType<(typeof WebhookAgentClientModule)['getWorkerTrigger']>
>;
const mockGetOrgWorkerTriggerExecutionUserIds = jest.fn(
  async (..._args: unknown[]): Promise<ExecutionUserIdsResult> => ({
    supported: true,
    executionUserIds: new Map(),
  })
);
const mockGetWorkerTrigger = jest.fn(async (..._args: unknown[]): Promise<WorkerTriggerResult> => ({
  found: false,
}));
jest.mock('@/lib/webhook-agent/webhook-agent-client', () => ({
  deleteWorkerTrigger: (...args: unknown[]) => mockDeleteWorkerTrigger(...args),
  updateWorkerTrigger: (...args: unknown[]) => mockUpdateWorkerTrigger(...args),
  getOrgWorkerTriggerExecutionUserIds: (...args: unknown[]) =>
    mockGetOrgWorkerTriggerExecutionUserIds(...args),
  getWorkerTrigger: (...args: unknown[]) => mockGetWorkerTrigger(...args),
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

describe('personal webhook triggers during recovery', () => {
  beforeEach(() => {
    mockDeleteWorkerTrigger.mockReset().mockResolvedValue({ success: true });
    mockUpdateWorkerTrigger.mockReset().mockResolvedValue({ success: true });
    mockGetOrgWorkerTriggerExecutionUserIds
      .mockReset()
      .mockResolvedValue({ supported: true, executionUserIds: new Map() });
    mockGetWorkerTrigger.mockReset().mockResolvedValue({ found: false });
  });

  it('deletes personal triggers and purges worker state without touching other owners', async () => {
    const { user } = await insertRecoverableAccount({ withEmailMethod: true });
    const other = await insertTestUser();
    const owner = await insertTestUser();
    const organization = await createTestOrganization(
      `Recovery trigger retention ${randomUUID()}`,
      owner.id,
      0
    );
    await db.insert(cloud_agent_webhook_triggers).values([
      {
        trigger_id: 'recovery-personal-a',
        user_id: user.id,
        github_repo: 'owner/repo',
      },
      {
        trigger_id: 'recovery-personal-b',
        user_id: user.id,
        github_repo: 'owner/repo',
      },
      {
        trigger_id: 'recovery-other-personal',
        user_id: other.id,
        github_repo: 'owner/repo',
      },
      {
        trigger_id: 'recovery-organization',
        organization_id: organization.id,
        github_repo: 'owner/repo',
      },
    ]);

    await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();

    expect(
      await db
        .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
        .from(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.user_id, user.id))
    ).toEqual([]);
    expect(
      await db
        .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
        .from(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.user_id, other.id))
    ).toEqual([{ triggerId: 'recovery-other-personal' }]);
    expect(
      await db
        .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
        .from(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.organization_id, organization.id))
    ).toEqual([{ triggerId: 'recovery-organization' }]);
    expect(mockDeleteWorkerTrigger).toHaveBeenCalledTimes(2);
    expect(mockDeleteWorkerTrigger).toHaveBeenCalledWith(
      user.id,
      undefined,
      'recovery-personal-a',
      expect.objectContaining({ budgetMs: expect.any(Number) })
    );
    expect(mockDeleteWorkerTrigger).toHaveBeenCalledWith(
      user.id,
      undefined,
      'recovery-personal-b',
      expect.objectContaining({ budgetMs: expect.any(Number) })
    );
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
    const markers = await db
      .select()
      .from(external_side_effect_outbox)
      .where(
        and(
          eq(external_side_effect_outbox.operation, 'purge_webhook_triggers'),
          sql`${external_side_effect_outbox.payload}->>'userId' = ${user.id}`
        )
      );
    expect(markers).toEqual([]);
    await db
      .delete(cloud_agent_webhook_triggers)
      .where(
        inArray(cloud_agent_webhook_triggers.trigger_id, [
          'recovery-other-personal',
          'recovery-organization',
        ])
      );
  });

  it('removes organization triggers that execute as the recovered user', async () => {
    const { user } = await insertRecoverableAccount({ withEmailMethod: true });
    const other = await insertTestUser();
    const organization = await createTestOrganization(
      `Recovery creator trigger ${randomUUID()}`,
      user.id,
      0
    );
    const otherOrganization = await createTestOrganization(
      `Recovery other organization ${randomUUID()}`,
      other.id,
      0
    );
    await db.insert(cloud_agent_webhook_triggers).values([
      {
        trigger_id: 'recovery-org-creator',
        organization_id: organization.id,
        github_repo: 'owner/repo',
      },
      {
        trigger_id: 'recovery-org-bot',
        organization_id: organization.id,
        github_repo: 'owner/repo',
      },
      {
        trigger_id: 'recovery-org-other',
        organization_id: otherOrganization.id,
        github_repo: 'owner/repo',
      },
    ]);
    mockGetOrgWorkerTriggerExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map([
        ['recovery-org-creator', user.id],
        ['recovery-org-bot', null],
      ]),
    });
    mockDeleteWorkerTrigger.mockResolvedValueOnce({ success: false, error: 'worker unavailable' });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();
    } finally {
      warn.mockRestore();
    }

    expect(
      await db
        .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
        .from(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.organization_id, organization.id))
    ).toEqual([{ triggerId: 'recovery-org-bot' }]);
    expect(
      await db
        .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
        .from(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.organization_id, otherOrganization.id))
    ).toEqual([{ triggerId: 'recovery-org-other' }]);
    expect(mockGetOrgWorkerTriggerExecutionUserIds).toHaveBeenCalledWith(
      organization.id,
      expect.arrayContaining(['recovery-org-creator', 'recovery-org-bot']),
      expect.objectContaining({ budgetMs: expect.any(Number) })
    );
    expect(mockDeleteWorkerTrigger).toHaveBeenCalledWith(
      undefined,
      organization.id,
      'recovery-org-creator',
      expect.objectContaining({ budgetMs: expect.any(Number) })
    );
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
    const markers = await db
      .select({
        id: external_side_effect_outbox.id,
        payload: external_side_effect_outbox.payload,
      })
      .from(external_side_effect_outbox)
      .where(
        and(
          eq(external_side_effect_outbox.operation, 'purge_webhook_triggers'),
          sql`${external_side_effect_outbox.payload}->>'userId' = ${user.id}`
        )
      );
    expect(markers).toHaveLength(1);
    expect(markers[0]?.payload).toMatchObject({
      userId: user.id,
      personalTriggerIds: [],
      organizationTriggers: [],
      resolveOrganizationTriggers: expect.arrayContaining([
        expect.objectContaining({
          triggerId: 'recovery-org-creator',
          organizationId: organization.id,
          registryId: expect.any(String),
        }),
        expect.objectContaining({
          triggerId: 'recovery-org-bot',
          organizationId: organization.id,
          registryId: expect.any(String),
        }),
      ]),
    });
    expect(markers[0]?.payload).not.toHaveProperty('deleteOrganizationTriggers');
    await db.delete(external_side_effect_outbox).where(
      inArray(
        external_side_effect_outbox.id,
        markers.map(marker => marker.id)
      )
    );
    await db
      .delete(cloud_agent_webhook_triggers)
      .where(
        inArray(cloud_agent_webhook_triggers.trigger_id, ['recovery-org-bot', 'recovery-org-other'])
      );
  });

  it('defers organization trigger resolution when the worker is unavailable', async () => {
    const { user } = await insertRecoverableAccount({ withEmailMethod: true });
    const organization = await createTestOrganization(
      `Recovery creator lookup ${randomUUID()}`,
      user.id,
      0
    );
    await db.insert(cloud_agent_webhook_triggers).values({
      trigger_id: 'recovery-org-creator-lookup',
      organization_id: organization.id,
      github_repo: 'owner/repo',
    });
    const [before] = await db
      .select({ webSessionPepper: kilocode_users.web_session_pepper })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    mockGetOrgWorkerTriggerExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map(),
      failedTriggerIds: ['recovery-org-creator-lookup'],
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();
    } finally {
      warn.mockRestore();
    }

    expect(
      await db
        .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
        .from(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.organization_id, organization.id))
    ).toEqual([{ triggerId: 'recovery-org-creator-lookup' }]);
    const [after] = await db
      .select({ webSessionPepper: kilocode_users.web_session_pepper })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(after?.webSessionPepper).not.toBe(before?.webSessionPepper);
    expect(mockDeleteWorkerTrigger).not.toHaveBeenCalled();
    const markers = await db
      .select({
        id: external_side_effect_outbox.id,
        payload: external_side_effect_outbox.payload,
      })
      .from(external_side_effect_outbox)
      .where(
        and(
          eq(external_side_effect_outbox.operation, 'purge_webhook_triggers'),
          sql`${external_side_effect_outbox.payload}->>'userId' = ${user.id}`
        )
      );
    expect(markers).toHaveLength(1);
    expect(markers[0]?.payload).toMatchObject({
      userId: user.id,
      resolveOrganizationTriggers: [
        expect.objectContaining({
          triggerId: 'recovery-org-creator-lookup',
          organizationId: organization.id,
        }),
      ],
    });
    await db.delete(external_side_effect_outbox).where(
      inArray(
        external_side_effect_outbox.id,
        markers.map(marker => marker.id)
      )
    );
    await db
      .delete(cloud_agent_webhook_triggers)
      .where(eq(cloud_agent_webhook_triggers.trigger_id, 'recovery-org-creator-lookup'));
  });

  it('removes creator triggers in organizations the user no longer belongs to', async () => {
    const { user } = await insertRecoverableAccount({ withEmailMethod: true });
    const organization = await createTestOrganization(
      `Recovery former organization ${randomUUID()}`,
      user.id,
      0
    );
    await db.insert(cloud_agent_webhook_triggers).values({
      trigger_id: 'recovery-left-org-creator',
      organization_id: organization.id,
      execution_user_id: user.id,
      github_repo: 'owner/repo',
    });
    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organization.id),
          eq(organization_memberships.kilo_user_id, user.id)
        )
      );

    await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();

    expect(
      await db
        .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
        .from(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.organization_id, organization.id))
    ).toEqual([]);
    expect(mockGetOrgWorkerTriggerExecutionUserIds).not.toHaveBeenCalled();
    expect(mockDeleteWorkerTrigger).toHaveBeenCalledWith(
      undefined,
      organization.id,
      'recovery-left-org-creator',
      expect.objectContaining({ expectedRegistryRowId: expect.any(String) })
    );
  });

  it('resolves legacy creator triggers in organizations the user no longer belongs to', async () => {
    const { user } = await insertRecoverableAccount({ withEmailMethod: true });
    const organization = await createTestOrganization(
      `Recovery legacy former organization ${randomUUID()}`,
      user.id,
      0
    );
    await db.insert(cloud_agent_webhook_triggers).values({
      trigger_id: 'recovery-left-org-legacy',
      organization_id: organization.id,
      github_repo: 'owner/repo',
    });
    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organization.id),
          eq(organization_memberships.kilo_user_id, user.id)
        )
      );
    mockGetOrgWorkerTriggerExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map([['recovery-left-org-legacy', user.id]]),
    });

    await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();

    expect(
      await db
        .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
        .from(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.organization_id, organization.id))
    ).toEqual([]);
    expect(mockGetOrgWorkerTriggerExecutionUserIds).toHaveBeenCalledWith(
      organization.id,
      ['recovery-left-org-legacy'],
      expect.objectContaining({ budgetMs: expect.any(Number) })
    );
    expect(mockDeleteWorkerTrigger).toHaveBeenCalledWith(
      undefined,
      organization.id,
      'recovery-left-org-legacy',
      expect.objectContaining({ expectedRegistryRowId: expect.any(String) })
    );
  });

  it('resolves legacy creator triggers recorded in an organization removal', async () => {
    const { user } = await insertRecoverableAccount({ withEmailMethod: true });
    const owner = await insertTestUser();
    const organization = await createTestOrganization(
      `Recovery removed member organization ${randomUUID()}`,
      owner.id,
      0
    );
    await db.insert(cloud_agent_webhook_triggers).values({
      trigger_id: 'recovery-removed-member-legacy',
      organization_id: organization.id,
      github_repo: 'owner/repo',
    });
    await db.insert(organization_membership_removals).values({
      organization_id: organization.id,
      kilo_user_id: user.id,
      removed_by: owner.id,
      previous_role: 'member',
    });
    mockGetOrgWorkerTriggerExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map([['recovery-removed-member-legacy', user.id]]),
    });

    await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();

    expect(
      await db
        .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
        .from(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.organization_id, organization.id))
    ).toEqual([]);
    expect(mockGetOrgWorkerTriggerExecutionUserIds).toHaveBeenCalledWith(
      organization.id,
      ['recovery-removed-member-legacy'],
      expect.objectContaining({ budgetMs: expect.any(Number) })
    );
    expect(mockDeleteWorkerTrigger).toHaveBeenCalledWith(
      undefined,
      organization.id,
      'recovery-removed-member-legacy',
      expect.objectContaining({ expectedRegistryRowId: expect.any(String) })
    );
  });

  it('closes revoked device sessions before best-effort worker cleanup', async () => {
    const { user } = await insertRecoverableAccount({ withEmailMethod: true });
    await db.insert(cloud_agent_webhook_triggers).values({
      trigger_id: 'recovery-order',
      user_id: user.id,
      github_repo: 'owner/repo',
    });
    const order: string[] = [];
    const schedule = jest.mocked(scheduleDeviceSessionRealtimeClose);
    schedule.mockImplementationOnce(async () => {
      order.push('schedule');
    });
    mockDeleteWorkerTrigger.mockImplementationOnce(async () => {
      order.push('worker');
      return { success: true };
    });

    await expect(resetAccountToMagicLink(user.id)).resolves.not.toBeNull();

    expect(order).toEqual(['schedule', 'worker']);
  });

  it('keeps a distinct durable marker per recovery when worker cleanup fails', async () => {
    const { user } = await insertRecoverableAccount({ withEmailMethod: true });
    await db.insert(cloud_agent_webhook_triggers).values({
      trigger_id: 'recovery-failed-a',
      user_id: user.id,
      github_repo: 'owner/repo',
    });
    mockDeleteWorkerTrigger
      .mockResolvedValueOnce({ success: false, error: 'worker unavailable' })
      .mockResolvedValueOnce({ success: false, error: 'worker unavailable' });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();
      await db.insert(cloud_agent_webhook_triggers).values({
        trigger_id: 'recovery-failed-b',
        user_id: user.id,
        github_repo: 'owner/repo',
      });
      await expect(withAuthority(() => resetAccountToMagicLink(user.id))).resolves.not.toBeNull();
    } finally {
      warn.mockRestore();
    }

    expect(
      await db
        .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
        .from(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.user_id, user.id))
    ).toEqual([]);
    const markers = await db
      .select({
        id: external_side_effect_outbox.id,
        invitationId: external_side_effect_outbox.invitation_id,
        payload: external_side_effect_outbox.payload,
      })
      .from(external_side_effect_outbox)
      .where(
        and(
          eq(external_side_effect_outbox.operation, 'purge_webhook_triggers'),
          sql`${external_side_effect_outbox.payload}->>'userId' = ${user.id}`
        )
      );
    expect(markers).toHaveLength(2);
    expect(new Set(markers.map(marker => marker.invitationId)).size).toBe(2);
    for (const marker of markers) {
      expect(marker.invitationId).not.toBe(webhookTriggerErasureOutboxId(user.id));
    }
    expect(markers.map(marker => marker.payload)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userId: user.id,
          personalTriggerIds: ['recovery-failed-a'],
          personalTriggerRegistryIds: { 'recovery-failed-a': expect.any(String) },
          organizationTriggers: [],
        }),
        expect.objectContaining({
          userId: user.id,
          personalTriggerIds: ['recovery-failed-b'],
          personalTriggerRegistryIds: { 'recovery-failed-b': expect.any(String) },
          organizationTriggers: [],
        }),
      ])
    );
    await db.delete(external_side_effect_outbox).where(
      inArray(
        external_side_effect_outbox.id,
        markers.map(marker => marker.id)
      )
    );
  });

  it('leaves triggers and markers untouched when recovery rejects', async () => {
    const { user, mailbox } = await insertRecoverableAccount({ withEmailMethod: false });
    const other = await insertTestUser();
    await insertEmailMethod(other.id, mailbox);
    await db.insert(cloud_agent_webhook_triggers).values({
      trigger_id: 'recovery-rollback-trigger',
      user_id: user.id,
      github_repo: 'owner/repo',
    });

    await expect(withAuthority(() => resetAccountToMagicLink(user.id))).rejects.toBeInstanceOf(
      RecoveryMailboxOwnedElsewhereError
    );

    expect(
      await db
        .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
        .from(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.user_id, user.id))
    ).toEqual([{ triggerId: 'recovery-rollback-trigger' }]);
    expect(
      await db
        .select({ id: external_side_effect_outbox.id })
        .from(external_side_effect_outbox)
        .where(
          and(
            eq(external_side_effect_outbox.operation, 'purge_webhook_triggers'),
            sql`${external_side_effect_outbox.payload}->>'userId' = ${user.id}`
          )
        )
    ).toEqual([]);
    expect(mockDeleteWorkerTrigger).not.toHaveBeenCalled();
    await db
      .delete(cloud_agent_webhook_triggers)
      .where(eq(cloud_agent_webhook_triggers.trigger_id, 'recovery-rollback-trigger'));
  });

  it('revokes legacy push and activity tokens while preserving UTS-managed tokens', async () => {
    const user = await insertTestUser();
    const suffix = randomUUID();
    const legacyPush = `recovery-legacy-push-${suffix}`;
    const utsPush = `recovery-uts-push-${suffix}`;
    const legacyActivity = `recovery-legacy-activity-${suffix}`;
    const utsActivity = `recovery-uts-activity-${suffix}`;
    const grantWidget = `recovery-grant-widget-${suffix}`;
    const retiredWidget = `recovery-retired-widget-${suffix}`;
    await db.insert(user_push_tokens).values([
      { user_id: user.id, token: legacyPush, platform: 'ios' },
      { user_id: user.id, token: utsPush, platform: 'ios', uts_sid: 'uts-session' },
    ]);
    await db.insert(user_activity_tokens).values([
      {
        user_id: user.id,
        token: legacyActivity,
        kind: 'ios_activity',
        platform: 'ios',
      },
      {
        user_id: user.id,
        token: utsActivity,
        kind: 'ios_session_activity',
        platform: 'ios',
        uts_sid: 'uts-session',
      },
      {
        user_id: user.id,
        token: grantWidget,
        kind: 'ios_widget',
        platform: 'ios',
        grant_id: 'grant',
      },
      {
        user_id: user.id,
        token: retiredWidget,
        kind: 'ios_widget',
        platform: 'ios',
        retired_at: new Date().toISOString(),
        operation_sequence: 4,
      },
    ]);

    await expect(resetAccountToMagicLink(user.id)).resolves.not.toBeNull();

    const pushes = await db
      .select({ token: user_push_tokens.token })
      .from(user_push_tokens)
      .where(eq(user_push_tokens.user_id, user.id));
    expect(pushes).toEqual([{ token: utsPush }]);
    const activities = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, user.id));
    expect(activities.map(row => row.token).sort()).toEqual(
      [grantWidget, retiredWidget, utsActivity].sort()
    );
  });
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
