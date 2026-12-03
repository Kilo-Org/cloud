import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { exportPKCS8, generateKeyPair, jwtVerify } from 'jose';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { KILO_BENCH_APP_SECRET, MINTING_FOLDER } from '../../src/constants';
import { KILO_BENCH_TOKEN_PATH } from '../../src/deploy-tokens/kilo-bench';
import { handleRequest } from '../../src/http';
import { installManager, secret } from './manager';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';
import { config, env } from './test-env';

const production = { ...env, STS_ENVIRONMENT: 'production' };
const issuer = 'https://token.actions.githubusercontent.com';
const workflow = 'Kilo-Org/kilocode/.github/workflows/';
const installationToken = 'fixture.installation.token';
const RELEASE_CLAIMS = {
  sub: 'repo:Kilo-Org/kilocode:environment:release',
  repository: 'Kilo-Org/kilocode',
  repository_id: '946087422',
  repository_owner_id: '201822503',
  environment: 'release',
  ref: 'refs/heads/main',
  event_name: 'workflow_dispatch',
  job_workflow_ref: `${workflow}smoke-test.yml@refs/heads/main`,
  workflow_ref: `${workflow}publish.yml@refs/heads/main`,
};
let github: TestProvider;
let app: CryptoKeyPair;
let credential: string;

beforeAll(async () => {
  github = await createProvider(issuer, config.issuer);
  app = await generateKeyPair('RS256', { extractable: true });
  credential = JSON.stringify({
    appId: '23',
    installationId: '123',
    privateKey: await exportPKCS8(app.privateKey),
  });
});

afterEach(() => vi.unstubAllGlobals());

async function post(body = '{}', claims = RELEASE_CLAIMS) {
  const ctx = createExecutionContext();
  const oidc = await signToken(github, claims);
  const response = await handleRequest(
    new Request(`${config.issuer}${KILO_BENCH_TOKEN_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${oidc}` },
      body,
    }),
    production,
    ctx
  );
  await waitOnExecutionContext(ctx);
  return response;
}

function standIn(permissions: object = { contents: 'read', metadata: 'read' }) {
  const manager = installManager({
    secrets: [secret(MINTING_FOLDER, KILO_BENCH_APP_SECRET, credential)],
  });
  const managerFetch = globalThis.fetch;
  const oidcFetch = providerFetch([github]).fetch;
  const requests: { body: unknown; appId?: string }[] = [];
  const expires_at = new Date(Date.now() + 55 * 60 * 1000).toISOString();
  const upstream = new URL('https://api.github.com/app/installations/123/access_tokens');
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === issuer) return oidcFetch(request);
    if (url.origin === config.manager.baseUrl) return managerFetch(input, init);
    if (url.href !== upstream.href || request.method !== 'POST') {
      return new Response(null, { status: 404 });
    }
    const assertion = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
    const { payload } = await jwtVerify(assertion, app.publicKey, { algorithms: ['RS256'] });
    requests.push({ body: await request.json(), appId: payload.iss });
    return Response.json(
      {
        token: installationToken,
        expires_at,
        repository_selection: 'selected',
        repositories: [{ id: 1160413907, full_name: 'Kilo-Org/kilo-bench' }],
        permissions,
      },
      { status: 201 }
    );
  });
  return { manager, requests, expires_at };
}

it('signs the App assertion at STS and returns only a one-repository read token', async () => {
  const { manager, requests, expires_at } = standIn();
  const reply = await post();
  expect(reply.status).toBe(201);
  expect(reply.headers.get('cache-control')).toBe('no-store');
  expect(await reply.json()).toEqual({
    status: 'issued',
    token: installationToken,
    expires_at,
  });
  expect(requests).toEqual([
    { body: { repository_ids: [1160413907], permissions: { contents: 'read' } }, appId: '23' },
  ]);
  expect(manager.reads.map(read => read.folder)).toEqual([MINTING_FOLDER]);
});

it('gives neither a different authorized workload nor caller-controlled parameters access to the App', async () => {
  const { manager, requests } = standIn();
  const other = await post('{}', {
    ...RELEASE_CLAIMS,
    sub: 'repo:Kilo-Org/kilocode:environment:release-keys',
    environment: 'release-keys',
    job_workflow_ref: `${workflow}publish.yml@refs/heads/main`,
  });
  expect(other.status).toBe(403);
  expect((await post('{"repository_ids":[1]}')).status).toBe(400);
  expect([manager.reads, requests]).toEqual([[], []]);
});

it('never returns a GitHub token whose permissions are wider than requested', async () => {
  const { requests } = standIn({ contents: 'write' });
  const reply = await post();
  expect(requests).toHaveLength(1);
  expect(reply.status).toBe(503);
  expect(await reply.json()).toMatchObject({ status: 'unavailable' });
});
