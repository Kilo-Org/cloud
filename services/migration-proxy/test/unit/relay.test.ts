import { createWorkerServiceTokens } from '@kilocode/service-token-client';
import { STS_GITHUB_RELAY_MIGRATION_PROXY_READ } from '@kilocode/sts-contracts';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { GITHUB_RELAY_URL } from '../../src/config';
import {
  GithubUnavailableError,
  RELAY_AUTHORIZATION_HEADER,
  createGithubClient,
  mintGithubProofToken,
  type GithubAppCredentials,
  type GithubFetch,
} from '../../src/github';

/** The reads through the GitHub relay (services/github-relay); the mint stays on api.github.com. */

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const NOW = Date.parse('2026-11-27T18:00:00Z');

let pem: string;
beforeAll(() => {
  pem = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey;
});

type Call = {
  url: string;
  method: string;
  headers: Headers;
  body?: RequestInit['body'];
  redirect?: RequestInit['redirect'];
};

/** api.github.com mints; `read` answers every other URL. */
function github(read: (url: string) => Promise<Response>): { fetcher: GithubFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetcher: GithubFetch = async (url, init) => {
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      body: init.body,
      redirect: init.redirect,
    });
    if (url.endsWith('/access_tokens')) {
      return Response.json(
        { token: 'ghs_installation', expires_at: new Date(NOW + 3_600_000).toISOString() },
        { status: 201 }
      );
    }
    return await read(url);
  };
  return { fetcher, calls };
}

function client(
  fetcher: GithubFetch,
  relay: GithubAppCredentials['relay'] | null = {
    url: GITHUB_RELAY_URL,
    token: async () => 'sts-relay-token',
    invalidate: vi.fn(),
  }
) {
  return createGithubClient(
    {
      appId: '5952011',
      installationId: '186479258',
      apiUrl: 'https://api.github.com',
      privateKey: async () => pem,
      ...(relay === null ? {} : { relay }),
    },
    fetcher,
    () => NOW
  );
}

async function failure(promise: Promise<unknown>): Promise<GithubUnavailableError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  );
  if (!(error instanceof GithubUnavailableError))
    throw new Error(`expected unavailable, got ${String(error)}`);
  return error;
}

function assertionClaims(authorization: string | null): unknown {
  expect(authorization?.startsWith('Bearer ')).toBe(true);
  const [header, claims, signature] = (authorization ?? '').slice(7).split('.');
  expect(JSON.parse(Buffer.from(header, 'base64url').toString('utf8'))).toEqual({
    alg: 'RS256',
    typ: 'JWT',
  });
  expect(
    verify(
      'RSA-SHA256',
      Buffer.from(`${header}.${claims}`),
      createPublicKey(pem),
      Buffer.from(signature, 'base64url')
    )
  ).toBe(true);
  return JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'));
}

const proofCredentials = {
  appId: '5952011',
  installationId: '186479258',
  privateKey: async () => pem,
};
const proofResult = {
  token: 'ghs_synthetic.proof',
  expires_at: new Date(NOW + 3_600_000).toISOString(),
};
const PROOF_URL = 'https://github-relay.kiloapps.io/migration-proxy/mint-proof';

function proofReply(value: unknown = proofResult): Response {
  return Response.json(value, { status: 201, headers: { 'cache-control': 'no-store' } });
}

describe('isolated GitHub mint proof', () => {
  it('makes exactly one bodyless POST to the pinned relay with separate proof authorization', async () => {
    const get = vi.fn(async () => 'synthetic-proof-sts');
    const fetcher = vi.fn<GithubFetch>(async () => proofReply());
    expect(await mintGithubProofToken(proofCredentials, { get }, fetcher, () => NOW)).toEqual(
      proofResult
    );
    expect(get).toHaveBeenCalledExactlyOnceWith({
      audience: 'github-relay',
      scope: 'github-relay:migration-proxy.mint-proof',
    });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      PROOF_URL,
      expect.objectContaining({ method: 'POST', redirect: 'manual', signal: expect.anything() })
    );
    const [, init] = fetcher.mock.calls[0];
    expect(init).not.toHaveProperty('body');
    const headers = new Headers(init.headers);
    expect([...headers.keys()]).toEqual(['authorization', 'kilo-relay-authorization']);
    expect(headers.get(RELAY_AUTHORIZATION_HEADER)).toBe('Bearer synthetic-proof-sts');
    expect(assertionClaims(headers.get('authorization'))).toEqual({
      iat: NOW / 1000 - 60,
      exp: NOW / 1000 + 60,
      iss: '5952011',
    });
  });

  it.each([{ appId: 'other' }, { installationId: 'other' }])(
    'checks pinned identity before authorization, key access or network I/O: %o',
    async override => {
      const privateKey = vi.fn(proofCredentials.privateKey);
      const get = vi.fn(async () => 'synthetic-proof-sts');
      const fetcher = vi.fn<GithubFetch>();
      await expect(
        mintGithubProofToken({ ...proofCredentials, ...override, privateKey }, { get }, fetcher)
      ).rejects.toThrow('github unavailable: relay mint proof identity mismatch');
      expect(privateKey).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['redirect', () => Response.redirect('https://redirect.invalid/', 307)],
    ['denied', () => new Response('synthetic credential echo', { status: 403 })],
    ['missing no-store', () => Response.json(proofResult, { status: 201 })],
    ['extra fields', () => proofReply({ ...proofResult, extra: 'synthetic credential echo' })],
    ['invalid token', () => proofReply({ ...proofResult, token: 'contains whitespace' })],
    [
      'expired token',
      () => proofReply({ ...proofResult, expires_at: new Date(NOW).toISOString() }),
    ],
    [
      'overlong token lifetime',
      () => proofReply({ ...proofResult, expires_at: new Date(NOW + 3_606_000).toISOString() }),
    ],
    [
      'oversized but valid JSON',
      () =>
        new Response(' '.repeat(4096) + JSON.stringify(proofResult), {
          status: 201,
          headers: { 'cache-control': 'no-store' },
        }),
    ],
  ] as const)('refuses %s without a retry or fallback', async (_name, reply) => {
    const fetcher = vi.fn<GithubFetch>(async () => reply());
    const error = await failure(
      mintGithubProofToken(
        proofCredentials,
        { get: async () => 'synthetic-sts' },
        fetcher,
        () => NOW
      )
    );
    expect(error.message).toBe('github unavailable: relay mint proof failed');
    expect(error.cause).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe(PROOF_URL);
  });

  it('redacts custody, authorization and transport errors and untrusted response text', async () => {
    const transcript = 'synthetic key, assertion or token echo';
    const reject = async () => {
      throw new Error(transcript);
    };
    const get = async () => 'synthetic-proof-sts';
    const fetcher = vi.fn<GithubFetch>(async () => new Response(transcript, { status: 403 }));
    const logs = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
    ];
    try {
      for (const attempt of [
        () => mintGithubProofToken(proofCredentials, { get: reject }, fetcher),
        () => mintGithubProofToken({ ...proofCredentials, privateKey: reject }, { get }, fetcher),
        () => mintGithubProofToken(proofCredentials, { get }, reject),
        () => mintGithubProofToken(proofCredentials, { get }, fetcher),
      ]) {
        const error = await failure(attempt());
        expect(error.message).toBe('github unavailable: relay mint proof failed');
        expect(error.cause).toBeUndefined();
      }
      expect(fetcher).toHaveBeenCalledTimes(1);
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });
});

describe('staging installation mint through the relay', () => {
  it('lets concurrent cold blob reads retry after a shared mint fails', async () => {
    const blob = Buffer.from('fixture blob');
    let mintAttempts = 0;
    const fetcher = vi.fn<GithubFetch>(async (_url, init) => {
      if (init.method === 'POST') {
        mintAttempts += 1;
        return mintAttempts === 1 ? new Response(null, { status: 503 }) : proofReply();
      }
      return Response.json({ encoding: 'base64', content: blob.toString('base64') });
    });
    const throughRelay = client(fetcher, {
      url: GITHUB_RELAY_URL,
      token: async () => 'fixture-relay-read',
      invalidate: vi.fn(),
      mint: { token: async () => 'fixture-relay-mint', invalidate: vi.fn() },
    });
    const failure = await Promise.allSettled([throughRelay.blob(SHA_A), throughRelay.blob(SHA_B)]);
    expect(failure.map(result => result.status)).toEqual(['rejected', 'rejected']);
    const recovered = await Promise.all([throughRelay.blob(SHA_A), throughRelay.blob(SHA_B)]);
    const expected = new Uint8Array(blob);
    expect(recovered).toEqual([expected, expected]);
    const methods = fetcher.mock.calls.map(([, init]) => init.method ?? 'GET');
    expect(methods).toEqual(['POST', 'POST', 'GET', 'GET']);
  });

  it.each([401, 403, 307])('fails closed on relay status %i', async status => {
    const credential = 'fixture-relay-mint';
    const { fetcher, calls } = github(async () =>
      Response.json({ token: credential }, { status, headers: { location: 'http://127.0.0.1:1' } })
    );
    const invalidate = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const throughRelay = client(fetcher, {
        url: GITHUB_RELAY_URL,
        token: async () => 'fixture-relay-read',
        invalidate: vi.fn(),
        mint: { token: async () => credential, invalidate },
      });
      await expect(throughRelay.tree(SHA_A)).rejects.toThrow(
        'github unavailable: relay mint failed'
      );
      expect(calls.map(call => [call.method, call.url, call.redirect])).toEqual([
        ['POST', `${GITHUB_RELAY_URL}/mint`, 'manual'],
      ]);
      expect(invalidate.mock.calls).toEqual(status === 401 ? [[credential]] : []);
      expect(JSON.stringify(warn.mock.calls).includes(credential)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('reads through the GitHub relay', () => {
  it('sends reads to the relay with both tokens, and the mint straight to GitHub without the relay token', async () => {
    const { fetcher, calls } = github(async () => Response.json({ status: 'ahead' }));
    expect(await client(fetcher).compare(SHA_A, SHA_B)).toBe('ahead');
    expect(calls.map(call => [call.method, call.url])).toEqual([
      ['POST', 'https://api.github.com/app/installations/186479258/access_tokens'],
      [
        'GET',
        `https://github-relay.kiloapps.io/migration-proxy/repos/Kilo-Org/cloud/compare/${SHA_A}...${SHA_B}?per_page=1`,
      ],
    ]);
    expect(calls[0].headers.get(RELAY_AUTHORIZATION_HEADER)).toBeNull();
    expect(calls[0].body).toBe(
      JSON.stringify({
        repository_ids: [1145038391],
        permissions: { contents: 'read', pull_requests: 'read' },
      })
    );
    expect(assertionClaims(calls[0].headers.get('authorization'))).toEqual({
      iat: NOW / 1000 - 60,
      exp: NOW / 1000 + 540,
      iss: '5952011',
    });
    expect(calls[1].headers.get(RELAY_AUTHORIZATION_HEADER)).toBe('Bearer sts-relay-token');
    expect(calls[1].headers.get('Authorization')).toBe('token ghs_installation');
    expect(calls.map(call => call.redirect)).toEqual([undefined, 'manual']);
  });

  it('counts an unreachable relay as GitHub unavailable, retried on the usual schedule', async () => {
    const { fetcher } = github(async () => {
      throw new TypeError('connect ECONNREFUSED');
    });
    const error = await failure(client(fetcher).tree(SHA_A));
    expect(error.message).toBe('github unavailable: network');
    expect(error.retryAt).toBeNull();
  });

  it.each([500, 502, 504])('counts a relay %i as GitHub unavailable', async status => {
    const { fetcher } = github(async () => new Response('', { status }));
    const error = await failure(client(fetcher).blob(SHA_A));
    expect(error.message).toBe(`github unavailable: GET ${status}`);
    expect(error.retryAt).toBeNull();
  });

  it('honours the Retry-After of a relay 503', async () => {
    const { fetcher } = github(
      async () => new Response('', { status: 503, headers: { 'retry-after': '30' } })
    );
    const error = await failure(client(fetcher).tree(SHA_A));
    expect(error.retryAt).toBe(NOW + 30_000);
  });

  it('does not follow a redirect on relayed reads and reports it as unavailable', async () => {
    const { fetcher, calls } = github(async () => Response.redirect('https://redirect.invalid/'));
    const error = await failure(client(fetcher).tree(SHA_A));
    expect(error.message).toBe('github unavailable: relay redirect');
    expect(error.retryAt).toBeNull();
    expect(calls.map(call => [call.method, call.redirect])).toEqual([
      ['POST', undefined],
      ['GET', 'manual'],
    ]);
  });

  it('ignores Retry-After on a direct GitHub read returning 503', async () => {
    const { fetcher, calls } = github(
      async () => new Response('', { status: 503, headers: { 'retry-after': '120' } })
    );
    const error = await failure(client(fetcher, null).tree(SHA_A));
    expect(error).toMatchObject({ message: 'github unavailable: GET 503', retryAt: null });
    expect(calls[1].redirect).toBeUndefined();
    expect(calls[1].headers.get(RELAY_AUTHORIZATION_HEADER)).toBeNull();
  });

  it('ignores Retry-After on an installation-token mint returning 503 even with the relay enabled', async () => {
    const fetcher = vi.fn<GithubFetch>(
      async () => new Response('', { status: 503, headers: { 'retry-after': '120' } })
    );
    const error = await failure(client(fetcher).tree(SHA_A));
    expect(error).toMatchObject({ message: 'github unavailable: token 503', retryAt: null });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      'https://api.github.com/app/installations/186479258/access_tokens',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('counts a failed STS mint for the relay as GitHub unavailable, without calling the relay', async () => {
    const { fetcher, calls } = github(async () => Response.json({ status: 'ahead' }));
    const error = await failure(
      client(fetcher, {
        url: GITHUB_RELAY_URL,
        token: async () => {
          throw new Error('sts down');
        },
        invalidate: vi.fn(),
      }).compare(SHA_A, SHA_B)
    );
    expect(error.message).toBe('github unavailable: relay token unavailable');
    expect(calls.filter(call => call.url.startsWith(GITHUB_RELAY_URL))).toEqual([]);
  });

  it('mints a new STS token on the next read after a relay 401, keeping the installation token', async () => {
    const challenge =
      'Bearer error="invalid_token", resource_metadata="https://github-relay.kiloapps.io/.well-known/oauth-protected-resource"';
    const { fetcher, calls } = github(async () =>
      calls.length === 2
        ? Response.json(
            { error: 'invalid_token' },
            { status: 401, headers: { 'www-authenticate': challenge } }
          )
        : Response.json({ truncated: false, tree: [] })
    );
    const target = STS_GITHUB_RELAY_MIGRATION_PROXY_READ;
    let mints = 0;
    const tokens = createWorkerServiceTokens({
      async mintTokens(request) {
        expect(request).toEqual({ tokens: [target] });
        mints += 1;
        return {
          status: 'ok',
          tokens: [
            {
              ...target,
              status: 'issued',
              token: `sts-test-${mints}`,
              jti: `test-id-${mints}`,
              expiresAt: Math.floor(Date.now() / 1000) + 600,
            },
          ],
        };
      },
    });
    const throughRelay = client(fetcher, {
      url: GITHUB_RELAY_URL,
      token: () => tokens.get(target),
      invalidate: token => tokens.invalidate(target, token),
    });

    expect((await failure(throughRelay.tree(SHA_A))).message).toBe('github unavailable: relay 401');
    expect(mints).toBe(1);
    expect(await throughRelay.tree(SHA_A)).toEqual([]);
    expect(
      calls.map(({ method, headers }) => [
        method,
        headers.get(RELAY_AUTHORIZATION_HEADER),
        method === 'GET' ? headers.get('authorization') : null,
      ])
    ).toEqual([
      ['POST', null, null],
      ['GET', 'Bearer sts-test-1', 'token ghs_installation'],
      ['GET', 'Bearer sts-test-2', 'token ghs_installation'],
    ]);
  });

  it('renews the installation token, not the STS token, on an upstream GitHub 401', async () => {
    const refused = github(async () =>
      Response.json({ message: 'Bad credentials' }, { status: 401 })
    );
    const invalidate = vi.fn();
    const fromGithub = client(refused.fetcher, {
      url: GITHUB_RELAY_URL,
      token: async () => 'sts-relay-token',
      invalidate,
    });
    expect((await failure(fromGithub.tree(SHA_A))).message).toBe('github unavailable: GET 401');
    await failure(fromGithub.tree(SHA_A));
    expect(refused.calls.filter(call => call.url.endsWith('/access_tokens'))).toHaveLength(2);
    expect(invalidate).not.toHaveBeenCalled();
  });
});
