import { pg } from '@kilocode/db/client';
import { ORGANIZATION_SESSION_ACCESS_ROLES } from '@kilocode/worker-utils/organization-membership';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from './index.js';

vi.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {} }));

const origin = 'http://localhost:8802';
const path = `${origin}/factory/repositories`;
const secret = 'A'.repeat(43);
const authorization = `Bearer ${secret}`;
const loginId = 'b'.repeat(43);
const env = {
  WORKER_ENV: 'development',
  STS_ENVIRONMENT: 'development',
  STS_RESOURCE_ORIGIN: origin,
  FACTORY_IDENTITY_DEV_SECRET: secret,
  KILO_DEV_ORIGIN: 'http://localhost:3000',
  FACTORY_GITHUB_DEV_ORIGIN: 'http://127.0.0.1:4790',
  HYPERDRIVE: { connectionString: `postgres://unused@${'a'.repeat(32)}.hyperdrive.local/unused` },
};
const alpha = {
  kiloUserId: 'oauth/member',
  organizationId: '11111111-1111-4111-8111-111111111111',
  integrationId: '11111111-1111-4111-8111-111111111112',
};
const beta = {
  ...alpha,
  organizationId: '22222222-2222-4222-8222-222222222222',
  integrationId: '22222222-2222-4222-8222-222222222223',
};
const org = {
  id: alpha.organizationId,
  integrationId: alpha.integrationId,
  name: 'Alpha',
  eligible: true,
  ssoMet: true,
};
const access = {
  status: 'active',
  kiloUserId: alpha.kiloUserId,
  organizations: [
    org,
    { ...org, name: 'Beta', id: beta.organizationId, integrationId: beta.integrationId },
  ],
};
const first = { id: 101, full_name: 'example-alpha/first', archived: false, disabled: false };
const second = { ...first, id: 202, full_name: 'example-beta/second' };
const live = {
  installation_id: 1001,
  account: { login: 'example-alpha' },
  suspended_at: null,
  repositories: [first],
};
const upstream = vi.fn<typeof fetch>();
const query = vi.spyOn(pg.Pool.prototype, 'query');

function send(request: Request, overrides: Record<string, unknown> = {}) {
  const bindings = Object.assign({} as Parameters<typeof worker.fetch>[1], env, overrides);
  return worker.fetch(request, bindings);
}

function ready(headers: Record<string, string> = {}) {
  return new Request(`${path}/ready`, { headers: { authorization, ...headers } });
}

function post(body: unknown = alpha, headers: Record<string, string> = {}) {
  return new Request(path, {
    method: 'POST',
    headers: {
      authorization,
      'content-type': 'application/json',
      'x-factory-login-id': loginId,
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  upstream.mockReset();
  vi.stubGlobal('fetch', upstream);
  query
    .mockReset()
    .mockImplementation(async () => ({ rows: [['1001', 'Example-Alpha', 'selected', [first]]] }));
});

afterEach(() => vi.unstubAllGlobals());
afterAll(() => query.mockRestore());

describe('development Factory repository adapter', () => {
  it('advertises only the authenticated contract after local database and mock health checks', async () => {
    upstream.mockResolvedValueOnce(Response.json({ contract: 'factory-mock-github-v1' }));
    const request = new Request(
      'http://127.0.0.1:8802/factory/repositories/ready',
      ready({ host: 'localhost:8802', 'cf-connecting-ip': '127.0.0.1' })
    );
    const response = await send(request);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      contract: 'factory-repositories-v1',
      environment: 'development',
    });
    expect(upstream).toHaveBeenCalledWith(
      `${env.FACTORY_GITHUB_DEV_ORIGIN}/app/installations/ready`,
      expect.objectContaining({ redirect: 'manual' })
    );
    expect(query).toHaveBeenCalledTimes(1);
    upstream.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect((await send(ready())).status).toBe(503);
  });

  it('cancels the unread body of a failed readiness probe', async () => {
    const cancel = vi.fn();
    upstream.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 500 }));
    expect((await send(ready())).status).toBe(503);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('aborts the readiness probe on a database failure and cancels any late response body', async () => {
    const probe = Promise.withResolvers<Response>();
    const cancel = vi.fn();
    upstream.mockReturnValueOnce(probe.promise);
    query.mockImplementationOnce(async () => {
      throw new Error('database unavailable');
    });

    expect((await send(ready())).status).toBe(503);
    expect(upstream.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    probe.resolve(new Response(new ReadableStream({ cancel })));
    await probe.promise;
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    { WORKER_ENV: 'production' },
    { STS_ENVIRONMENT: 'production' },
    { STS_RESOURCE_ORIGIN: 'https://git-token-service.kilosessions.ai' },
    { FACTORY_IDENTITY_DEV_SECRET: undefined },
    { FACTORY_IDENTITY_DEV_SECRET: '!'.repeat(43) },
    { FACTORY_IDENTITY_DEV_SECRET: 'a'.repeat(43) },
    { HYPERDRIVE: { connectionString: 'postgres://example.invalid/db' } },
    { FACTORY_CLOUD_PORT: '8787' },
    { FACTORY_CLOUD_PORT: '0' },
    { FACTORY_CLOUD_PORT: '65536' },
    { FACTORY_CLOUD_PORT: '8788/other' },
    { KILO_DEV_ORIGIN: undefined },
    { KILO_DEV_ORIGIN: 'https://localhost:3000' },
    { KILO_DEV_ORIGIN: 'http://localhost' },
    { KILO_DEV_ORIGIN: 'http://localhost:3000/path' },
    { KILO_DEV_ORIGIN: 'http://localhost.example.invalid:3000' },
    { FACTORY_GITHUB_DEV_ORIGIN: undefined },
    { FACTORY_GITHUB_DEV_ORIGIN: 'https://api.github.com' },
    { FACTORY_GITHUB_DEV_ORIGIN: 'http://127.0.0.1:4790?next=elsewhere' },
    { HYPERDRIVE: undefined },
  ])('hides both routes on invalid or hosted configuration %#', async overrides => {
    for (const request of [ready(), post()]) {
      expect((await send(request, overrides)).status).toBe(404);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('rejects remote hosts, other ports, query parameters, and unsupported methods', async () => {
    for (const url of [
      'http://outside.invalid:8802',
      'https://localhost:8802',
      'http://localhost:8888',
    ]) {
      const request = new Request(`${url}/factory/repositories/ready`, ready());
      expect((await send(request)).status).toBe(404);
    }
    expect((await send(ready({ host: 'outside.invalid:8802' }))).status).toBe(404);
    expect((await send(ready({ 'cf-connecting-ip': '192.0.2.1' }))).status).toBe(404);
    expect((await send(new Request(`${path}/ready?a=b`, ready()))).status).toBe(404);
    expect((await send(new Request(path, ready()))).status).toBe(405);
    expect((await send(new Request(`${path}/ready`, post()))).status).toBe(405);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    ['origin', 'http://localhost:8788'],
    ['cookie', 'session=browser'],
    ['sec-fetch-site', 'same-origin'],
    ['sec-fetch-mode', 'cors'],
    ['sec-fetch-dest', 'empty'],
    ['sec-fetch-user', '?1'],
  ])('rejects browser requests with %s even with valid credentials', async (name, value) => {
    const headers = { [name]: value };
    for (const request of [ready(headers), post(alpha, headers)]) {
      expect((await send(request)).status).toBe(403);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('requires the separate service secret for both paths and login proof for inventory', async () => {
    for (const request of [ready(), post()]) {
      request.headers.delete('authorization');
      expect((await send(request)).status).toBe(401);
      request.headers.set('authorization', `Bearer ${loginId}`);
      expect((await send(request)).status).toBe(401);
    }
    const request = post();
    request.headers.delete('x-factory-login-id');
    expect((await send(request)).status).toBe(401);
    request.headers.set('x-factory-login-id', 'x'.repeat(42));
    expect((await send(request)).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('accepts only the bounded identity and UUID pair in JSON', async () => {
    for (const body of [
      '{',
      ' '.repeat(4096) + JSON.stringify(alpha),
      { ...alpha, loginId },
      { ...alpha, kiloUserId: '' },
      { ...alpha, organizationId: null },
      { ...alpha, integrationId: '1001' },
    ]) {
      expect((await send(post(body))).status).toBe(400);
    }
    expect((await send(post(alpha, { 'content-type': 'text/plain' }))).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('revalidates the login, queries the exact current association and returns only matching live names', async () => {
    const archived = { ...first, id: 102, full_name: 'example-alpha/archived', archived: true };
    const disabled = { ...first, id: 103, full_name: 'example-alpha/disabled', disabled: true };
    query.mockImplementationOnce(async () => ({
      rows: [['1001', 'Example-Alpha', 'selected', [first, archived, disabled, second]]],
    }));
    upstream.mockResolvedValueOnce(Response.json(access)).mockResolvedValueOnce(
      Response.json({
        ...live,
        token: 'provider-secret',
        repositories: [
          { ...first, full_name: 'Example-Alpha/First', token: 'private' },
          { ...first, id: 900, full_name: 'example-alpha/unrelated' },
          { ...first, full_name: 'example-alpha/renamed' },
          { ...first, id: 901 },
          archived,
          disabled,
          second,
        ],
      })
    );
    const response = await send(post(), { FACTORY_CLOUD_PORT: '9799' });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ ...alpha, repositories: ['Example-Alpha/First'] });
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(upstream).toHaveBeenNthCalledWith(1, `${env.KILO_DEV_ORIGIN}/api/kfactory-auth/access`, {
      method: 'POST',
      redirect: 'manual',
      signal: expect.any(AbortSignal),
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        kiloUserId: alpha.kiloUserId,
        loginId,
        redirectUri: 'http://localhost:9799/auth/callback',
        environment: 'development',
      }),
    });
    expect(upstream).toHaveBeenNthCalledWith(
      2,
      `${env.FACTORY_GITHUB_DEV_ORIGIN}/app/installations/1001/repositories`,
      {
        redirect: 'manual',
        signal: expect.any(AbortSignal),
      }
    );
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('"platform_integrations"."owned_by_user_id" is null'),
      }),
      expect.arrayContaining([
        alpha.kiloUserId,
        alpha.organizationId,
        alpha.integrationId,
        'active',
        'app',
        'Organization',
      ])
    );
    const roleParameters = (query.mock.calls[0]?.[1] as unknown[] | undefined)?.filter(
      value =>
        value === 'owner' || value === 'admin' || value === 'member' || value === 'billing_manager'
    );
    expect(roleParameters).toEqual([...ORGANIZATION_SESSION_ACCESS_ROLES]);
  });

  it('isolates the second installation, including all-repositories access, and rechecks revocation', async () => {
    query.mockImplementationOnce(async () => ({ rows: [['2002', 'example-beta', 'all', null]] }));
    upstream
      .mockResolvedValueOnce(Response.json(access))
      .mockResolvedValueOnce(
        Response.json({
          ...live,
          installation_id: 2002,
          account: { login: 'example-beta' },
          repositories: [first, second],
        })
      )
      .mockResolvedValueOnce(Response.json({ status: 'revoked' }));
    expect(await (await send(post(beta))).json()).toEqual({
      ...beta,
      repositories: [second.full_name],
    });
    expect(upstream.mock.calls[0]?.[1]?.body).toContain('http://localhost:8788/auth/callback');
    expect(upstream.mock.calls[1]?.[0]).toBe(
      `${env.FACTORY_GITHUB_DEV_ORIGIN}/app/installations/2002/repositories`
    );
    expect((await send(post(beta))).status).toBe(403);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('gives live inventory its own timeout when the access deadline expires during the database check', async () => {
    const accessDeadline = new AbortController();
    using timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(accessDeadline.signal);
    let inventorySignal: AbortSignal | undefined;
    upstream
      .mockResolvedValueOnce(Response.json(access))
      .mockImplementationOnce(async (_, init) => {
        inventorySignal = init?.signal ?? undefined;
        init?.signal?.throwIfAborted();
        return Response.json(live);
      });
    query.mockImplementationOnce(async () => {
      accessDeadline.abort();
      return { rows: [['1001', 'Example-Alpha', 'selected', [first]]] };
    });

    const response = await send(post());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ...alpha, repositories: [first.full_name] });
    expect(timeout.mock.calls).toEqual([[3500]]);
    expect(inventorySignal).toBeInstanceOf(AbortSignal);
    expect(inventorySignal).not.toBe(accessDeadline.signal);
    expect(inventorySignal?.aborted).toBe(false);
  });

  it.each([
    { status: 'revoked' },
    { ...access, kiloUserId: 'oauth/another' },
    { ...access, organizations: [] },
    { ...access, organizations: [org, org] },
    { ...access, organizations: [{ ...org, eligible: false }] },
    { ...access, organizations: [{ ...org, ssoMet: false }] },
    { ...access, organizations: [{ ...org, id: beta.organizationId }] },
    { ...access, organizations: [{ ...org, integrationId: null }] },
    { ...access, organizations: [{ ...org, integrationId: beta.integrationId }] },
  ])(
    'denies revoked, forged, ineligible or mismatched access %# before querying storage',
    async result => {
      upstream.mockResolvedValueOnce(Response.json(result));
      expect((await send(post())).status).toBe(403);
      expect(query).not.toHaveBeenCalled();
      expect(upstream).toHaveBeenCalledTimes(1);
    }
  );

  it('does not fall back when the current installation is missing or disabled', async () => {
    upstream.mockResolvedValueOnce(Response.json(access));
    query.mockImplementationOnce(async () => ({ rows: [] }));
    expect((await send(post())).status).toBe(403);
    expect(upstream).toHaveBeenCalledTimes(1);
    for (const predicate of [
      '"platform_integrations"."github_installation_id" = "github_app_installations"."id"',
      '"platform_integrations"."integration_status" =',
      '"platform_integrations"."github_disconnected_at" is null',
      '"platform_integrations"."auth_invalid_at" is null',
      '"platform_integrations"."suspended_at" is null',
      '"github_app_installations"."lifecycle_state" =',
      '"github_app_installations"."deleted_at" is null',
      '"github_app_installations"."auth_invalid_at" is null',
      '"github_app_installations"."suspended_at" is null',
    ]) {
      expect(query.mock.calls[0][0]).toEqual(
        expect.objectContaining({ text: expect.stringContaining(predicate) })
      );
    }
  });

  it.each([
    { installation_id: 2002 },
    { account: { login: 'example-beta' } },
    { suspended_at: '2026-12-18' },
  ])('denies a different or suspended live installation %#', async change => {
    upstream
      .mockResolvedValueOnce(Response.json(access))
      .mockResolvedValueOnce(Response.json({ ...live, ...change }));
    expect((await send(post())).status).toBe(403);
  });

  it.each(['access', 'github'])(
    'treats %s failures, redirects and oversized data as temporary, without leaking upstream details',
    async target => {
      const cancel = vi.fn(() => Promise.reject(new Error('unable to cancel')));
      for (const failure of [
        Response.redirect('https://other.invalid'),
        new Response(new ReadableStream({ cancel }), { status: 500 }),
        new Response(null, { status: 403 }),
        new Response(null, { status: 404 }),
        new Response('invalid'),
        Response.json({
          ...(target === 'github' ? live : access),
          padding: 'x'.repeat(1024 * 1024),
        }),
        new Error('provider-secret'),
      ]) {
        upstream.mockClear();
        if (target === 'github') upstream.mockResolvedValueOnce(Response.json(access));
        if (failure instanceof Error) upstream.mockRejectedValueOnce(failure);
        else upstream.mockResolvedValueOnce(failure);
        const response = await send(post());
        expect(response.status).toBe(503);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.text()).toBe('');
        expect(upstream).toHaveBeenCalledTimes(target === 'github' ? 2 : 1);
      }
      expect(cancel).toHaveBeenCalledOnce();
    }
  );

  it('does not disclose database errors or contact GitHub on a failed installation check', async () => {
    upstream.mockResolvedValueOnce(Response.json(access));
    query.mockImplementationOnce(async () => {
      throw new Error('private sql');
    });
    const response = await send(post());
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('');
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});
