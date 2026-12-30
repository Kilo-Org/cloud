import { describe, expect, jest, test } from '@jest/globals';
import type { ExternalSideEffectOutboxRow, InviteEmailOutboxPayload } from '@kilocode/db/schema';
import type * as EmailModule from '@kilocode/web-shared/lib/email';
import type * as OutboxModule from '@kilocode/db/external-side-effect-outbox';
import type * as DispatcherModule from './dispatch-invite-email-outbox';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendOrganizationInviteEmail: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => jest.fn()),
}));
jest.mock('@kilocode/db/external-side-effect-outbox', () => ({
  claimDueInviteEmails: jest.fn(),
  cleanupInviteEmailOutbox: jest.fn(),
  markInviteEmailDelivered: jest.fn(),
  markInviteEmailFailed: jest.fn(),
  markInviteEmailRetry: jest.fn(),
  purgeExpiredExternalSideEffectOutbox: jest.fn(),
  reclaimStaleInviteEmails: jest.fn(),
}));

// This repo's transform does not hoist `jest.mock` above static imports, so
// the mocked modules and the module under test are required after the mocks
// are registered.
const { sendOrganizationInviteEmail } = jest.requireMock<typeof EmailModule>(
  '@kilocode/web-shared/lib/email'
);
const {
  claimDueInviteEmails,
  cleanupInviteEmailOutbox,
  markInviteEmailDelivered,
  markInviteEmailFailed,
  markInviteEmailRetry,
  purgeExpiredExternalSideEffectOutbox,
  reclaimStaleInviteEmails,
} = jest.requireMock<typeof OutboxModule>('@kilocode/db/external-side-effect-outbox');
const { sentryLogger } = jest.requireMock<{ sentryLogger: jest.Mock }>(
  '@kilocode/web-shared/lib/utils.server'
);
const { dispatchQueuedInviteEmails } = jest.requireActual<typeof DispatcherModule>(
  './dispatch-invite-email-outbox'
);
// Capture the logger functions created when the dispatcher module loaded, before
// `jest.resetAllMocks()` clears the factory's recorded results.
const sentryLoggers = jest
  .mocked(sentryLogger)
  .mock.results.map(result => result.value as jest.Mock);

const sendEmail = jest.mocked(sendOrganizationInviteEmail);
const claim = jest.mocked(claimDueInviteEmails);
const cleanup = jest.mocked(cleanupInviteEmailOutbox);
const purge = jest.mocked(purgeExpiredExternalSideEffectOutbox);
const markDelivered = jest.mocked(markInviteEmailDelivered);
const markFailed = jest.mocked(markInviteEmailFailed);
const markRetry = jest.mocked(markInviteEmailRetry);
const reclaim = jest.mocked(reclaimStaleInviteEmails);

function makeRow(
  index: number,
  overrides: Partial<ExternalSideEffectOutboxRow> = {}
): ExternalSideEffectOutboxRow & { payload: InviteEmailOutboxPayload } {
  const invitationId = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
  return {
    id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    operation: 'send_org_invite_email',
    invitation_id: invitationId,
    payload: {
      invitationId,
      to: `invitee-${index}@example.com`,
      organizationName: 'Acme',
      inviterName: 'Ada',
      acceptInviteUrl: `https://example.com/accept-invite/${index}`,
    },
    status: 'sending',
    attempts: 1,
    next_attempt_at: null,
    claimed_at: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
    created_at: '2026-01-01T00:00:00.000Z',
    delivered_at: null,
    last_error: null,
    ...overrides,
  } as ExternalSideEffectOutboxRow & { payload: InviteEmailOutboxPayload };
}

function claimToken(row: ExternalSideEffectOutboxRow): string {
  if (!row.claimed_at) throw new Error('expected row to have a claim token');
  return row.claimed_at;
}

function resetMocks() {
  jest.resetAllMocks();
  reclaim.mockResolvedValue([]);
  cleanup.mockResolvedValue({ deleted: 0, redacted: 0, failed: 0 });
  purge.mockResolvedValue({ delivered: 0, failed: 0, pending: 0 });
  markDelivered.mockImplementation(async (_db, { id }) => makeRow(0, { id, status: 'delivered' }));
  markFailed.mockImplementation(async (_db, { id }) => makeRow(0, { id, status: 'failed' }));
  markRetry.mockResolvedValue({ outcome: 'retried', row: makeRow(0) });
}

function loggedText(): string {
  return sentryLoggers
    .flatMap(logger => logger.mock.calls)
    .flat()
    .map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
    .join('\n');
}

async function flush() {
  await new Promise(resolve => setImmediate(resolve));
}

describe('dispatchQueuedInviteEmails', () => {
  test('dispatches claimed rows with bounded concurrency', async () => {
    resetMocks();
    const rows = Array.from({ length: 10 }, (_, index) => makeRow(index + 1));
    claim.mockResolvedValueOnce(rows).mockResolvedValue([]);

    let inFlight = 0;
    let peak = 0;
    const pendingSends: Array<() => void> = [];
    sendEmail.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise<void>(resolve => pendingSends.push(resolve));
      inFlight -= 1;
      return { sent: true } as const;
    });

    const drain = dispatchQueuedInviteEmails({ limit: rows.length, concurrency: 4 });
    await flush();

    expect(peak).toBe(4);
    expect(pendingSends).toHaveLength(4);

    while (pendingSends.length > 0) {
      const resolvers = pendingSends.splice(0);
      for (const resolve of resolvers) resolve();
      await flush();
    }

    await expect(drain).resolves.toEqual({
      reclaimed: 0,
      claimed: 10,
      delivered: 10,
      retried: 0,
      failed: 0,
    });
    expect(peak).toBe(4);
  });

  test('fences delivery and retry marks; counts null delivery as delivered', async () => {
    resetMocks();
    const [first, second, third] = [makeRow(1), makeRow(2), makeRow(3)];
    claim.mockResolvedValueOnce([first, second, third]).mockResolvedValue([]);
    markDelivered.mockResolvedValueOnce(null);

    sendEmail.mockImplementation(async ({ to }) => {
      if (to === second.payload.to) throw new Error('mailgun down');
      if (to === third.payload.to) {
        return { sent: false, reason: 'provider_not_configured' } as const;
      }
      return { sent: true } as const;
    });
    markRetry.mockImplementation(async (_db, { id }) =>
      id === second.id
        ? { outcome: 'failed', row: second }
        : { outcome: 'retried', row: makeRow(0) }
    );

    await expect(dispatchQueuedInviteEmails({ limit: 3, concurrency: 3 })).resolves.toEqual({
      reclaimed: 0,
      claimed: 3,
      delivered: 1,
      retried: 1,
      failed: 1,
    });

    expect(markDelivered).toHaveBeenCalledWith(expect.anything(), {
      id: first.id,
      claimedAt: claimToken(first),
    });
    expect(markRetry).toHaveBeenCalledWith(expect.anything(), {
      id: second.id,
      claimedAt: claimToken(second),
      error: 'mailgun down',
    });
    expect(markRetry).toHaveBeenCalledWith(expect.anything(), {
      id: third.id,
      claimedAt: claimToken(third),
      error: 'provider_not_configured',
    });
  });

  test('aggregates exact counts across batches with out-of-order completion', async () => {
    resetMocks();
    const batchOne = [makeRow(1), makeRow(2), makeRow(3)];
    const batchTwo = [makeRow(4), makeRow(5)];
    claim.mockResolvedValueOnce(batchOne).mockResolvedValueOnce(batchTwo).mockResolvedValue([]);

    const pendingSends: Array<() => void> = [];
    sendEmail.mockImplementation(async ({ to }) => {
      await new Promise<void>(resolve => pendingSends.push(resolve));
      if (to === batchOne[1].payload.to) throw new Error('transient');
      if (to === batchTwo[1].payload.to) {
        return { sent: false, reason: 'provider_not_configured' } as const;
      }
      return { sent: true } as const;
    });
    markRetry.mockImplementation(async (_db, { id }) =>
      id === batchTwo[1].id
        ? { outcome: 'failed', row: batchTwo[1] }
        : { outcome: 'retried', row: batchOne[1] }
    );

    const drain = dispatchQueuedInviteEmails({ limit: 5, concurrency: 2 });
    await flush();
    // Complete batch one in reverse order.
    for (const resolve of pendingSends.splice(0).reverse()) resolve();
    await flush();
    for (const resolve of pendingSends.splice(0)) resolve();
    await flush();
    for (const resolve of pendingSends.splice(0)) resolve();

    await expect(drain).resolves.toEqual({
      reclaimed: 0,
      claimed: 5,
      delivered: 3,
      retried: 1,
      failed: 1,
    });
  });

  test('fails redacted or incomplete invite rows without sending', async () => {
    resetMocks();
    const redacted = makeRow(1, {
      payload: { invitationId: '00000000-0000-4000-8000-000000000001', redacted: true },
    });
    claim.mockResolvedValueOnce([redacted]).mockResolvedValue([]);
    sendEmail.mockResolvedValue({ sent: true });

    await expect(dispatchQueuedInviteEmails({ limit: 1 })).resolves.toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 0,
      retried: 0,
      failed: 1,
    });

    expect(sendEmail).not.toHaveBeenCalled();
    expect(markFailed).toHaveBeenCalledWith(expect.anything(), {
      id: redacted.id,
      claimedAt: claimToken(redacted),
      error: 'invite_payload_incomplete',
    });
  });

  test('redacts recipient, organization, inviter and invite markers from send errors', async () => {
    resetMocks();
    const row = makeRow(1);
    const canary = {
      recipient: 'canary-recipient-7f3a@example.com',
      otherAddress: 'canary-other-9b2d@example.com',
      organization: 'Canary Organization 4a7b',
      inviter: 'Canary Inviter 5e6f',
      token: 'canary-invite-token-8c1d',
    };
    row.payload.to = canary.recipient;
    row.payload.organizationName = canary.organization;
    row.payload.inviterName = canary.inviter;
    row.payload.acceptInviteUrl = `https://app.kilo.ai/users/accept-invite/${canary.token}`;
    claim.mockResolvedValueOnce([row]).mockResolvedValue([]);
    sendEmail.mockRejectedValue(
      new Error(
        `delivery failed to ${canary.recipient} from ${canary.inviter} for ` +
          `${canary.organization} at ${row.payload.acceptInviteUrl} ` +
          `(also ${canary.otherAddress}; token ${canary.token})`
      )
    );

    await expect(dispatchQueuedInviteEmails({ limit: 1 })).resolves.toMatchObject({
      claimed: 1,
      retried: 1,
    });

    const retryError = markRetry.mock.calls[0]?.[1]?.error ?? '';
    expect(retryError).not.toContain(canary.recipient);
    expect(retryError).not.toContain(canary.otherAddress);
    expect(retryError).not.toContain(canary.organization);
    expect(retryError).not.toContain(canary.inviter);
    expect(retryError).not.toContain(canary.token);
    expect(retryError).not.toContain('/users/accept-invite/');

    const logged = loggedText();
    expect(logged).not.toContain(canary.recipient);
    expect(logged).not.toContain(canary.otherAddress);
    expect(logged).not.toContain(canary.organization);
    expect(logged).not.toContain(canary.inviter);
    expect(logged).not.toContain(canary.token);
    expect(logged).not.toContain('/users/accept-invite/');
  });

  test('clamps non-finite limits and skips cleanup for non-positive limits', async () => {
    resetMocks();
    claim.mockResolvedValue([]);
    await dispatchQueuedInviteEmails({ limit: Number.NaN });
    expect(cleanup).toHaveBeenCalledWith(expect.anything(), 100);
    expect(purge).toHaveBeenCalledWith(expect.anything(), 100);
    expect(claim).toHaveBeenCalledWith(expect.anything(), 100);

    resetMocks();
    claim.mockResolvedValue([]);
    await dispatchQueuedInviteEmails({ limit: Number.POSITIVE_INFINITY });
    expect(cleanup).toHaveBeenCalledWith(expect.anything(), 100);
    expect(purge).toHaveBeenCalledWith(expect.anything(), 100);
    expect(claim).toHaveBeenCalledWith(expect.anything(), 100);

    resetMocks();
    await expect(dispatchQueuedInviteEmails({ limit: 0 })).resolves.toEqual({
      reclaimed: 0,
      claimed: 0,
      delivered: 0,
      retried: 0,
      failed: 0,
    });
    expect(cleanup).not.toHaveBeenCalled();
    expect(purge).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();

    resetMocks();
    await expect(dispatchQueuedInviteEmails({ limit: -5 })).resolves.toEqual({
      reclaimed: 0,
      claimed: 0,
      delivered: 0,
      retried: 0,
      failed: 0,
    });
    expect(cleanup).not.toHaveBeenCalled();
    expect(purge).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  test('fails unclaimed rows without sending and clamps concurrency to one', async () => {
    resetMocks();
    const unclaimed = makeRow(1, { claimed_at: null });
    const claimed = makeRow(2);
    claim.mockResolvedValueOnce([unclaimed, claimed]).mockResolvedValue([]);
    sendEmail.mockResolvedValue({ sent: true });

    await expect(dispatchQueuedInviteEmails({ limit: 2, concurrency: 0 })).resolves.toEqual({
      reclaimed: 0,
      claimed: 2,
      delivered: 1,
      retried: 0,
      failed: 1,
    });

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: claimed.payload.to }));
  });
});
