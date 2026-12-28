const mockSentryLog = jest.fn();
jest.mock('@/lib/organizations/dispatch-invite-email-outbox', () => ({
  dispatchQueuedInviteEmails: jest.fn(),
}));
jest.mock('@/lib/bot/identity-purge-outbox', () => ({
  dispatchQueuedBotIdentityLinkPurges: jest.fn(),
}));
jest.mock('@/lib/user/webhook-trigger-erasure', () => ({
  dispatchQueuedWebhookTriggerErasures: jest.fn(),
}));
jest.mock('@/lib/kfactory/organization-erasure', () => ({
  dispatchQueuedKFactoryOrganizationErasures: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: () => mockSentryLog,
}));

import { dispatchQueuedBotIdentityLinkPurges } from '@/lib/bot/identity-purge-outbox';
import { dispatchQueuedInviteEmails } from '@/lib/organizations/dispatch-invite-email-outbox';
import { dispatchQueuedKFactoryOrganizationErasures } from '@/lib/kfactory/organization-erasure';
import { dispatchQueuedWebhookTriggerErasures } from '@/lib/user/webhook-trigger-erasure';
import { GET } from './route';

const mockInvite = jest.mocked(dispatchQueuedInviteEmails);
const mockBot = jest.mocked(dispatchQueuedBotIdentityLinkPurges);
const mockWebhookTriggers = jest.mocked(dispatchQueuedWebhookTriggerErasures);
const mockKFactoryOrganizations = jest.mocked(dispatchQueuedKFactoryOrganizationErasures);

const inviteSummary = { reclaimed: 0, claimed: 1, delivered: 1, retried: 0, failed: 0 };
const botSummary = { reclaimed: 0, claimed: 2, delivered: 2, retried: 0, failed: 0 };
const webhookTriggerSummary = { reclaimed: 0, claimed: 3, delivered: 3, retried: 0, failed: 0 };
const kfactoryOrganizationSummary = {
  reclaimed: 0,
  claimed: 1,
  delivered: 1,
  retried: 0,
  failed: 0,
};
const testCronSecret = 'synthetic-cron-secret';
const testAuthorization = ['Bearer', testCronSecret].join(' ');

function request(authorization = testAuthorization) {
  return new Request('https://example.test/api/cron/dispatch-invite-email-outbox', {
    headers: { authorization },
  });
}

beforeEach(() => {
  process.env.CRON_SECRET = testCronSecret;
  mockSentryLog.mockClear();
  mockInvite.mockReset().mockResolvedValue(inviteSummary);
  mockBot.mockReset().mockResolvedValue(botSummary);
  mockWebhookTriggers.mockReset().mockResolvedValue(webhookTriggerSummary);
  mockKFactoryOrganizations.mockReset().mockResolvedValue(kfactoryOrganizationSummary);
});

test('drains all outboxes and returns their summaries', async () => {
  const response = await GET(request());

  expect(response.status).toBe(200);
  expect(mockInvite).toHaveBeenCalledTimes(1);
  expect(mockBot).toHaveBeenCalledTimes(1);
  expect(mockWebhookTriggers).toHaveBeenCalledTimes(1);
  expect(mockKFactoryOrganizations).toHaveBeenCalledTimes(1);
  await expect(response.json()).resolves.toEqual(
    expect.objectContaining({
      success: true,
      summary: inviteSummary,
      botIdentityPurgeSummary: botSummary,
      webhookTriggerErasureSummary: webhookTriggerSummary,
      kfactoryOrganizationErasureSummary: kfactoryOrganizationSummary,
      failed: [],
    })
  );
});

test('waits for all drainers and keeps the successful summaries when invite email drain fails', async () => {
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
      webhookTriggerErasureSummary: webhookTriggerSummary,
      failed: ['invite_email_outbox'],
    })
  );
  expect(mockSentryLog).toHaveBeenCalledWith('Cron outbox drain failed: invite_email_outbox', {
    failures: { invite_email_outbox: 'synthetic invite failure' },
  });
});

test('waits for all drainers and keeps the successful summaries when bot identity drain fails', async () => {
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
      webhookTriggerErasureSummary: webhookTriggerSummary,
      failed: ['bot_identity_link_purge_outbox'],
    })
  );
  expect(mockSentryLog).toHaveBeenCalledWith(
    'Cron outbox drain failed: bot_identity_link_purge_outbox',
    { failures: { bot_identity_link_purge_outbox: 'synthetic bot identity failure' } }
  );
});

test('reports webhook trigger erasure drain failures alongside the other summaries', async () => {
  mockWebhookTriggers.mockRejectedValueOnce(new Error('synthetic webhook trigger failure'));

  const response = await GET(request());

  expect(response.status).toBe(500);
  await expect(response.json()).resolves.toEqual(
    expect.objectContaining({
      success: false,
      summary: inviteSummary,
      botIdentityPurgeSummary: botSummary,
      webhookTriggerErasureSummary: null,
      failed: ['webhook_trigger_erasure_outbox'],
    })
  );
  expect(mockSentryLog).toHaveBeenCalledWith(
    'Cron outbox drain failed: webhook_trigger_erasure_outbox',
    { failures: { webhook_trigger_erasure_outbox: 'synthetic webhook trigger failure' } }
  );
});

test('logs non-Error rejection reasons as strings', async () => {
  mockBot.mockRejectedValueOnce('synthetic string failure');

  const response = await GET(request());

  expect(response.status).toBe(500);
  expect(mockSentryLog).toHaveBeenCalledWith(
    'Cron outbox drain failed: bot_identity_link_purge_outbox',
    { failures: { bot_identity_link_purge_outbox: 'synthetic string failure' } }
  );
});

test('reports KFactory organization erasure drain failures alongside the other summaries', async () => {
  mockKFactoryOrganizations.mockRejectedValueOnce(
    new Error('synthetic KFactory organization failure')
  );

  const response = await GET(request());

  expect(response.status).toBe(500);
  await expect(response.json()).resolves.toEqual(
    expect.objectContaining({
      success: false,
      summary: inviteSummary,
      botIdentityPurgeSummary: botSummary,
      webhookTriggerErasureSummary: webhookTriggerSummary,
      kfactoryOrganizationErasureSummary: null,
      failed: ['kfactory_organization_erasure_outbox'],
    })
  );
  expect(mockSentryLog).toHaveBeenCalledWith(
    'Cron outbox drain failed: kfactory_organization_erasure_outbox',
    {
      failures: { kfactory_organization_erasure_outbox: 'synthetic KFactory organization failure' },
    }
  );
});
