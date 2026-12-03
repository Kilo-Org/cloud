import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  STS_WEB_BENCHMARK_BOT_TOKEN_MINT,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { describe, expect, it, vi } from 'vitest';
import { fetchBenchmarkUserToken } from './benchmark-token';

const USER = 'bot-internal-fixture';
const ORG = '00000000-0000-4000-8000-000000000001';

function fixture() {
  const mintTokens = vi.fn(async (_request: MintRequest): Promise<MintResult> => ({
    status: 'ok',
    tokens: [
      {
        ...STS_WEB_BENCHMARK_BOT_TOKEN_MINT,
        status: 'issued',
        token: 'fixture.service.proof',
        jti: 'fixture',
        expiresAt: Math.floor(Date.now() / 1000) + 60,
      },
    ],
  }));
  const get = vi.fn(async () => 'fixture-legacy-key');
  const env = {
    BENCHMARK_BOT_MINT_SENDER_AUTH: 'sts',
    KILO_CLI_API_URL: 'http://127.0.0.1:9',
    KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
    BOT_TOKEN_MINT_SECRET: { get },
    STS: {
      mintTokens,
      getBundle: async () => {
        throw new Error('unexpected bundle read');
      },
    },
  };
  return { env, get, mintTokens };
}

describe('Benchmark Web mint authentication', () => {
  it.each([
    'https://app.kilo.ai.example.test',
    'https://app.kilo.ai:8443',
    'https://user@app.kilo.ai',
    'http://app.kilo.ai',
    'https://staging.kilo.ai',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://[::1]:3000',
  ])('does not mint or send to %s', async KILO_WEB_API_BASE_URL => {
    const { env, get, mintTokens } = fixture();
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(
      fetchBenchmarkUserToken(
        { ...env, KILO_WEB_API_BASE_URL },
        USER,
        ORG,
        KILO_API_AUDIENCE,
        fetch
      )
    ).rejects.toThrow('Benchmark bot mint destination is not configured');
    expect(mintTokens).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never falls back when STS or the Web receiver refuses', async () => {
    const { env, get, mintTokens } = fixture();
    const fetch = vi.fn<typeof globalThis.fetch>();
    mintTokens.mockResolvedValueOnce({
      status: 'ok',
      tokens: [
        { ...STS_WEB_BENCHMARK_BOT_TOKEN_MINT, status: 'denied', reason: 'scope_not_allowed' },
      ],
    });
    await expect(fetchBenchmarkUserToken(env, USER, ORG, KILO_API_AUDIENCE, fetch)).rejects.toThrow(
      'token_denied'
    );
    expect(fetch).not.toHaveBeenCalled();
    const active = fixture();
    fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(
      fetchBenchmarkUserToken(active.env, USER, ORG, KILO_API_AUDIENCE, fetch)
    ).rejects.toThrow('token mint failed: HTTP 403');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(active.get).not.toHaveBeenCalled();
  });

  it('fails closed on a missing binding or invalid sender mode', async () => {
    const { env, get, mintTokens } = fixture();
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(
      fetchBenchmarkUserToken({ ...env, STS: undefined }, USER, ORG, KILO_API_AUDIENCE, fetch)
    ).rejects.toThrow('sts_binding_missing');
    await expect(
      fetchBenchmarkUserToken(
        { ...env, BENCHMARK_BOT_MINT_SENDER_AUTH: 'STS' },
        USER,
        ORG,
        KILO_API_AUDIENCE,
        fetch
      )
    ).rejects.toThrow('Benchmark bot mint authentication is not configured');
    expect(mintTokens).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not forward a service credential through a real same-origin redirect', async () => {
    const paths: (string | undefined)[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url);
      if (request.url === '/api/internal/bot-token') {
        response.writeHead(307, { location: '/should-not-receive-proof' }).end();
      } else {
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(
            JSON.stringify({ token: 'fixture-returned-token', expiresAt: '2026-01-01T00:00:00Z' })
          );
      }
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('fixture did not bind TCP');
      const { env, get, mintTokens } = fixture();
      await expect(
        fetchBenchmarkUserToken(env, USER, ORG, KILO_API_AUDIENCE, (input, init) => {
          expect(input).toMatchObject({ href: 'https://app.kilo.ai/api/internal/bot-token' });
          return fetch(`http://127.0.0.1:${address.port}/api/internal/bot-token`, init);
        })
      ).rejects.toThrow('token mint failed: HTTP 307');
      expect(paths).toEqual(['/api/internal/bot-token']);
      expect(mintTokens).toHaveBeenCalledWith({ tokens: [STS_WEB_BENCHMARK_BOT_TOKEN_MINT] });
      expect(get).not.toHaveBeenCalled();
    } finally {
      if (server.listening) {
        const closed = once(server, 'close');
        server.close();
        await closed;
      }
    }
  });
});
