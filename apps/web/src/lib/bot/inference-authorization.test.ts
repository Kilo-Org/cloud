import { SignJWT, decodeJwt, generateKeyPair } from 'jose';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import {
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_GRANT_TYPES,
  UTS_WORK_GRANT_TOKEN_TYPE,
  type BotRuntimePlatform,
} from '@kilocode/uts-contracts';
import { stsCallerToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { lookupBotGrant } from '@/lib/bot-grants';
import {
  botInferenceAuthorization,
  BotInferenceReconnectRequired,
  clearBotInferenceTokenCache,
  evictBotInferenceTokens,
} from './inference-authorization';
import {
  cachedInferenceToken,
  inferenceBindingKey,
  startInferenceExchange,
  type InferenceToken,
} from './inference-token-cache';

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsCallerToken: jest.fn(),
}));
jest.mock('@/lib/bot-grants', () => ({ lookupBotGrant: jest.fn() }));

const installation = '00000000-0000-4000-8000-000000000001';
const tenant = '00000000-0000-4000-8000-000000000002';
const grant = '00000000-0000-4000-8000-000000000003';
const binding = {
  platform: 'slack',
  adapter: 'slack',
  integrationId: installation,
  providerAccountId: 'actor-1',
  subject: 'linked-kilo-user',
  organizationId: tenant,
};
const issuer = 'http://localhost:8800';
const gateway = 'http://localhost:3010';
const completions = `${gateway}/api/v1/chat/completions`;
const localCaller = 'fixture-caller';
let now: number;

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    NODE_ENV: 'development',
    STS_URL: LOCAL_STS_ISSUER,
  });
  jest.clearAllMocks();
  clearBotInferenceTokenCache();
  now = 1_800_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  jest.mocked(lookupBotGrant).mockResolvedValue(grant);
  jest.mocked(stsCallerToken).mockResolvedValue(localCaller);
});

afterEach(() => jest.restoreAllMocks());

it.each([
  { platform: 'slack', organizationId: tenant, scope: 'kilo-gateway:slack.inference' },
  { platform: 'github', organizationId: null, scope: 'kilo-gateway:github-bot.inference' },
])(
  'sends the exact $platform grant to UTS and renews only before reuse would expire',
  async ({ platform, organizationId, scope }) => {
    const { privateKey } = await generateKeyPair('EdDSA');
    const sentJtis: string[] = [];
    const requested: URLSearchParams[] = [];
    const target = `installation:${installation}`;
    const net = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      if (req.url === `${issuer}/token`) {
        expect(req.headers.get('authorization') === `Bearer ${localCaller}`).toBe(true);
        expect(req.redirect).toBe('error');
        requested.push(new URLSearchParams(await req.text()));
        const second = Math.floor(now / 1000);
        const token = await new SignJWT({
          iss: issuer,
          aud: 'kilo-gateway',
          sub: binding.subject,
          org: organizationId ?? undefined,
          env: 'development',
          client_id: 'kilo-web',
          req: 'web',
          act: { sub: 'web' },
          sid: grant,
          target,
          workflow_grant: true,
          iat: second,
          exp: second + 30,
          jti: crypto.randomUUID(),
          scope,
        })
          .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt' })
          .sign(privateKey);
        return Response.json({
          access_token: token,
          issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
          token_type: 'Bearer',
          expires_in: 30,
          scope,
        });
      }
      expect(req.url).toBe(completions);
      expect(req.redirect).toBe('error');
      expect(req.method).toBe('POST');
      expect(req.headers.get('x-kilocode-organizationid')).toBe(organizationId);
      const claims = decodeJwt(req.headers.get('authorization')?.slice(7) ?? '');
      expect(claims).toMatchObject({
        sub: binding.subject,
        sid: grant,
        aud: 'kilo-gateway',
        scope,
        target,
      });
      if (!claims.jti) throw new Error('Gateway received no credential ID');
      sentJtis.push(claims.jti);
      return Response.json({ ok: true });
    });
    const sender = await botInferenceAuthorization({
      ...binding,
      adapter: platform,
      platform,
      organizationId,
    });
    if (!sender) throw new Error('Expected the inference switch to be armed');
    const send = () =>
      sender.fetch(`${sender.baseURL}/chat/completions`, {
        method: 'POST',
        headers: organizationId ? { 'x-kilocode-organizationid': organizationId } : undefined,
        body: '{}',
      });
    await send();
    await send();
    now += 16_000;
    await Promise.all([send(), send()]);
    expect(sentJtis[0]).toBe(sentJtis[1]);
    expect(sentJtis[2]).not.toBe(sentJtis[0]);
    expect(sentJtis[2]).toBe(sentJtis[3]);
    expect(jest.mocked(lookupBotGrant).mock.calls).toEqual(
      Array.from({ length: 2 }, () => [
        {
          platform,
          integrationId: installation,
          providerAccountId: binding.providerAccountId,
          subject: binding.subject,
          organizationId,
        },
      ])
    );
    expect(requested.map(params => Object.fromEntries(params))).toEqual(
      Array.from({ length: 2 }, () => ({
        grant_type: UTS_GRANT_TYPES.tokenExchange,
        subject_token: grant,
        subject_token_type: UTS_WORK_GRANT_TOKEN_TYPE,
        scope,
        resource: gateway,
        target,
      }))
    );
    expect(stsCallerToken).toHaveBeenCalledWith('development', {
      audience: 'uts',
      scope: 'uts:token-exchange',
    });
    await expect(
      sender.fetch('http://localhost:3010/api/unrelated', { method: 'POST' })
    ).rejects.toThrow('unavailable');
    await expect(
      sender.fetch('http://localhost:3010/api/openrouter/chat/completions', { method: 'POST' })
    ).rejects.toThrow('unavailable');
    expect(net).toHaveBeenCalledTimes(6);
  }
);

it('rejects a token minted for another client identity', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  const scope = 'kilo-gateway:slack.inference';
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url !== `${issuer}/token`) throw new Error('unexpected HTTP request');
    const second = Math.floor(now / 1000);
    const token = await new SignJWT({
      iss: issuer,
      aud: 'kilo-gateway',
      sub: binding.subject,
      org: binding.organizationId ?? undefined,
      env: 'development',
      client_id: 'another-client',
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
  await expect(botInferenceAuthorization(binding)).rejects.toThrow('unavailable');
});

it('does not contact STS, UTS or Gateway without the linked actor’s exact grant', async () => {
  jest.mocked(lookupBotGrant).mockResolvedValue(null);
  const net = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected HTTP request'));
  await expect(botInferenceAuthorization(binding)).rejects.toBeInstanceOf(
    BotInferenceReconnectRequired
  );
  expect(stsCallerToken).not.toHaveBeenCalled();
  expect(net).not.toHaveBeenCalled();
});

it('returns null for platforms without an inference scope and rejects a mismatched adapter', async () => {
  const net = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected HTTP request'));
  await expect(
    botInferenceAuthorization({ ...binding, platform: 'discord', adapter: 'discord' })
  ).resolves.toBeNull();
  await expect(
    botInferenceAuthorization({ ...binding, platform: 'discord', adapter: 'slack' })
  ).resolves.toBeNull();
  await expect(botInferenceAuthorization({ ...binding, adapter: 'github' })).rejects.toThrow(
    'unavailable'
  );
  expect(jest.mocked(lookupBotGrant)).not.toHaveBeenCalled();
  expect(stsCallerToken).not.toHaveBeenCalled();
  expect(net).not.toHaveBeenCalled();
});

it('authorizes any platform the contract grants an inference scope', async () => {
  const exchangeBotWorkGrant = jest.fn().mockResolvedValue({
    value: 'discord-token',
    expiresAt: Math.floor(now / 1000) + 300,
    resource: gateway,
  });
  jest.doMock('@kilocode/uts-contracts', () => {
    const actual = jest.requireActual<{
      BOT_INFERENCE_SCOPES: Record<string, string | null>;
    }>('@kilocode/uts-contracts');
    return {
      ...actual,
      BOT_INFERENCE_SCOPES: {
        ...actual.BOT_INFERENCE_SCOPES,
        discord: 'kilo-gateway:discord.inference',
      },
    };
  });
  jest.doMock('./work-grant-authorization', () => ({ exchangeBotWorkGrant }));
  try {
    await jest.isolateModulesAsync(async () => {
      const { botInferenceAuthorization } = await import('./inference-authorization');
      const sender = await botInferenceAuthorization({
        ...binding,
        platform: 'discord',
        adapter: 'discord',
      });
      expect(sender).not.toBeNull();
      expect(exchangeBotWorkGrant).toHaveBeenCalledWith(
        expect.objectContaining({
          platform: 'discord',
          scope: 'kilo-gateway:discord.inference',
        })
      );
    });
  } finally {
    jest.dontMock('./work-grant-authorization');
    jest.dontMock('@kilocode/uts-contracts');
  }
});

it('keys cached bindings for every bot runtime platform and bounds the cache', async () => {
  const platforms: BotRuntimePlatform[] = ['slack', 'github', 'discord'];
  const keys = platforms.map(platform =>
    inferenceBindingKey({
      platform,
      integrationId: installation,
      providerAccountId: binding.providerAccountId,
      subject: binding.subject,
      organizationId: binding.organizationId,
    })
  );
  expect(new Set(keys).size).toBe(platforms.length);

  const cacheBinding = (providerAccountId: string) => ({
    platform: 'slack' as const,
    integrationId: installation,
    providerAccountId,
    subject: binding.subject,
    organizationId: binding.organizationId,
  });
  const token: InferenceToken = {
    value: 'bounded-token',
    expiresAt: Math.floor(now / 1000) + 300,
    resource: gateway,
  };
  const first = cacheBinding('bounded-0');
  const firstKey = inferenceBindingKey(first);
  let lastKey = firstKey;
  for (let index = 0; index < 1025; index += 1) {
    const current = cacheBinding(`bounded-${index}`);
    lastKey = inferenceBindingKey(current);
    await startInferenceExchange(lastKey, current, async () => token);
  }
  expect(cachedInferenceToken(firstKey)).toBeUndefined();
  expect(cachedInferenceToken(lastKey)).toBe(token);
});

it('treats an issuer-confirmed revoked grant as reconnect, not as permission to sign a legacy token', async () => {
  const net = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }));
  await expect(botInferenceAuthorization(binding)).rejects.toBeInstanceOf(
    BotInferenceReconnectRequired
  );
  expect(net).toHaveBeenCalledTimes(1);
});

it('turns repeated Gateway bot-link refusals into reconnect and never signs a legacy token', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  const sent: string[] = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    sent.push(req.url);
    if (req.url === `${issuer}/token`) {
      const second = Math.floor(Date.now() / 1000);
      const token = await new SignJWT({
        iss: issuer,
        aud: 'kilo-gateway',
        sub: binding.subject,
        org: binding.organizationId ?? undefined,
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
        scope: 'kilo-gateway:slack.inference',
      })
        .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt' })
        .sign(privateKey);
      return Response.json({
        access_token: token,
        issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
        token_type: 'Bearer',
        expires_in: 300,
        scope: 'kilo-gateway:slack.inference',
      });
    }
    // The link retired after the exchange: the Gateway refuses the signed grant, not the form.
    return Response.json({ success: false, error: 'access_denied' }, { status: 403 });
  });
  const sender = await botInferenceAuthorization(binding);
  if (!sender) throw new Error('Expected the inference switch to be armed');
  await expect(
    sender.fetch(`${sender.baseURL}/chat/completions`, { method: 'POST', body: '{}' })
  ).rejects.toBeInstanceOf(BotInferenceReconnectRequired);
  expect(sent).toEqual([
    `${issuer}/token`,
    `${gateway}/api/v1/chat/completions`,
    `${issuer}/token`,
    `${gateway}/api/v1/chat/completions`,
  ]);
  expect(jest.mocked(lookupBotGrant)).toHaveBeenCalledTimes(2);
});

it('returns a non-matching 403 untouched so the caller still reads its body', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url === `${issuer}/token`) {
      const second = Math.floor(Date.now() / 1000);
      const token = await new SignJWT({
        iss: issuer,
        aud: 'kilo-gateway',
        sub: binding.subject,
        org: binding.organizationId ?? undefined,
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
        scope: 'kilo-gateway:slack.inference',
      })
        .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt' })
        .sign(privateKey);
      return Response.json({
        access_token: token,
        issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
        token_type: 'Bearer',
        expires_in: 300,
        scope: 'kilo-gateway:slack.inference',
      });
    }
    // Another 403 class (a domain block), which is not a retired link.
    return Response.json(
      { success: false, error: 'Access denied (R0)' },
      { status: 403, headers: { 'x-fixture': 'kept' } }
    );
  });
  const sender = await botInferenceAuthorization(binding);
  if (!sender) throw new Error('Expected the inference switch to be armed');
  const response = await sender.fetch(`${sender.baseURL}/chat/completions`, {
    method: 'POST',
    body: '{}',
  });
  expect(response.status).toBe(403);
  expect(response.headers.get('x-fixture')).toBe('kept');
  await expect(response.json()).resolves.toEqual({ success: false, error: 'Access denied (R0)' });
});

type PrivateKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

type SignedBinding = Pick<typeof binding, 'platform' | 'integrationId' | 'subject'> & {
  organizationId: string | null;
};

function inferenceScope(platform: string) {
  return platform === 'github'
    ? 'kilo-gateway:github-bot.inference'
    : 'kilo-gateway:slack.inference';
}

async function signInferenceToken(
  privateKey: PrivateKey,
  options: SignedBinding & { expiresIn?: number; jti?: string; grantId?: string } = binding
) {
  const second = Math.floor(now / 1000);
  return new SignJWT({
    iss: issuer,
    aud: 'kilo-gateway',
    sub: options.subject,
    org: options.organizationId ?? undefined,
    env: 'development',
    client_id: 'kilo-web',
    req: 'web',
    act: { sub: 'web' },
    sid: options.grantId ?? grant,
    target: `installation:${options.integrationId}`,
    workflow_grant: true,
    iat: second,
    exp: second + (options.expiresIn ?? 300),
    jti: options.jti ?? crypto.randomUUID(),
    scope: inferenceScope(options.platform),
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt' })
    .sign(privateKey);
}

it('reuses one exchanged token across calls for the same binding', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  let exchanges = 0;
  let organizationId: string | null = binding.organizationId;
  const gatewayJtis: string[] = [];
  const net = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url === `${issuer}/token`) {
      exchanges += 1;
      const token = await signInferenceToken(privateKey, { ...binding, organizationId });
      return Response.json({
        access_token: token,
        issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
        token_type: 'Bearer',
        expires_in: 300,
        scope: 'kilo-gateway:slack.inference',
      });
    }
    expect(req.url).toBe(completions);
    const claims = decodeJwt(req.headers.get('authorization')?.slice(7) ?? '');
    gatewayJtis.push(String(claims.jti));
    return Response.json({ ok: true });
  });
  const first = await botInferenceAuthorization(binding);
  const second = await botInferenceAuthorization(binding);
  if (!first || !second) throw new Error('Expected the inference switch to be armed');
  await first.fetch(completions, { method: 'POST', body: '{}' });
  await second.fetch(completions, { method: 'POST', body: '{}' });
  expect(jest.mocked(lookupBotGrant)).toHaveBeenCalledTimes(1);
  expect(exchanges).toBe(1);
  expect(net).toHaveBeenCalledTimes(3);
  expect(gatewayJtis).toHaveLength(2);
  expect(gatewayJtis[0]).toBe(gatewayJtis[1]);

  const otherOrganizationId = '00000000-0000-4000-8000-000000000004';
  organizationId = otherOrganizationId;
  await botInferenceAuthorization({ ...binding, organizationId: otherOrganizationId });
  expect(jest.mocked(lookupBotGrant)).toHaveBeenCalledTimes(2);
  expect(exchanges).toBe(2);
});

it('coalesces concurrent exchanges and does not cache rejected exchanges', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  let exchanges = 0;
  let release = () => {};
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url !== `${issuer}/token`) throw new Error('unexpected HTTP request');
    exchanges += 1;
    await gate;
    const token = await signInferenceToken(privateKey);
    return Response.json({
      access_token: token,
      issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
      token_type: 'Bearer',
      expires_in: 300,
      scope: 'kilo-gateway:slack.inference',
    });
  });
  const pending = Promise.all([
    botInferenceAuthorization(binding),
    botInferenceAuthorization(binding),
  ]);
  release();
  const [first, second] = await pending;
  expect(first).not.toBeNull();
  expect(second).not.toBeNull();
  expect(jest.mocked(lookupBotGrant)).toHaveBeenCalledTimes(1);
  expect(exchanges).toBe(1);

  const rejectedBinding = { ...binding, providerAccountId: 'actor-rejected' };
  jest.mocked(lookupBotGrant).mockResolvedValueOnce(null);
  await expect(botInferenceAuthorization(rejectedBinding)).rejects.toBeInstanceOf(
    BotInferenceReconnectRequired
  );
  await expect(botInferenceAuthorization(rejectedBinding)).resolves.not.toBeNull();
  expect(jest.mocked(lookupBotGrant)).toHaveBeenCalledTimes(3);
  expect(exchanges).toBe(2);
});

it('re-exchanges a gateway-refused cached token once and evicts on explicit eviction', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  let exchanges = 0;
  let refused = false;
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url === `${issuer}/token`) {
      exchanges += 1;
      const token = await signInferenceToken(privateKey);
      return Response.json({
        access_token: token,
        issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
        token_type: 'Bearer',
        expires_in: 300,
        scope: 'kilo-gateway:slack.inference',
      });
    }
    expect(req.url).toBe(completions);
    if (!refused) {
      refused = true;
      return Response.json({ success: false, error: 'access_denied' }, { status: 403 });
    }
    return Response.json({ ok: true });
  });
  const first = await botInferenceAuthorization(binding);
  if (!first) throw new Error('Expected the inference switch to be armed');
  expect(exchanges).toBe(1);
  const response = await first.fetch(completions, { method: 'POST', body: '{}' });
  expect(response.status).toBe(200);
  expect(exchanges).toBe(2);
  await first.fetch(completions, { method: 'POST', body: '{}' });
  expect(exchanges).toBe(2);

  evictBotInferenceTokens({ subject: binding.subject });
  await botInferenceAuthorization(binding);
  expect(exchanges).toBe(3);
  clearBotInferenceTokenCache();
  await botInferenceAuthorization(binding);
  expect(exchanges).toBe(4);
  expect(jest.mocked(lookupBotGrant)).toHaveBeenCalledTimes(4);
});

it('keys cached tokens by the full binding', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  let current: typeof binding = binding;
  let exchanges = 0;
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url !== `${issuer}/token`) throw new Error('unexpected HTTP request');
    exchanges += 1;
    const token = await signInferenceToken(privateKey, current);
    return Response.json({
      access_token: token,
      issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
      token_type: 'Bearer',
      expires_in: 300,
      scope: inferenceScope(current.platform),
    });
  });
  await botInferenceAuthorization(binding);
  expect(exchanges).toBe(1);
  const variants: (typeof binding)[] = [
    { ...binding, platform: 'github', adapter: 'github' },
    { ...binding, integrationId: '00000000-0000-4000-8000-000000000005' },
    { ...binding, providerAccountId: 'actor-2' },
    { ...binding, subject: 'other-kilo-user' },
    { ...binding, organizationId: '00000000-0000-4000-8000-000000000006' },
  ];
  let expected = 1;
  for (const variant of variants) {
    current = variant;
    await botInferenceAuthorization(variant);
    expected += 1;
    expect(exchanges).toBe(expected);
    await botInferenceAuthorization(variant);
    expect(exchanges).toBe(expected);
  }
  current = binding;
  await botInferenceAuthorization(binding);
  expect(exchanges).toBe(expected);
});

it('evicts only the bindings matched by the filter', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  let current: typeof binding = binding;
  let exchanges = 0;
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url !== `${issuer}/token`) throw new Error('unexpected HTTP request');
    exchanges += 1;
    const token = await signInferenceToken(privateKey, current);
    return Response.json({
      access_token: token,
      issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
      token_type: 'Bearer',
      expires_in: 300,
      scope: inferenceScope(current.platform),
    });
  });
  const other = { ...binding, providerAccountId: 'actor-2' };
  await botInferenceAuthorization(binding);
  current = other;
  await botInferenceAuthorization(other);
  expect(exchanges).toBe(2);
  evictBotInferenceTokens({ providerAccountId: other.providerAccountId });
  current = other;
  await botInferenceAuthorization(other);
  expect(exchanges).toBe(3);
  current = binding;
  await botInferenceAuthorization(binding);
  expect(exchanges).toBe(3);
});

it('does not cache an exchange evicted while it is in flight', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  let exchanges = 0;
  let releaseExchange = () => {};
  const gate = new Promise<void>(resolve => {
    releaseExchange = resolve;
  });
  let exchangeStarted = () => {};
  const started = new Promise<void>(resolve => {
    exchangeStarted = resolve;
  });
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url !== `${issuer}/token`) throw new Error('unexpected HTTP request');
    exchanges += 1;
    if (exchanges === 1) {
      exchangeStarted();
      await gate;
    }
    const token = await signInferenceToken(privateKey);
    return Response.json({
      access_token: token,
      issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
      token_type: 'Bearer',
      expires_in: 300,
      scope: 'kilo-gateway:slack.inference',
    });
  });
  const pending = botInferenceAuthorization(binding);
  await started;
  evictBotInferenceTokens({ subject: binding.subject });
  releaseExchange();
  await expect(pending).resolves.not.toBeNull();
  await botInferenceAuthorization(binding);
  expect(exchanges).toBe(2);
});

it('re-exchanges a token rejected with 401 once and reuses the replacement', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  let exchanges = 0;
  let rejected = false;
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url === `${issuer}/token`) {
      exchanges += 1;
      const token = await signInferenceToken(privateKey);
      return Response.json({
        access_token: token,
        issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
        token_type: 'Bearer',
        expires_in: 300,
        scope: 'kilo-gateway:slack.inference',
      });
    }
    expect(req.url).toBe(completions);
    if (!rejected) {
      rejected = true;
      return Response.json({ error: 'invalid_token' }, { status: 401 });
    }
    return Response.json({ ok: true });
  });
  const first = await botInferenceAuthorization(binding);
  if (!first) throw new Error('Expected the inference switch to be armed');
  const response = await first.fetch(`${first.baseURL}/chat/completions`, {
    method: 'POST',
    body: '{}',
  });
  expect(response.status).toBe(200);
  expect(exchanges).toBe(2);
  const second = await botInferenceAuthorization(binding);
  if (!second) throw new Error('Expected the inference switch to be armed');
  expect(exchanges).toBe(2);
  const reused = await second.fetch(`${second.baseURL}/chat/completions`, {
    method: 'POST',
    body: '{}',
  });
  expect(reused.status).toBe(200);
});

it('re-exchanges once after a relink so a warm instance picks up the active grant', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  const relinkedGrant = '00000000-0000-4000-8000-000000000007';
  let activeGrant = grant;
  let exchanges = 0;
  const gatewayGrants: string[] = [];
  jest.mocked(lookupBotGrant).mockImplementation(async () => activeGrant);
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url === `${issuer}/token`) {
      exchanges += 1;
      expect(new URLSearchParams(await req.text()).get('subject_token')).toBe(activeGrant);
      const token = await signInferenceToken(privateKey, { ...binding, grantId: activeGrant });
      return Response.json({
        access_token: token,
        issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
        token_type: 'Bearer',
        expires_in: 300,
        scope: 'kilo-gateway:slack.inference',
      });
    }
    expect(req.url).toBe(completions);
    const claims = decodeJwt(req.headers.get('authorization')?.slice(7) ?? '');
    gatewayGrants.push(String(claims.sid));
    if (claims.sid !== activeGrant) {
      return Response.json({ success: false, error: 'access_denied' }, { status: 403 });
    }
    return Response.json({ ok: true });
  });
  const sender = await botInferenceAuthorization(binding);
  if (!sender) throw new Error('Expected the inference switch to be armed');
  // Another instance relinked the installation after this process cached the old grant's token.
  activeGrant = relinkedGrant;
  const response = await sender.fetch(new Request(completions, { method: 'POST', body: '{}' }));
  expect(response.status).toBe(200);
  expect(gatewayGrants).toEqual([grant, relinkedGrant]);
  expect(exchanges).toBe(2);
  expect(jest.mocked(lookupBotGrant)).toHaveBeenCalledTimes(2);
});

it('preserves init method, headers, and body when retrying a Request input', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  const received: { method: string; trace: string | null; body: string }[] = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url === `${issuer}/token`) {
      const token = await signInferenceToken(privateKey);
      return Response.json({
        access_token: token,
        issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
        token_type: 'Bearer',
        expires_in: 300,
        scope: 'kilo-gateway:slack.inference',
      });
    }
    expect(req.url).toBe(completions);
    received.push({
      method: req.method,
      trace: req.headers.get('x-trace'),
      body: await req.text(),
    });
    return received.length === 1
      ? Response.json({ error: 'invalid_token' }, { status: 401 })
      : Response.json({ ok: true });
  });
  const sender = await botInferenceAuthorization(binding);
  if (!sender) throw new Error('Expected the inference switch to be armed');
  const response = await sender.fetch(
    new Request(completions, { method: 'PUT', body: '{"a":1}' }),
    {
      method: 'POST',
      headers: { 'x-trace': 'retry-me' },
    }
  );
  expect(response.status).toBe(200);
  expect(received).toEqual([
    { method: 'POST', trace: 'retry-me', body: '{"a":1}' },
    { method: 'POST', trace: 'retry-me', body: '{"a":1}' },
  ]);
});

it('propagates an init abort signal to the retry', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  const controller = new AbortController();
  let gatewayCalls = 0;
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url === `${issuer}/token`) {
      const token = await signInferenceToken(privateKey);
      return Response.json({
        access_token: token,
        issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
        token_type: 'Bearer',
        expires_in: 300,
        scope: 'kilo-gateway:slack.inference',
      });
    }
    expect(req.url).toBe(completions);
    gatewayCalls += 1;
    controller.abort();
    return Response.json({ error: 'invalid_token' }, { status: 401 });
  });
  const sender = await botInferenceAuthorization(binding);
  if (!sender) throw new Error('Expected the inference switch to be armed');
  await expect(
    sender.fetch(new Request(completions, { method: 'POST', body: '{}' }), {
      signal: controller.signal,
    })
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(gatewayCalls).toBe(1);
});

it('reports reconnect when the fresh grant lookup no longer resolves after a refusal', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  const sent: string[] = [];
  let lookups = 0;
  jest.mocked(lookupBotGrant).mockImplementation(async () => {
    lookups += 1;
    return lookups === 1 ? grant : null;
  });
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    sent.push(req.url);
    if (req.url === `${issuer}/token`) {
      const token = await signInferenceToken(privateKey);
      return Response.json({
        access_token: token,
        issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
        token_type: 'Bearer',
        expires_in: 300,
        scope: 'kilo-gateway:slack.inference',
      });
    }
    expect(req.url).toBe(completions);
    return Response.json({ error: 'invalid_token' }, { status: 401 });
  });
  const sender = await botInferenceAuthorization(binding);
  if (!sender) throw new Error('Expected the inference switch to be armed');
  await expect(sender.fetch(completions, { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(
    BotInferenceReconnectRequired
  );
  expect(lookups).toBe(2);
  expect(sent).toEqual([`${issuer}/token`, `${gateway}/api/v1/chat/completions`]);
});

it('retries a delayed refusal with a newer token already in flight', async () => {
  const { privateKey } = await generateKeyPair('EdDSA');
  let exchanges = 0;
  let completionCalls = 0;
  let releaseRefusal = () => {};
  const refusalGate = new Promise<void>(resolve => {
    releaseRefusal = resolve;
  });
  let refusalStarted = () => {};
  const refusalStartedGate = new Promise<void>(resolve => {
    refusalStarted = resolve;
  });
  let releaseSecondExchange = () => {};
  const secondExchangeGate = new Promise<void>(resolve => {
    releaseSecondExchange = resolve;
  });
  let secondExchangeStarted = () => {};
  const secondExchangeStartedGate = new Promise<void>(resolve => {
    secondExchangeStarted = resolve;
  });
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url === `${issuer}/token`) {
      exchanges += 1;
      if (exchanges === 2) {
        secondExchangeStarted();
        await secondExchangeGate;
      }
      const token = await signInferenceToken(privateKey);
      return Response.json({
        access_token: token,
        issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
        token_type: 'Bearer',
        expires_in: 300,
        scope: 'kilo-gateway:slack.inference',
      });
    }
    expect(req.url).toBe(completions);
    completionCalls += 1;
    if (completionCalls === 1) {
      refusalStarted();
      await refusalGate;
      return Response.json({ success: false, error: 'access_denied' }, { status: 403 });
    }
    return Response.json({ ok: true });
  });
  const first = await botInferenceAuthorization(binding);
  if (!first) throw new Error('Expected the inference switch to be armed');
  const pendingRefusal = first.fetch(`${first.baseURL}/chat/completions`, {
    method: 'POST',
    body: '{}',
  });
  await refusalStartedGate;
  evictBotInferenceTokens({ subject: binding.subject });
  const pendingSecond = botInferenceAuthorization(binding);
  await secondExchangeStartedGate;
  releaseRefusal();
  releaseSecondExchange();
  const response = await pendingRefusal;
  expect(response.status).toBe(200);
  await expect(pendingSecond).resolves.not.toBeNull();
  await botInferenceAuthorization(binding);
  expect(exchanges).toBe(2);
  expect(completionCalls).toBe(2);
});
