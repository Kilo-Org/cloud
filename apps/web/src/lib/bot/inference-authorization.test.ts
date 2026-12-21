import { SignJWT, decodeJwt, generateKeyPair } from 'jose';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import {
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_GRANT_TYPES,
  UTS_WORK_GRANT_TOKEN_TYPE,
} from '@kilocode/uts-contracts';
import { stsCallerToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { lookupBotGrant } from '@/lib/bot-grants';
import {
  botInferenceAuthorization,
  BotInferenceReconnectRequired,
} from './inference-authorization';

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

it('treats an issuer-confirmed revoked grant as reconnect, not as permission to sign a legacy token', async () => {
  const net = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }));
  await expect(botInferenceAuthorization(binding)).rejects.toBeInstanceOf(
    BotInferenceReconnectRequired
  );
  expect(net).toHaveBeenCalledTimes(1);
});

it('turns a Gateway bot-link refusal into reconnect and never signs a legacy token', async () => {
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
  expect(sent).toEqual([`${issuer}/token`, `${gateway}/api/v1/chat/completions`]);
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
