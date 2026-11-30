jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  DISCORD_SERVER_ID: '123456789012345678',
}));

import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { checkDiscordGuildMembership } from './discord-guild-membership';

describe('checkDiscordGuildMembership', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, DISCORD_OAUTH_BOT_TOKEN: 'bot-token' });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('rejects malformed Discord user IDs before fetching', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(checkDiscordGuildMembership('user/1')).rejects.toThrow('Invalid Discord user ID');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('uses fixed-origin Discord API URLs for valid user IDs', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));

    await expect(checkDiscordGuildMembership('234567890123456789')).resolves.toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://discord.com/api/v10/guilds/123456789012345678/members/234567890123456789',
      expect.objectContaining({ headers: { Authorization: 'Bot bot-token' } })
    );
  });

  it('rejects a malformed selected OAuth bot token before dispatch', async () => {
    const originalReader = globalThis.__kilocodeServerSecretRead;
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    installServerSecretRead(
      Object.assign(async () => 'fixture-oauth-bot\r\ninvalid', {
        fromSts: (name: string) => name === 'DISCORD_OAUTH_BOT_TOKEN',
      })
    );
    try {
      await expect(checkDiscordGuildMembership('234567890123456789')).rejects.toHaveProperty(
        'message',
        'Invalid provider credential header'
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
      fetchSpy.mockRestore();
    }
  });
});
