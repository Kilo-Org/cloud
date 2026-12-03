import { SignJWT, decodeJwt, generateKeyPair } from 'jose';
import {
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_GRANT_TYPES,
  UTS_WORK_GRANT_TOKEN_TYPE,
} from '@kilocode/uts-contracts';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { lookupBotGrant } from '@/lib/bot-grants';
import { botCloudAgentToken, BotCloudAgentReconnectRequired } from './cloud-agent-authorization';

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: jest.fn(),
  stsServiceTokenFrom: jest.fn(),
}));
jest.mock('@/lib/bot-grants', () => ({ lookupBotGrant: jest.fn() }));

const installation = '00000000-0000-4000-8000-000000000001';
const tenant = '00000000-0000-4000-8000-000000000002';
const grant = '00000000-0000-4000-8000-000000000003';
const binding = {
  platform: 'slack',
  integrationId: installation,
  providerAccountId: 'actor-1',
  subject: 'linked-kilo-user',
  organizationId: tenant,
};
const issuer = 'http://localhost:8800';
const resource = 'http://localhost:8794';
const sts = 'http://localhost:8790';
const localCaller = 'fixture-caller';
let now: number;

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    NODE_ENV: 'development',
    STS_URL: sts,
    SLACK_BOT_CLOUD_AGENT_TOKEN_ISSUER: 'uts',
    GITHUB_BOT_CLOUD_AGENT_TOKEN_ISSUER: 'uts',
    DISCORD_BOT_CLOUD_AGENT_TOKEN_ISSUER: 'uts',
  });
  jest.clearAllMocks();
  now = 1_800_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  jest.mocked(lookupBotGrant).mockResolvedValue(grant);
  jest.mocked(stsServiceTokenFrom).mockResolvedValue(localCaller);
});

afterEach(() => jest.restoreAllMocks());

function stubIssuer(scope: string, organizationId: string | null, subject = binding.subject) {
  const requested: URLSearchParams[] = [];
  const net = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    expect(req.url).toBe(`${issuer}/token`);
    expect(req.headers.get('authorization')).toBe(`Bearer ${localCaller}`);
    expect(req.redirect).toBe('error');
    requested.push(new URLSearchParams(await req.text()));
    const { privateKey } = await generateKeyPair('EdDSA');
    const second = Math.floor(now / 1000);
    const token = await new SignJWT({
      iss: issuer,
      aud: 'cloud-agent-next',
      sub: subject,
      org: organizationId ?? undefined,
      env: 'development',
      client_id: 'kilo-web',
      req: 'web',
      act: { sub: 'web' },
      sid: grant,
      target: `installation:${installation}`,
      workflow_grant: true,
      iat: second,
      exp: second + 300,
      jti: crypto.randomUUID(),
      scope,
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt' })
      .sign(privateKey);
    return Response.json({
      access_token: token,
      issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
      token_type: 'Bearer',
      expires_in: 300,
      scope,
    });
  });
  return { requested, net };
}

it.each([
  { platform: 'slack', organizationId: tenant, scope: 'cloud-agent-next:slack.session.launch' },
  {
    platform: 'github',
    organizationId: null,
    scope: 'cloud-agent-next:github-bot.session.launch',
  },
  {
    platform: 'discord',
    organizationId: tenant,
    scope: 'cloud-agent-next:discord.session.launch',
  },
])(
  'exchanges the exact $platform grant for one launch token',
  async ({ platform, organizationId, scope }) => {
    const { requested, net } = stubIssuer(scope, organizationId);
    const token = await botCloudAgentToken({
      ...binding,
      platform,
      organizationId,
      operation: 'launch',
    });
    if (!token) throw new Error('Expected the Cloud Agent switch to be armed');
    expect(decodeJwt(token)).toMatchObject({
      sub: binding.subject,
      sid: grant,
      aud: 'cloud-agent-next',
      scope,
      target: `installation:${installation}`,
    });
    expect(net).toHaveBeenCalledTimes(1);
    expect(requested.map(params => Object.fromEntries(params))).toEqual([
      {
        grant_type: UTS_GRANT_TYPES.tokenExchange,
        subject_token: grant,
        subject_token_type: UTS_WORK_GRANT_TOKEN_TYPE,
        scope,
        resource,
        target: `installation:${installation}`,
      },
    ]);
    expect(jest.mocked(lookupBotGrant).mock.calls).toEqual([
      [
        {
          platform,
          integrationId: installation,
          providerAccountId: binding.providerAccountId,
          subject: binding.subject,
          organizationId,
        },
      ],
    ]);
    expect(stsServiceTokenFrom).toHaveBeenCalledWith(sts, {
      audience: 'uts',
      scope: 'uts:token-exchange',
    });
  }
);

it('mints a distinct continue token instead of reusing a launch token', async () => {
  const launch = stubIssuer('cloud-agent-next:slack.session.launch', tenant);
  const launchToken = await botCloudAgentToken({ ...binding, operation: 'launch' });
  launch.net.mockRestore();
  const cont = stubIssuer('cloud-agent-next:slack.session.continue', tenant);
  const continueToken = await botCloudAgentToken({ ...binding, operation: 'continue' });
  if (!launchToken || !continueToken) throw new Error('Expected both mints to succeed');
  expect(decodeJwt(continueToken).scope).toBe('cloud-agent-next:slack.session.continue');
  expect(decodeJwt(continueToken).jti).not.toBe(decodeJwt(launchToken).jti);
  expect(cont.requested.map(params => Object.fromEntries(params))).toEqual([
    {
      grant_type: UTS_GRANT_TYPES.tokenExchange,
      subject_token: grant,
      subject_token_type: UTS_WORK_GRANT_TOKEN_TYPE,
      scope: 'cloud-agent-next:slack.session.continue',
      resource,
      target: `installation:${installation}`,
    },
  ]);
});

it('rejects a token minted for another subject instead of dispatching with it', async () => {
  stubIssuer('cloud-agent-next:slack.session.launch', tenant, 'someone-else');
  await expect(botCloudAgentToken({ ...binding, operation: 'launch' })).rejects.toThrow(
    'unavailable'
  );
});

it('does not contact STS or UTS without the linked actor’s exact grant', async () => {
  jest.mocked(lookupBotGrant).mockResolvedValue(null);
  const net = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected HTTP request'));
  await expect(botCloudAgentToken({ ...binding, operation: 'launch' })).rejects.toBeInstanceOf(
    BotCloudAgentReconnectRequired
  );
  expect(stsServiceTokenFrom).not.toHaveBeenCalled();
  expect(net).not.toHaveBeenCalled();
});

it('treats an issuer-confirmed revoked grant as reconnect, not as permission to sign a legacy token', async () => {
  const net = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }));
  await expect(botCloudAgentToken({ ...binding, operation: 'launch' })).rejects.toBeInstanceOf(
    BotCloudAgentReconnectRequired
  );
  expect(net).toHaveBeenCalledTimes(1);
});

it('leaves the existing sender untouched with the selector unset', async () => {
  delete process.env.SLACK_BOT_CLOUD_AGENT_TOKEN_ISSUER;
  const net = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected HTTP request'));
  await expect(botCloudAgentToken({ ...binding, operation: 'launch' })).resolves.toBeNull();
  expect(lookupBotGrant).not.toHaveBeenCalled();
  expect(net).not.toHaveBeenCalled();
});

it.each([
  ['slack', 'SLACK_BOT_CLOUD_AGENT_TOKEN_ISSUER'],
  ['github', 'GITHUB_BOT_CLOUD_AGENT_TOKEN_ISSUER'],
  ['discord', 'DISCORD_BOT_CLOUD_AGENT_TOKEN_ISSUER'],
] as const)(
  'refuses an explicitly empty %s selector instead of restoring legacy',
  async (platform, selector) => {
    process.env[selector] = '';
    const net = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected HTTP request'));
    await expect(botCloudAgentToken({ ...binding, platform, operation: 'launch' })).rejects.toThrow(
      'unavailable'
    );
    expect(lookupBotGrant).not.toHaveBeenCalled();
    expect(net).not.toHaveBeenCalled();
  }
);
