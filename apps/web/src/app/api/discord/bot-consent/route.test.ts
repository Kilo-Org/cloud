import { beforeEach, describe, expect, test } from '@jest/globals';
import { enrollBotGrant } from '@/lib/bot-grants';
import {
  DISCORD_BOT_CONSENT_PATH,
  readDiscordBotConsent,
} from '@/lib/discord-bot/discord-bot-consent';
import { getInstallationByGuildId } from '@/lib/integrations/discord-service';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { GET, POST } from './route';

jest.mock('@/lib/bot-grants', () => ({
  enrollBotGrant: jest.fn(),
}));

jest.mock('@/lib/discord-bot/discord-bot-consent', () => ({
  DISCORD_BOT_CONSENT_PATH: '/api/discord/bot-consent',
  readDiscordBotConsent: jest.fn(),
}));

jest.mock('@/lib/integrations/discord-service', () => ({
  getInstallationByGuildId: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

const mockedEnrollBotGrant = jest.mocked(enrollBotGrant);
const mockedReadDiscordBotConsent = jest.mocked(readDiscordBotConsent);
const mockedGetInstallationByGuildId = jest.mocked(getInstallationByGuildId);
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

const CONSENT_STATE = {
  subject: 'user_1',
  guildId: 'guild_1',
  integrationId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  providerAccountId: 'discord_user_1',
};

function postConsent(headers: Record<string, string>, state = 'consent-token'): Request {
  const body = new URLSearchParams({ state });
  return new Request(`http://localhost:3000${DISCORD_BOT_CONSENT_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...headers,
    },
    body,
  });
}

describe('/api/discord/bot-consent', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedReadDiscordBotConsent.mockResolvedValue(CONSENT_STATE as never);
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: CONSENT_STATE.subject },
      authFailedResponse: null,
    } as never);
    mockedGetInstallationByGuildId.mockResolvedValue({
      id: CONSENT_STATE.integrationId,
      owned_by_organization_id: CONSENT_STATE.organizationId,
    } as never);
    mockedEnrollBotGrant.mockResolvedValue('linked');
  });

  test('refuses an oversized form before reading the consent state', async () => {
    const response = await POST(
      postConsent({ origin: 'null', 'sec-fetch-site': 'same-origin' }, 'x'.repeat(17 * 1024))
    );

    expect(response.status).toBe(413);
    expect(mockedReadDiscordBotConsent).not.toHaveBeenCalled();
    expect(mockedEnrollBotGrant).not.toHaveBeenCalled();
  });

  test('accepts the Origin: null POST produced by the no-referrer consent page', async () => {
    const consent = await GET(
      new Request(`http://localhost:3000${DISCORD_BOT_CONSENT_PATH}?state=consent-token`)
    );
    expect(consent.status).toBe(200);
    expect(consent.headers.get('referrer-policy')).toBe('no-referrer');
    await expect(consent.text()).resolves.toContain(
      `<form method="post" action="${DISCORD_BOT_CONSENT_PATH}">`
    );

    const response = await POST(
      postConsent({
        origin: 'null',
        'sec-fetch-site': 'same-origin',
      })
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain('Account linked');
    expect(mockedEnrollBotGrant).toHaveBeenCalledWith(expect.any(Request), {
      platform: 'discord',
      integrationId: CONSENT_STATE.integrationId,
      providerAccountId: CONSENT_STATE.providerAccountId,
      providerInstallationId: CONSENT_STATE.guildId,
      organizationId: CONSENT_STATE.organizationId,
      subject: CONSENT_STATE.subject,
    });
  });

  test('accepts a matching Origin fallback when Sec-Fetch-Site is absent', async () => {
    const response = await POST(postConsent({ origin: 'http://localhost:3000' }));

    expect(response.status).toBe(200);
    expect(mockedEnrollBotGrant).toHaveBeenCalledTimes(1);
  });

  test.each<[string, Record<string, string>]>([
    ['cross-site with Origin: null', { origin: 'null', 'sec-fetch-site': 'cross-site' }],
    ['same-site with Origin: null', { origin: 'null', 'sec-fetch-site': 'same-site' }],
    ['Origin: null without Sec-Fetch-Site', { origin: 'null' }],
    ['missing Origin and Sec-Fetch-Site', {}],
    [
      'matching Origin with cross-site Sec-Fetch-Site',
      { origin: 'http://localhost:3000', 'sec-fetch-site': 'cross-site' },
    ],
    [
      'foreign Origin with same-origin Sec-Fetch-Site',
      { origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' },
    ],
  ])('rejects POST %s with 403 before reading consent state', async (_label, headers) => {
    const response = await POST(postConsent(headers));

    expect(response.status).toBe(403);
    expect(mockedReadDiscordBotConsent).not.toHaveBeenCalled();
    expect(mockedEnrollBotGrant).not.toHaveBeenCalled();
  });
});
