import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { glanceableDeliveryDeps } from './glanceable-delivery-deps';

const SECRET = 'internal-fixture-0123456789abcdef';
const TOKEN = 'minted.web.token';
const USER_ID = 'user-snapshot-fixture';
const ORIGIN = 'https://app.kilo.ai';
const SNAPSHOT_URL = `${ORIGIN}/api/internal/glanceable-agents-snapshot`;
const GLANCEABLE_SNAPSHOT_READ = {
  audience: 'web',
  scope: 'web:glanceable-snapshot.read',
};

function issue(request: MintRequest): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued' as const,
      audience,
      scope,
      token: TOKEN,
      jti: 'jti-snapshot',
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  };
}

function deny(request: MintRequest): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'denied' as const,
      audience,
      scope,
      reason: 'unknown_scope' as const,
    })),
  };
}

/** A fresh `SecretsBroker` binding per case, so no case reads another's held token. */
function mintBinding(answer: (request: MintRequest) => MintResult = issue) {
  return { mintTokens: vi.fn(async (request: MintRequest) => answer(request)), getBundle: vi.fn() };
}

function storeSecret(value: string) {
  return { get: vi.fn(async () => value) };
}

const lifetime = () => ({ waitUntil: vi.fn() });

/**
 * Runs one snapshot request over a stubbed transport and returns what it sent. The 503 answer is
 * a failed read, so every credential case ends with no cards, which keeps the test on the
 * credential.
 */
async function snapshot(
  vars: Record<string, unknown>,
  answer: () => Promise<Response> = async () => new Response(null, { status: 503 })
) {
  const requests: Array<{ url: string; headers: Headers; signal: AbortSignal | null }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      requests.push({
        url,
        headers: new Headers(init.headers),
        signal: init.signal ?? null,
      });
      return answer();
    })
  );
  const env = {
    HYPERDRIVE: { connectionString: 'postgres://unused' },
    KILO_WEB_API_BASE_URL: ORIGIN,
    INTERNAL_API_SECRET: storeSecret(SECRET),
    WORKER_ENV: 'development',
    STS: mintBinding(),
    GLANCEABLE_SNAPSHOT_SENDER_AUTH: 'sts',
    ...vars,
  };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const result = await glanceableDeliveryDeps(env as never, lifetime()).buildSnapshot(
    USER_ID,
    null
  );
  return { result, requests, warn, env };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the glanceable snapshot credential', () => {
  it('sends only a web snapshot token under sts', async () => {
    const STS = mintBinding();
    const { requests } = await snapshot({ STS });

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(SNAPSHOT_URL);
    expect(requests[0].headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(requests[0].headers.has('x-internal-secret')).toBe(false);
    expect(STS.mintTokens).toHaveBeenCalledWith({ tokens: [GLANCEABLE_SNAPSHOT_READ] });
  });

  it.each([undefined, '', 'legacy', 'secrets-store'])(
    'pins production to STS whatever the switch is: %s',
    async GLANCEABLE_SNAPSHOT_SENDER_AUTH => {
      const STS = mintBinding();
      const internal = storeSecret(SECRET);
      const { requests } = await snapshot({
        WORKER_ENV: 'production',
        GLANCEABLE_SNAPSHOT_SENDER_AUTH,
        STS,
        INTERNAL_API_SECRET: internal,
      });

      expect(requests[0].headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(requests[0].headers.has('x-internal-secret')).toBe(false);
      expect(STS.mintTokens).toHaveBeenCalledWith({ tokens: [GLANCEABLE_SNAPSHOT_READ] });
      expect(internal.get).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, '', 'legacy'])(
    'sends the internal secret and never mints when the switch is %j',
    async GLANCEABLE_SNAPSHOT_SENDER_AUTH => {
      const STS = mintBinding();
      const { requests } = await snapshot({ GLANCEABLE_SNAPSHOT_SENDER_AUTH, STS });

      expect(requests[0].headers.get('x-internal-secret')).toBe(SECRET);
      expect(requests[0].headers.has('authorization')).toBe(false);
      expect(STS.mintTokens).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['empty', storeSecret('')],
    ['unbound', undefined],
  ])('sends nothing with a %s internal secret under legacy', async (_label, secret) => {
    const { requests, warn } = await snapshot({
      GLANCEABLE_SNAPSHOT_SENDER_AUTH: 'legacy',
      INTERNAL_API_SECRET: secret,
    });

    expect(requests).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      'INTERNAL_API_SECRET missing; skipping glanceable aggregate delivery'
    );
  });

  it.each(['STS', 'Legacy', 'both'])(
    'refuses the unknown switch value %s without minting or reading the secret',
    async GLANCEABLE_SNAPSHOT_SENDER_AUTH => {
      const STS = mintBinding();
      const internal = storeSecret(SECRET);
      const { requests } = await snapshot({
        GLANCEABLE_SNAPSHOT_SENDER_AUTH,
        STS,
        INTERNAL_API_SECRET: internal,
      });

      expect(requests).toEqual([]);
      expect(STS.mintTokens).not.toHaveBeenCalled();
      expect(internal.get).not.toHaveBeenCalled();
    }
  );

  it.each([
    'https://snapshot.test',
    'http://app.kilo.ai',
    'https://app.kilo.ai.evil.test',
    'https://staging-app.kilo.ai',
    'https://user:pass@app.kilo.ai',
    'not a url',
  ])('never mints a token for the base URL %s', async baseUrl => {
    const STS = mintBinding();
    const { requests } = await snapshot({ STS, KILO_WEB_API_BASE_URL: baseUrl });

    expect(requests).toEqual([]);
    expect(STS.mintTokens).not.toHaveBeenCalled();
  });

  it('accepts a base URL with a path on the production origin', async () => {
    const { requests } = await snapshot({ KILO_WEB_API_BASE_URL: `${ORIGIN}/` });

    expect(requests[0].headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it('sends nothing without the STS binding and never reads the secret', async () => {
    const internal = storeSecret(SECRET);
    const { requests } = await snapshot({ STS: undefined, INTERNAL_API_SECRET: internal });

    expect(requests).toEqual([]);
    expect(internal.get).not.toHaveBeenCalled();
  });

  it('sends nothing after a denied token and never falls back to the secret', async () => {
    const internal = storeSecret(SECRET);
    const { requests, warn } = await snapshot({
      STS: mintBinding(deny),
      INTERNAL_API_SECRET: internal,
    });

    expect(requests).toEqual([]);
    expect(internal.get).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'Glanceable snapshot credential unavailable; skipping aggregate delivery',
      { reason: 'token_denied' }
    );
  });

  it('keeps the cards when the route refuses the credential with a challenge', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(null, {
            status: 403,
            headers: { 'www-authenticate': 'Bearer error="insufficient_scope"' },
          })
      )
    );
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      KILO_WEB_API_BASE_URL: ORIGIN,
      GLANCEABLE_SNAPSHOT_SENDER_AUTH: 'sts',
      STS: mintBinding(),
      WORKER_ENV: 'development',
    };

    expect(
      await glanceableDeliveryDeps(env as never, lifetime()).buildSnapshot(USER_ID, 'org-fixture')
    ).toBeNull();
  });

  it('never follows a redirect and keeps the cards on a 3xx', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response(null, { status: 307, headers: { location: 'https://elsewhere.test/' } })
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      KILO_WEB_API_BASE_URL: ORIGIN,
      GLANCEABLE_SNAPSHOT_SENDER_AUTH: 'sts',
      STS: mintBinding(),
      WORKER_ENV: 'development',
    };

    expect(
      await glanceableDeliveryDeps(env as never, lifetime()).buildSnapshot(USER_ID, 'org-fixture')
    ).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe('manual');
  });

  it('bounds the read so the caller keeps its post-response budget', async () => {
    const { requests } = await snapshot({});

    expect(requests).toHaveLength(1);
    expect(requests[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(requests[0]?.signal?.aborted).toBe(false);
  });

  it('treats a read that outlives the bound as a failed read', async () => {
    const { result, warn } = await snapshot({}, async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });

    expect(result).toBeNull();
    expect(warn).toHaveBeenCalledWith('Glanceable snapshot route request failed', {
      error: 'TimeoutError',
    });
  });
});
