jest.mock('@/lib/organizations/dispatch-invite-email-outbox', () => ({
  dispatchQueuedInviteEmails: jest.fn(),
}));
jest.mock('@/lib/bot/identity-purge-outbox', () => ({
  dispatchQueuedBotIdentityLinkPurges: jest.fn(),
}));
jest.mock('@/lib/webhook-agent/trigger-cleanup-outbox', () => ({
  dispatchQueuedWebhookTriggerCleanups: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: () => jest.fn(),
}));

import { dispatchQueuedBotIdentityLinkPurges } from '@/lib/bot/identity-purge-outbox';
import { dispatchQueuedInviteEmails } from '@/lib/organizations/dispatch-invite-email-outbox';
import { dispatchQueuedWebhookTriggerCleanups } from '@/lib/webhook-agent/trigger-cleanup-outbox';
import { GET } from './route';

const mockInvite = jest.mocked(dispatchQueuedInviteEmails);
const mockBot = jest.mocked(dispatchQueuedBotIdentityLinkPurges);
const mockTriggerCleanup = jest.mocked(dispatchQueuedWebhookTriggerCleanups);

const inviteSummary = { reclaimed: 0, claimed: 1, delivered: 1, retried: 0, failed: 0 };
const botSummary = { reclaimed: 0, claimed: 2, delivered: 2, retried: 0, failed: 0 };
const triggerCleanupSummary = { reclaimed: 0, claimed: 1, delivered: 1, retried: 0, failed: 0 };
const testCronSecret = 'synthetic-cron-secret';
const testAuthorization = ['Bearer', testCronSecret].join(' ');

function request(authorization = testAuthorization) {
  return new Request('https://example.test/api/cron/dispatch-invite-email-outbox', {
    headers: { authorization },
  });
}

beforeEach(() => {
  process.env.CRON_SECRET = testCronSecret;
  mockInvite.mockReset().mockResolvedValue(inviteSummary);
  mockBot.mockReset().mockResolvedValue(botSummary);
  mockTriggerCleanup.mockReset().mockResolvedValue(triggerCleanupSummary);
});

test('drains both outboxes and returns both summaries', async () => {
  const response = await GET(request());

  expect(response.status).toBe(200);
  expect(mockInvite).toHaveBeenCalledTimes(1);
  expect(mockBot).toHaveBeenCalledTimes(1);
  expect(mockTriggerCleanup).toHaveBeenCalledTimes(1);
  await expect(response.json()).resolves.toEqual(
    expect.objectContaining({
      success: true,
      summary: inviteSummary,
      botIdentityPurgeSummary: botSummary,
      webhookTriggerCleanupSummary: triggerCleanupSummary,
      failed: [],
    })
  );
});

test('waits for both drainers and keeps the successful summary when invite email drain fails', async () => {
  let botCompleted = false;
  mockInvite.mockRejectedValueOnce(new Error('synthetic invite failure'));
  mockBot.mockImplementationOnce(async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    botCompleted = true;
    return botSummary;
  });

  const response = await GET(request());

  expect(botCompleted).toBe(true);
  expect(response.status).toBe(500);
  await expect(response.json()).resolves.toEqual(
    expect.objectContaining({
      success: false,
      summary: null,
      botIdentityPurgeSummary: botSummary,
      failed: ['invite_email_outbox'],
    })
  );
});

test('waits for both drainers and keeps the successful summary when bot identity drain fails', async () => {
  let inviteCompleted = false;
  mockBot.mockRejectedValueOnce(new Error('synthetic bot identity failure'));
  mockInvite.mockImplementationOnce(async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    inviteCompleted = true;
    return inviteSummary;
  });

  const response = await GET(request());

  expect(inviteCompleted).toBe(true);
  expect(response.status).toBe(500);
  await expect(response.json()).resolves.toEqual(
    expect.objectContaining({
      success: false,
      summary: inviteSummary,
      botIdentityPurgeSummary: null,
      failed: ['bot_identity_link_purge_outbox'],
    })
  );
});
