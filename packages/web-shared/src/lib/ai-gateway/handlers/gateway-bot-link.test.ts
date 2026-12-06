import { afterEach, beforeEach, expect, it } from '@jest/globals';
import { LOCAL_STS_ISSUER, STS_ISSUERS } from '@kilocode/sts-contracts';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { stsServiceTokenWithin } from '@kilocode/web-shared/lib/sts-service-tokens';
import { validateGatewayBotLink, type GatewayBotLink } from './gateway-bot-link';

let mockAppUrl = '';
// Read at each call, so a production test presents the production issuer.
let mockStsUrl: string = LOCAL_STS_ISSUER;
jest.mock('@kilocode/web-shared/lib/constants', () => ({
  get APP_URL() {
    return mockAppUrl;
  },
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get STS_URL() {
    return mockStsUrl;
  },
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceTokenWithin: jest.fn(),
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockStsUrl = LOCAL_STS_ISSUER;
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('uses a fresh Web validation decision and refuses an unavailable or ambiguous response', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: undefined,
    VERCEL_TARGET_ENV: undefined,
  });
  const fixtureToken = 'validator-test-token';
  jest.mocked(stsServiceTokenWithin).mockResolvedValue(fixtureToken);
  const link: GatewayBotLink = {
    subject: 'linked-account',
    purpose: 'github-bot',
    target: `installation:${crypto.randomUUID()}`,
    organizationId: crypto.randomUUID(),
    grantId: crypto.randomUUID(),
  };
  const requests: unknown[] = [];
  let outcome: { status: number; body: unknown } = { status: 200, body: { valid: true } };
  const server = createServer((request, response) => {
    if (
      request.url !== '/api/internal/work-grants/validate-bot-link' ||
      request.method !== 'POST' ||
      request.headers.authorization !== `Bearer ${fixtureToken}`
    ) {
      response.writeHead(401).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.writeHead(outcome.status).end(JSON.stringify(outcome.body));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP fixture');
    mockAppUrl = `http://127.0.0.1:${address.port}`;
    expect(await validateGatewayBotLink(link)).toBe(true);
    outcome = { status: 200, body: { valid: false } };
    expect(await validateGatewayBotLink(link)).toBe(false);
    outcome = { status: 200, body: { valid: 'true' } };
    expect(await validateGatewayBotLink(link)).toBeNull();
    outcome = { status: 503, body: { valid: true } };
    expect(await validateGatewayBotLink(link)).toBeNull();
    expect(requests).toEqual([link, link, link, link]);
    expect(jest.mocked(stsServiceTokenWithin)).toHaveBeenCalledWith(
      'http://localhost:8825',
      { audience: 'web', scope: 'web:bot-link.validate' },
      { timeoutMs: 2_000 }
    );
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
});

it('never consults an override origin in production mode', async () => {
  mockStsUrl = STS_ISSUERS.production;
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    NODE_ENV: 'production',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  jest.mocked(stsServiceTokenWithin).mockResolvedValue('validator-test-token');
  const fetched: string[] = [];
  const fetchMock = jest.fn(async (url: string | URL) => {
    fetched.push(String(url));
    return new Response(JSON.stringify({ valid: true }), { status: 200 });
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchMock as typeof fetch;
  mockAppUrl = 'https://override.example.test';
  try {
    const link: GatewayBotLink = {
      subject: 'linked-account',
      purpose: 'slack-bot',
      target: `installation:${crypto.randomUUID()}`,
      organizationId: null,
      grantId: crypto.randomUUID(),
    };
    expect(await validateGatewayBotLink(link)).toBe(true);
    expect(fetched).toEqual(['https://app.kilo.ai/api/internal/work-grants/validate-bot-link']);
  } finally {
    globalThis.fetch = originalFetch;
    env.restore();
  }
});

it('sends a Vercel preview nothing: a staging token never reaches the production origin', async () => {
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    NODE_ENV: 'production',
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'preview',
  });
  jest.mocked(stsServiceTokenWithin).mockResolvedValue('validator-test-token');
  const fetched: string[] = [];
  const fetchMock = jest.fn(async (url: string | URL) => {
    fetched.push(String(url));
    return new Response(JSON.stringify({ valid: true }), { status: 200 });
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchMock as typeof fetch;
  mockAppUrl = 'https://override.example.test';
  try {
    const link: GatewayBotLink = {
      subject: 'linked-account',
      purpose: 'slack-bot',
      target: `installation:${crypto.randomUUID()}`,
      organizationId: null,
      grantId: crypto.randomUUID(),
    };
    expect(await validateGatewayBotLink(link)).toBeNull();
    expect(fetched).toEqual([]);
    expect(jest.mocked(stsServiceTokenWithin)).not.toHaveBeenCalled();
  } finally {
    globalThis.fetch = originalFetch;
    env.restore();
  }
});
