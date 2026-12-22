import {
  DISCORD_BOT_CONSENT_PATH,
  discordBotConsentUrl,
  readDiscordBotConsent,
} from './discord-bot-consent';
import {
  startUpstashRestTestServer,
  type UpstashRestTestServer,
} from '@/tests/helpers/upstash-rest-server.helper';

const ORG_ID = '22222222-2222-4222-8222-222222222222';
const INTEGRATION_ID = '11111111-1111-4111-8111-111111111111';

const BASE_CONSENT = {
  guildId: '123456789012345678',
  integrationId: INTEGRATION_ID,
  organizationId: ORG_ID,
  subject: 'user_1',
  providerAccountId: '987654321098765432',
};

describe('Discord bot consent persistence (real @upstash/redis automaticDeserialization: false)', () => {
  let redisServer: UpstashRestTestServer;

  beforeAll(async () => {
    redisServer = await startUpstashRestTestServer();
  });

  beforeEach(() => {
    redisServer.store.clear();
  });

  afterAll(async () => {
    await redisServer.close();
  });

  test('round-trips an organization consent for non-consuming GET and single-use POST consume', async () => {
    const rawUrl = await discordBotConsentUrl(BASE_CONSENT);
    const parsedUrl = new URL(rawUrl);
    expect(parsedUrl.pathname).toBe(DISCORD_BOT_CONSENT_PATH);

    const token = parsedUrl.searchParams.get('state');
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(redisServer.store.get(`discord-bot-consent:${token}`)).toEqual({
      value: JSON.stringify(BASE_CONSENT),
      ex: 600,
    });

    await expect(readDiscordBotConsent(token)).resolves.toEqual(BASE_CONSENT);
    await expect(readDiscordBotConsent(token, false)).resolves.toEqual(BASE_CONSENT);
    await expect(readDiscordBotConsent(token, true)).resolves.toEqual(BASE_CONSENT);
    await expect(readDiscordBotConsent(token)).resolves.toBeNull();
    await expect(readDiscordBotConsent(token, true)).resolves.toBeNull();
  });

  test('round-trips a personal (null organizationId) consent', async () => {
    const personal = { ...BASE_CONSENT, organizationId: null };
    const rawUrl = await discordBotConsentUrl(personal);
    const token = new URL(rawUrl).searchParams.get('state');

    await expect(readDiscordBotConsent(token)).resolves.toEqual(personal);
    await expect(readDiscordBotConsent(token, true)).resolves.toEqual(personal);
    await expect(readDiscordBotConsent(token)).resolves.toBeNull();
  });

  test.each([
    ['null token', null, 'discord-bot-consent:null'],
    ['short token', 'abc', 'discord-bot-consent:abc'],
  ])('rejects %s before querying Redis', async (_label, token, seededKey) => {
    redisServer.store.set(seededKey, { value: JSON.stringify(BASE_CONSENT), ex: 600 });

    await expect(readDiscordBotConsent(token)).resolves.toBeNull();
    await expect(readDiscordBotConsent(token, true)).resolves.toBeNull();
    expect(redisServer.store.has(seededKey)).toBe(true);
  });

  test('returns null for a missing key', async () => {
    const token = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await expect(readDiscordBotConsent(token)).resolves.toBeNull();
    await expect(readDiscordBotConsent(token, true)).resolves.toBeNull();
  });

  test.each([
    ['malformed JSON', '{not-json'],
    ['extra fields', JSON.stringify({ ...BASE_CONSENT, extra: true })],
    ['invalid integrationId', JSON.stringify({ ...BASE_CONSENT, integrationId: 'not-a-uuid' })],
  ])('returns null for stored value with %s', async (_label, raw) => {
    const token = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    redisServer.store.set(`discord-bot-consent:${token}`, { value: raw, ex: 600 });

    await expect(readDiscordBotConsent(token)).resolves.toBeNull();
    await expect(readDiscordBotConsent(token, true)).resolves.toBeNull();
  });
});
