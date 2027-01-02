import '@/tests/setup/mock-device-session-realtime';
import { eq } from 'drizzle-orm';
import {
  kilo_pass_subscriptions,
  kilocode_users,
  kiloclaw_subscriptions,
  user_deletion_requests,
} from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
} from '@kilocode/db/schema-types';
import { LEGACY_KILOCLAW_PRICE_VERSION } from '@kilocode/db';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  openAiChatGptConnectorCacheGeneration,
  readOpenAiChatGptConnectorCache,
  resetOpenAiChatGptConnectorCacheForTest,
  writeOpenAiChatGptConnectorCache,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import {
  cachedInferenceToken,
  clearBotInferenceTokenCache,
  inferenceBindingKey,
  startInferenceExchange,
  type InferenceBinding,
} from '@/lib/bot/inference-token-cache';
import { enqueueUserDeletionTargets } from '@/lib/user/deletion-queue/deletion-enqueue';
import { DeletionHmacError } from './deletion-hmac';
import { runDeletionPreflight } from '@/lib/user/deletion-queue/deletion-preflight';
import { resolveTicketEmail } from '@/lib/user/deletion-queue/deletion-ticket-resolve';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { assertNoLiveSubscriptionsForSoftDelete, SoftDeletePreconditionError } from '@/lib/user';

jest.mock('@/lib/user/deletion-queue/deletion-ticket-resolve', () => ({
  resolveTicketEmail: jest.fn(),
}));

jest.mock('@/lib/user', () => {
  const actual = jest.requireActual('@/lib/user');
  return {
    ...actual,
    assertNoLiveSubscriptionsForSoftDelete: jest.fn(actual.assertNoLiveSubscriptionsForSoftDelete),
  };
});

const resolveTicketEmailMock = jest.mocked(resolveTicketEmail);
const assertNoLiveSubscriptionsMock = jest.mocked(assertNoLiveSubscriptionsForSoftDelete);

async function enqueueTicket(ticket = '#9001') {
  const admin = await insertTestUser({
    is_admin: true,
    google_user_email: `preflight-actor-${crypto.randomUUID()}@example.com`,
  });
  const [result] = await enqueueUserDeletionTargets({
    actor: { kiloUserId: admin.id, email: admin.google_user_email },
    targets: [{ pylonTicket: ticket }],
  });
  expect(result.status).toBe('enqueued');
  if (result.status !== 'enqueued') throw new Error('expected enqueued');
  return result.requestId;
}

describe('runDeletionPreflight ticket resolution', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    resolveTicketEmailMock.mockReset();
    assertNoLiveSubscriptionsMock.mockClear();
    resetOpenAiChatGptConnectorCacheForTest();
    clearBotInferenceTokenCache();
  });

  it('parks delete-ready missing as attention', async () => {
    resolveTicketEmailMock.mockResolvedValue({
      kind: 'attention',
      code: 'delete_ready_missing',
    });
    const requestId = await enqueueTicket();

    const result = await runDeletionPreflight(requestId);

    expect(result).toEqual({ kind: 'attention', code: 'delete_ready_missing' });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.status).toBe(UserDeletionRequestStatus.Pending);
    expect(request?.preflight_attention_code).toBe('delete_ready_missing');
    expect(request?.target_email).toBeNull();
  });

  it('writes the resolved email and promotes with no Cloud user', async () => {
    resolveTicketEmailMock.mockResolvedValue({
      kind: 'resolved',
      email: 'relay-user@example.com',
    });
    const requestId = await enqueueTicket();

    const result = await runDeletionPreflight(requestId);

    expect(result).toEqual({ kind: 'promoted', userId: null });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.status).toBe(UserDeletionRequestStatus.InProgress);
    expect(request?.target_email).toBe('relay-user@example.com');
    expect(request?.user_id).toBeNull();
    expect(request?.cloud_subject_resolution).toBe(
      UserDeletionCloudSubjectResolution.AuthoritativeAbsence
    );
    expect(request?.preflight_attention_code).toBeNull();
  });

  it('retries ticket resolution when the HMAC credential is unavailable, then resumes', async () => {
    resolveTicketEmailMock.mockResolvedValue({ kind: 'resolved', email: 'resolved@example.com' });
    const requestId = await enqueueTicket();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      USER_DELETION_AUDIT_HMAC_KEY: '',
    });
    try {
      await expect(runDeletionPreflight(requestId)).resolves.toEqual({
        kind: 'skipped',
        reason: 'retryable',
      });
    } finally {
      env.restore();
    }
    await expect(runDeletionPreflight(requestId)).resolves.toEqual({
      kind: 'promoted',
      userId: null,
    });
  });

  it('propagates malformed ticket email HMAC keys to the worker', async () => {
    resolveTicketEmailMock.mockResolvedValue({ kind: 'resolved', email: 'resolved@example.com' });
    const requestId = await enqueueTicket();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      USER_DELETION_AUDIT_HMAC_KEY: 'malformed',
    });
    try {
      await expect(runDeletionPreflight(requestId)).rejects.toThrow(DeletionHmacError);
    } finally {
      env.restore();
    }
  });

  it('refuses a resolved relay target', async () => {
    resolveTicketEmailMock.mockResolvedValue({
      kind: 'attention',
      code: 'relay_or_internal_email',
    });
    const requestId = await enqueueTicket();

    const result = await runDeletionPreflight(requestId);

    expect(result).toEqual({ kind: 'attention', code: 'relay_or_internal_email' });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.status).toBe(UserDeletionRequestStatus.Pending);
    expect(request?.preflight_attention_code).toBe('relay_or_internal_email');
    expect(request?.target_email).toBeNull();
  });

  it('retries 429 without writing an attention code', async () => {
    resolveTicketEmailMock.mockResolvedValue({ kind: 'retryable' });
    const requestId = await enqueueTicket();

    const result = await runDeletionPreflight(requestId);

    expect(result).toEqual({ kind: 'skipped', reason: 'retryable' });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.status).toBe(UserDeletionRequestStatus.Pending);
    expect(request?.preflight_attention_code).toBeNull();
    expect(request?.target_email).toBeNull();
  });

  it('parks a collision with an already-active request', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ google_user_email: 'same-person@example.com' });
    const [existing] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id },
      targets: [{ email: user.google_user_email, trustedUserId: user.id }],
    });
    expect(existing.status).toBe('enqueued');

    resolveTicketEmailMock.mockResolvedValue({
      kind: 'resolved',
      email: 'same-person@example.com',
    });
    const requestId = await enqueueTicket('#9002');

    const result = await runDeletionPreflight(requestId);

    expect(result).toEqual({ kind: 'attention', code: 'duplicate_of_active_request' });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.status).toBe(UserDeletionRequestStatus.Pending);
    expect(request?.preflight_attention_code).toBe('duplicate_of_active_request');
    expect(request?.target_email).toBeNull();
    if (existing.status === 'enqueued') {
      const [other] = await db
        .select()
        .from(user_deletion_requests)
        .where(eq(user_deletion_requests.id, existing.requestId));
      expect(other?.status).toBe(UserDeletionRequestStatus.Pending);
    }
  });

  it('parks a ticket that resolves to the enqueue actor as protected_self', async () => {
    const admin = await insertTestUser({
      is_admin: true,
      google_user_email: `preflight-self-${crypto.randomUUID()}@example.com`,
    });
    const [enqueued] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id, email: admin.google_user_email },
      targets: [{ pylonTicket: '#9003' }],
    });
    expect(enqueued.status).toBe('enqueued');
    if (enqueued.status !== 'enqueued') throw new Error('expected enqueued');

    resolveTicketEmailMock.mockResolvedValue({
      kind: 'resolved',
      email: admin.google_user_email,
    });

    const result = await runDeletionPreflight(enqueued.requestId);

    expect(result).toEqual({ kind: 'attention', code: 'protected_self' });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, enqueued.requestId));
    expect(request?.status).toBe(UserDeletionRequestStatus.Pending);
    expect(request?.preflight_attention_code).toBe('protected_self');
  });

  it('parks a user with an active Kilo Pass subscription as kilo_pass_active', async () => {
    const user = await insertTestUser({ google_user_email: 'pass-subscriber@example.com' });
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: 'sub_preflight_pass',
      stripe_subscription_id: 'sub_preflight_pass',
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
    });
    resolveTicketEmailMock.mockResolvedValue({
      kind: 'resolved',
      email: 'pass-subscriber@example.com',
    });
    const requestId = await enqueueTicket('#9004');

    const result = await runDeletionPreflight(requestId);

    expect(result).toEqual({ kind: 'attention', code: 'kilo_pass_active' });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.status).toBe(UserDeletionRequestStatus.Pending);
    expect(request?.preflight_attention_code).toBe('kilo_pass_active');
  });

  it('parks a user with a live KiloClaw subscription as kiloclaw_subscription_active', async () => {
    const user = await insertTestUser({ google_user_email: 'claw-subscriber@example.com' });
    await db.insert(kiloclaw_subscriptions).values({
      user_id: user.id,
      kiloclaw_price_version: LEGACY_KILOCLAW_PRICE_VERSION,
      plan: 'standard',
      status: 'active',
    });
    resolveTicketEmailMock.mockResolvedValue({
      kind: 'resolved',
      email: 'claw-subscriber@example.com',
    });
    const requestId = await enqueueTicket('#9005');

    const result = await runDeletionPreflight(requestId);

    expect(result).toEqual({ kind: 'attention', code: 'kiloclaw_subscription_active' });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.status).toBe(UserDeletionRequestStatus.Pending);
    expect(request?.preflight_attention_code).toBe('kiloclaw_subscription_active');
  });

  it('classifies subscription blockers by structured kind instead of message text', async () => {
    const user = await insertTestUser({ google_user_email: 'misleading-message@example.com' });
    resolveTicketEmailMock.mockResolvedValue({
      kind: 'resolved',
      email: 'misleading-message@example.com',
    });
    const requestId = await enqueueTicket('#9006');
    assertNoLiveSubscriptionsMock.mockImplementationOnce(async () => {
      throw new SoftDeletePreconditionError(
        `User ${user.id} has an active Kilo Pass subscription.`,
        'kiloclaw'
      );
    });

    const result = await runDeletionPreflight(requestId);

    expect(result).toEqual({ kind: 'attention', code: 'kiloclaw_subscription_active' });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.preflight_attention_code).toBe('kiloclaw_subscription_active');
  });

  it('rethrows subscription preconditions without a structured kind', async () => {
    await insertTestUser({ google_user_email: 'untyped-precondition@example.com' });
    resolveTicketEmailMock.mockResolvedValue({
      kind: 'resolved',
      email: 'untyped-precondition@example.com',
    });
    const requestId = await enqueueTicket('#9007');
    assertNoLiveSubscriptionsMock.mockImplementationOnce(async () => {
      throw new SoftDeletePreconditionError('User has an active Kilo Pass subscription.');
    });

    await expect(runDeletionPreflight(requestId)).rejects.toThrow(SoftDeletePreconditionError);
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.status).toBe(UserDeletionRequestStatus.Pending);
    expect(request?.preflight_attention_code).toBeNull();
  });

  it('parks an authoritative-absence request when a Cloud user appears before preflight', async () => {
    const admin = await insertTestUser({
      is_admin: true,
      google_user_email: `preflight-actor-${crypto.randomUUID()}@example.com`,
    });
    const email = `late-signup-${crypto.randomUUID()}@example.com`;
    const [enqueued] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id, email: admin.google_user_email },
      targets: [{ email, trustedUserId: null }],
    });
    expect(enqueued.status).toBe('enqueued');
    if (enqueued.status !== 'enqueued') throw new Error('expected enqueued');
    const user = await insertTestUser({ google_user_email: email });

    const result = await runDeletionPreflight(enqueued.requestId);

    expect(result).toEqual({ kind: 'attention', code: 'user_identity_mismatch' });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, enqueued.requestId));
    expect(request?.status).toBe(UserDeletionRequestStatus.Pending);
    expect(request?.user_id).toBeNull();
    expect(request?.preflight_attention_code).toBe('user_identity_mismatch');
    const [after] = await db
      .select({ blockedReason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(after?.blockedReason).toBeNull();
  });

  it.each([
    UserDeletionCloudSubjectResolution.PriorQueueCleanup,
    UserDeletionCloudSubjectResolution.LegacyIdentityUnresolved,
  ])('parks a %s request when a Cloud user appears before preflight', async resolution => {
    const admin = await insertTestUser({
      is_admin: true,
      google_user_email: `preflight-actor-${crypto.randomUUID()}@example.com`,
    });
    const email = `late-absence-${crypto.randomUUID()}@example.com`;
    const [enqueued] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: admin.id, email: admin.google_user_email },
      targets: [{ email, trustedUserId: null }],
    });
    expect(enqueued.status).toBe('enqueued');
    if (enqueued.status !== 'enqueued') throw new Error('expected enqueued');
    await db
      .update(user_deletion_requests)
      .set({ cloud_subject_resolution: resolution })
      .where(eq(user_deletion_requests.id, enqueued.requestId));
    const user = await insertTestUser({ google_user_email: email });

    const result = await runDeletionPreflight(enqueued.requestId);

    expect(result).toEqual({ kind: 'attention', code: 'user_identity_mismatch' });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, enqueued.requestId));
    expect(request?.status).toBe(UserDeletionRequestStatus.Pending);
    expect(request?.user_id).toBeNull();
    expect(request?.preflight_attention_code).toBe('user_identity_mismatch');
    const [after] = await db
      .select({ blockedReason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(after?.blockedReason).toBeNull();
  });

  it('promotes a ticket that resolves to a current Cloud user', async () => {
    const user = await insertTestUser({ google_user_email: 'ticket-user@example.com' });
    resolveTicketEmailMock.mockResolvedValue({
      kind: 'resolved',
      email: 'ticket-user@example.com',
    });
    const requestId = await enqueueTicket();

    const result = await runDeletionPreflight(requestId);

    expect(result).toEqual({ kind: 'promoted', userId: user.id });
    const [request] = await db
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, requestId));
    expect(request?.user_id).toBe(user.id);
    expect(request?.target_email).toBe('ticket-user@example.com');
    expect(request?.cloud_subject_resolution).toBe(UserDeletionCloudSubjectResolution.CurrentUser);
  });

  it('invalidates the connector cache after the deletion access commits', async () => {
    const user = await insertTestUser({ google_user_email: 'preflight-cache@example.com' });
    resolveTicketEmailMock.mockResolvedValue({
      kind: 'resolved',
      email: 'preflight-cache@example.com',
    });
    const requestId = await enqueueTicket();
    writeOpenAiChatGptConnectorCache(user.id, false, openAiChatGptConnectorCacheGeneration());

    const result = await runDeletionPreflight(requestId);

    expect(result).toEqual({ kind: 'promoted', userId: user.id });
    expect(readOpenAiChatGptConnectorCache(user.id)).toBeNull();
  });

  it('evicts cached bot inference tokens for the promoted user after the deletion access commits', async () => {
    const user = await insertTestUser({ google_user_email: 'preflight-tokens@example.com' });
    const other = await insertTestUser({ google_user_email: 'preflight-other@example.com' });
    resolveTicketEmailMock.mockResolvedValue({
      kind: 'resolved',
      email: 'preflight-tokens@example.com',
    });
    const requestId = await enqueueTicket();
    const expiresAt = Math.floor(Date.now() / 1000) + 300;
    const deletedBinding: InferenceBinding = {
      platform: 'slack',
      integrationId: '00000000-0000-4000-8000-000000000013',
      providerAccountId: 'preflight-deleted-account',
      subject: user.id,
      organizationId: null,
    };
    const otherBinding: InferenceBinding = {
      ...deletedBinding,
      integrationId: '00000000-0000-4000-8000-000000000014',
      providerAccountId: 'preflight-other-account',
      subject: other.id,
    };
    const deletedKey = inferenceBindingKey(deletedBinding);
    const otherKey = inferenceBindingKey(otherBinding);
    await startInferenceExchange(deletedKey, deletedBinding, async () => ({
      value: 'preflight-deleted-token',
      expiresAt,
      resource: 'https://example.com',
    }));
    await startInferenceExchange(otherKey, otherBinding, async () => ({
      value: 'preflight-other-token',
      expiresAt,
      resource: 'https://example.com',
    }));
    expect(cachedInferenceToken(deletedKey)).toBeDefined();
    expect(cachedInferenceToken(otherKey)).toBeDefined();

    const result = await runDeletionPreflight(requestId);

    expect(result).toEqual({ kind: 'promoted', userId: user.id });
    expect(cachedInferenceToken(deletedKey)).toBeUndefined();
    expect(cachedInferenceToken(otherKey)).toBeDefined();
  });
});
