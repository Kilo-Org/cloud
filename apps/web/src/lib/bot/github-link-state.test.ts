import { createHash } from 'node:crypto';
import {
  consumeGitHubBotConsent,
  createGitHubBotLinkState,
  rememberGitHubBotConsent,
  verifyGitHubBotLinkState,
} from './github-link-state';
import { createSignedToken } from '@/lib/signed-token';
import {
  startUpstashRestTestServer,
  type UpstashRestTestServer,
} from '@/tests/helpers/upstash-rest-server.helper';

test.each(['standard', 'lite'] as const)(
  'preserves optional %s app identity',
  async githubAppType => {
    const platformIntegrationId = '00000000-0000-4000-8000-000000000099';
    const state = await createGitHubBotLinkState(
      'user-1',
      '777',
      '/github/link',
      githubAppType,
      platformIntegrationId
    );
    expect(await verifyGitHubBotLinkState(state)).toEqual({
      userId: 'user-1',
      installationId: '777',
      callbackPath: '/github/link',
      githubAppType,
      platformIntegrationId,
    });
  }
);

test('rejects a malformed platform integration identity', async () => {
  const state = await createSignedToken({
    userId: 'user-1',
    installationId: '777',
    callbackPath: '/github/link',
    platformIntegrationId: 'not-a-uuid',
  });
  expect(await verifyGitHubBotLinkState(state)).toBeNull();
});

test('accepts legacy state without app identity as Standard-compatible', async () => {
  const state = await createGitHubBotLinkState('user-1', '777');
  expect(await verifyGitHubBotLinkState(state)).toMatchObject({
    userId: 'user-1',
    installationId: '777',
    githubAppType: undefined,
  });
});

test('rejects a tampered signed state', async () => {
  const state = await createGitHubBotLinkState(
    'user-1',
    '777',
    '/github/link',
    'standard',
    '00000000-0000-4000-8000-000000000099'
  );
  const finalCharacter = state.at(-1);
  const tampered = `${state.slice(0, -1)}${finalCharacter === 'a' ? 'b' : 'a'}`;
  expect(await verifyGitHubBotLinkState(tampered)).toBeNull();
});

test('rejects state after the ten-minute TTL', async () => {
  jest.useFakeTimers();
  try {
    jest.setSystemTime(new Date('2026-09-10T12:00:00.000Z'));
    const state = await createGitHubBotLinkState(
      'user-1',
      '777',
      '/github/link',
      'standard',
      '00000000-0000-4000-8000-000000000099'
    );
    jest.advanceTimersByTime(10 * 60_000 + 1_000);
    expect(await verifyGitHubBotLinkState(state)).toBeNull();
  } finally {
    jest.useRealTimers();
  }
});

describe('GitHub bot consent persistence (real @upstash/redis automaticDeserialization: false)', () => {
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

  test('round-trips an organization consent once and rejects replay', async () => {
    const orgId = '9eaf084e-06c7-4322-b622-9450fbd503be';
    const state = 'signed.github-state-org';

    await rememberGitHubBotConsent(state, orgId);

    const key = `github-bot-consent:${createHash('sha256').update(state).digest('hex')}`;
    expect(redisServer.store.get(key)).toEqual({
      value: JSON.stringify({ organizationId: orgId }),
      ex: 600,
    });

    await expect(consumeGitHubBotConsent(state, orgId)).resolves.toBe(true);
    await expect(consumeGitHubBotConsent(state, orgId)).resolves.toBe(false);
  });

  test('round-trips a personal (null organization) consent once and rejects missing keys', async () => {
    const state = 'signed.github-state-personal';

    await expect(consumeGitHubBotConsent(state, null)).resolves.toBe(false);

    await rememberGitHubBotConsent(state, null);
    await expect(consumeGitHubBotConsent(state, null)).resolves.toBe(true);
    await expect(consumeGitHubBotConsent(state, null)).resolves.toBe(false);
  });

  test('rejects a mismatched organization and still consumes the entry', async () => {
    const orgA = '11111111-1111-4111-8111-111111111111';
    const orgB = '22222222-2222-4222-8222-222222222222';
    const state = 'signed.github-state-mismatch';

    await rememberGitHubBotConsent(state, orgA);

    await expect(consumeGitHubBotConsent(state, orgB)).resolves.toBe(false);
    await expect(consumeGitHubBotConsent(state, orgA)).resolves.toBe(false);
  });

  test.each<[string, string, string | null]>([
    ['malformed JSON', '{not-json', null],
    ['non-UUID organizationId', JSON.stringify({ organizationId: 'not-a-uuid' }), 'not-a-uuid'],
    ['unexpected extra fields', JSON.stringify({ organizationId: null, extra: true }), null],
  ])('rejects stored consent with %s', async (_label, raw, expectedOrgId) => {
    const state = `signed.github-state-bad-${_label}`;
    const key = `github-bot-consent:${createHash('sha256').update(state).digest('hex')}`;
    redisServer.store.set(key, { value: raw, ex: 600 });

    await expect(consumeGitHubBotConsent(state, expectedOrgId)).resolves.toBe(false);
  });
});
