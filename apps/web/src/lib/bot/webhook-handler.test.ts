const mockSlackWebhook = jest.fn(async () => new Response('ok'));
const mockGetBot = jest.fn(async () => ({ webhooks: { slack: mockSlackWebhook } }));

jest.mock('@/lib/bot', () => ({
  getBot: () => mockGetBot(),
}));

jest.mock('next/server', () => ({
  after: jest.fn(),
}));

import { handleWebhook } from './webhook-handler';

describe('handleWebhook', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('answers an unknown platform without building the bot, so no adapter secret is read', async () => {
    const response = await handleWebhook('unknown', new Request('https://kilo.test/webhook'));

    expect(response.status).toBe(404);
    expect(mockGetBot).not.toHaveBeenCalled();
  });

  it('builds the bot per request and forwards a known platform to its webhook', async () => {
    const request = new Request('https://kilo.test/webhook', { method: 'POST' });

    const response = await handleWebhook('slack', request);

    expect(response.status).toBe(200);
    expect(mockGetBot).toHaveBeenCalledTimes(1);
    expect(mockSlackWebhook).toHaveBeenCalledWith(
      request,
      expect.objectContaining({ waitUntil: expect.any(Function) })
    );
  });

  it('rejects without forwarding when building the bot fails', async () => {
    mockGetBot.mockRejectedValueOnce(new Error('STS unavailable'));

    await expect(
      handleWebhook('slack', new Request('https://kilo.test/webhook', { method: 'POST' }))
    ).rejects.toThrow('STS unavailable');
    expect(mockSlackWebhook).not.toHaveBeenCalled();
  });
});
