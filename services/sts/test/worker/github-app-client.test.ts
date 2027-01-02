import {
  GITHUB_RELAY_ERROR_HEADER,
  GITHUB_RELAY_UPSTREAM_HEADER,
  GITHUB_RELAY_UPSTREAM_VALUE,
} from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import {
  GithubAppTokens,
  RELAY_AUTHORIZATION_HEADER,
  classifyGithubFailure,
  type GithubRelayAuth,
} from '../../src/github/app-tokens';

type Seen = {
  method: string;
  url: string;
  authorization: string | null;
  relayAuthorization: string | null;
  userAgent: string | null;
};

function client(
  answer: number | 'throw' | ((url: string, init?: RequestInit) => Response),
  options: { baseUrl?: string; relayAuth?: GithubRelayAuth } = {}
): { tokens: GithubAppTokens; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    seen.push({
      method: init?.method ?? 'GET',
      url,
      authorization: headers.get('authorization'),
      relayAuthorization: headers.get(RELAY_AUTHORIZATION_HEADER),
      userAgent: headers.get('user-agent'),
    });
    if (answer === 'throw') throw new TypeError('network');
    if (typeof answer === 'function') return answer(url, init);
    return new Response(null, { status: answer });
  }) as typeof fetch;
  return {
    tokens: new GithubAppTokens(
      options.baseUrl ?? 'https://api.github.com',
      fetchImpl,
      options.relayAuth
    ),
    seen,
  };
}

describe('GitHub 403/429 failure classification', () => {
  it.each([
    [
      403,
      'Although you appear to have the correct authorization credentials, the Kilo-Org organization has an IP allow list enabled',
      'ip_allow_list',
    ],
    [403, 'This installation has been suspended', 'installation_suspended'],
    [
      403,
      'You have exceeded a secondary rate limit. Please wait a few minutes.',
      'secondary_rate_limit',
    ],
    [403, 'You have triggered an abuse detection mechanism.', 'secondary_rate_limit'],
    [403, 'API rate limit exceeded for app', 'rate_limit'],
    [403, 'Resource not accessible by integration', 'forbidden'],
    [403, undefined, 'forbidden'],
    [429, 'You have exceeded a secondary rate limit.', 'secondary_rate_limit'],
    [429, 'Too many requests', 'rate_limit'],
    [500, 'IP allow list', 'other'],
  ] as const)('classifies status %s (%s) as %s', (status, message, expected) => {
    expect(classifyGithubFailure(status, message)).toBe(expected);
  });
});

describe('installation lookup and mint 403 classification', () => {
  it.each([0, -1, 1.5, 'kilo-maintainer'])(
    'answers invalid_response for an installation lookup with invalid app_id %s',
    async appId => {
      const { tokens } = client(() =>
        Response.json({
          id: 7,
          app_id: appId,
          app_slug: 'kilo-maintainer',
          account: { login: 'Kilo-Org' },
        })
      );
      expect(await tokens.installation('app-jwt', 'Kilo-Org', 'kilo-maintainer')).toEqual({
        status: 'unavailable',
        retryAfterMs: null,
        httpStatus: 200,
        cause: 'invalid_response',
      });
    }
  );
  it('answers invalid_response for an oversized installation body', async () => {
    const { tokens } = client(
      () =>
        new Response(
          JSON.stringify({
            id: 7,
            app_slug: 'kilo-maintainer',
            account: { login: 'Kilo-Org' },
            pad: 'x'.repeat(1100 * 1024),
          }),
          { headers: { 'content-type': 'application/json' } }
        )
    );
    expect(await tokens.installation('app-jwt', 'Kilo-Org', 'kilo-maintainer')).toEqual({
      status: 'unavailable',
      retryAfterMs: null,
      httpStatus: 200,
      cause: 'invalid_response',
    });
  });
  it('classifies a 403 IP allow list on installation lookup as not_configured with cause ip_allow_list', async () => {
    const { tokens } = client(() =>
      Response.json(
        { message: 'The Kilo-Org organization has an IP allow list enabled.' },
        { status: 403 }
      )
    );
    expect(await tokens.installation('app-jwt', 'Kilo-Org', 'kilo-maintainer')).toEqual({
      status: 'not_configured',
      problem: 'ip_allow_list',
      httpStatus: 403,
      cause: 'ip_allow_list',
    });
  });

  it('classifies a 403 secondary rate limit on installation lookup as transient unavailable', async () => {
    const { tokens } = client(() =>
      Response.json(
        { message: 'You have exceeded a secondary rate limit.' },
        { status: 403, headers: { 'retry-after': '45' } }
      )
    );
    expect(await tokens.installation('app-jwt', 'Kilo-Org', 'kilo-maintainer')).toEqual({
      status: 'unavailable',
      retryAfterMs: 45_000,
      httpStatus: 403,
      cause: 'secondary_rate_limit',
    });
  });

  it('classifies a 403 IP allow list on access_tokens as refused with cause ip_allow_list', async () => {
    const { tokens } = client(() =>
      Response.json(
        { message: 'The Kilo-Org organization has an IP allow list enabled.' },
        { status: 403 }
      )
    );
    expect(
      await tokens.createInstallationToken(
        'app-jwt',
        109297838,
        ['Kilo-Org/kilocode'],
        { contents: 'read' },
        Date.now()
      )
    ).toEqual({
      status: 'refused',
      reason: 'not_configured',
      httpStatus: 403,
      cause: 'ip_allow_list',
    });
  });

  it('classifies a 403 secondary rate limit on access_tokens as transient unavailable', async () => {
    const { tokens } = client(() =>
      Response.json(
        { message: 'You have exceeded a secondary rate limit.' },
        { status: 403, headers: { 'retry-after': '75' } }
      )
    );
    expect(
      await tokens.createInstallationToken(
        'app-jwt',
        109297838,
        ['Kilo-Org/kilocode'],
        { contents: 'read' },
        Date.now()
      )
    ).toEqual({
      status: 'unavailable',
      retryAfterMs: 75_000,
      httpStatus: 403,
      cause: 'secondary_rate_limit',
    });
  });
});

describe('a 403 whose body disconnects mid-read', () => {
  it('stays retryable unavailable transport on installation lookup and access_tokens', async () => {
    const disconnecting = () => {
      let pulled = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!pulled) {
              pulled = true;
              controller.enqueue(
                new TextEncoder().encode('{"message":"You have exceeded a secondary rate limit.')
              );
              return;
            }
            controller.error(new Error('connection reset'));
          },
        }),
        { status: 403, headers: { 'retry-after': '30' } }
      );
    };
    const lookup = client(disconnecting);
    expect(await lookup.tokens.installation('app-jwt', 'Kilo-Org', 'kilo-maintainer')).toEqual({
      status: 'unavailable',
      retryAfterMs: 30_000,
      httpStatus: 403,
      cause: 'transport',
    });
    const mint = client(disconnecting);
    expect(
      await mint.tokens.createInstallationToken(
        'app-jwt',
        109297838,
        ['Kilo-Org/kilocode'],
        { contents: 'read' },
        Date.now()
      )
    ).toEqual({
      status: 'unavailable',
      retryAfterMs: 30_000,
      httpStatus: 403,
      cause: 'transport',
    });
  });
});

describe('relay routing and auth handling', () => {
  it('sends Kilo-Relay-Authorization to the relay base URL for installation, mint and revoke', async () => {
    const now = Date.now();
    const upstreamHeaders = { [GITHUB_RELAY_UPSTREAM_HEADER]: GITHUB_RELAY_UPSTREAM_VALUE };
    const { tokens, seen } = client(
      (url, init) => {
        if (init?.method === 'DELETE') {
          return new Response(null, { status: 204, headers: upstreamHeaders });
        }
        if (url.endsWith('/orgs/Kilo-Org/installation')) {
          return Response.json(
            {
              id: 109297838,
              app_slug: 'kilo-maintainer',
              account: { login: 'Kilo-Org' },
            },
            { headers: upstreamHeaders }
          );
        }
        return Response.json(
          {
            token: 'ghs_relayed',
            expires_at: new Date(now + 3600_000).toISOString(),
            permissions: { contents: 'read', metadata: 'read' },
            repositories: [{ full_name: 'Kilo-Org/kilocode' }],
            repository_selection: 'selected',
          },
          { status: 201, headers: upstreamHeaders }
        );
      },
      {
        baseUrl: 'https://github-app-relay.kiloapps.io/sts-github-app',
        relayAuth: { token: async () => 'sts-relay-jwt', invalidate: () => undefined },
      }
    );
    const lookup = await tokens.installation('app-jwt', 'Kilo-Org', 'kilo-maintainer');
    expect(lookup).toEqual({ status: 'ok', installation: { installationId: 109297838 } });
    const created = await tokens.createInstallationToken(
      'app-jwt',
      109297838,
      ['Kilo-Org/kilocode'],
      { contents: 'read' },
      now
    );
    expect(created.status).toBe('created');
    expect(await tokens.revokeInstallationToken('ghs_relayed')).toBe(true);
    expect(seen).toEqual([
      {
        method: 'GET',
        url: 'https://github-app-relay.kiloapps.io/sts-github-app/orgs/Kilo-Org/installation',
        authorization: 'Bearer app-jwt',
        relayAuthorization: 'Bearer sts-relay-jwt',
        userAgent: 'kilo-sts',
      },
      {
        method: 'POST',
        url: 'https://github-app-relay.kiloapps.io/sts-github-app/app/installations/109297838/access_tokens',
        authorization: 'Bearer app-jwt',
        relayAuthorization: 'Bearer sts-relay-jwt',
        userAgent: 'kilo-sts',
      },
      {
        method: 'DELETE',
        url: 'https://github-app-relay.kiloapps.io/sts-github-app/installation/token',
        authorization: 'token ghs_relayed',
        relayAuthorization: 'Bearer sts-relay-jwt',
        userAgent: 'kilo-sts',
      },
    ]);
  });

  it('accepts only installation-token expiries within one hour plus two minutes', async () => {
    const now = 1_700_000_000_000;
    const headers = { [GITHUB_RELAY_UPSTREAM_HEADER]: GITHUB_RELAY_UPSTREAM_VALUE };
    const mint = async (expiresAt: number) => {
      const { tokens } = client(
        (url, init) => {
          if (init?.method === 'DELETE') return new Response(null, { status: 204, headers });
          if (url.endsWith('/orgs/Kilo-Org/installation')) {
            return Response.json(
              {
                id: 109297838,
                app_slug: 'kilo-maintainer',
                account: { login: 'Kilo-Org' },
              },
              { headers }
            );
          }
          return Response.json(
            {
              token: 'ghs_boundary',
              expires_at: new Date(expiresAt).toISOString(),
              permissions: { contents: 'read', metadata: 'read' },
              repositories: [{ full_name: 'Kilo-Org/kilocode' }],
              repository_selection: 'selected',
            },
            { status: 201, headers }
          );
        },
        {
          baseUrl: 'https://github-app-relay.kiloapps.io/sts-github-app',
          relayAuth: { token: async () => 'sts-relay-jwt', invalidate: () => undefined },
        }
      );
      await tokens.installation('app-jwt', 'Kilo-Org', 'kilo-maintainer');
      return await tokens.createInstallationToken(
        'app-jwt',
        109297838,
        ['Kilo-Org/kilocode'],
        { contents: 'read' },
        now
      );
    };

    expect(await mint(now + 3_720_000)).toMatchObject({ status: 'created' });
    expect(await mint(now + 3_720_001)).toEqual({
      status: 'invalid_response',
      problem: 'the expiry is outside one hour from now',
      revoked: true,
    });
  });

  it('evicts the cached relay token and reports unavailable relay_refused on a relay 401', async () => {
    const invalidated: string[] = [];
    const { tokens } = client(
      () =>
        Response.json(
          { error: 'invalid_token' },
          {
            status: 401,
            headers: {
              [GITHUB_RELAY_ERROR_HEADER]: 'expired',
              'www-authenticate':
                'Bearer resource_metadata="https://github-app-relay.kiloapps.io/.well-known/oauth-protected-resource"',
            },
          }
        ),
      {
        baseUrl: 'https://github-app-relay.kiloapps.io/sts-github-app',
        relayAuth: {
          token: async () => 'stale-sts-jwt',
          invalidate: token => invalidated.push(token),
        },
      }
    );
    expect(await tokens.installation('app-jwt', 'Kilo-Org', 'kilo-maintainer')).toEqual({
      status: 'unavailable',
      retryAfterMs: null,
      httpStatus: 401,
      cause: 'relay_refused',
    });
    expect(invalidated).toEqual(['stale-sts-jwt']);
  });

  it('evicts the relay token on a relay 401 for both installation lookup and revocation through the shared request flow', async () => {
    const invalidated: string[] = [];
    const relayCredential = '00000000-0000-4000-8000-000000000001';
    const appJwt = '00000000-0000-4000-8000-000000000002';
    const installationToken = '00000000-0000-4000-8000-000000000003';
    const { tokens, seen } = client(
      () =>
        Response.json(
          { error: 'invalid_token' },
          { status: 401, headers: { [GITHUB_RELAY_ERROR_HEADER]: 'expired' } }
        ),
      {
        baseUrl: 'https://example.test/sts-github-app',
        relayAuth: {
          token: async () => relayCredential,
          invalidate: value => invalidated.push(value),
        },
      }
    );
    expect(await tokens.installation(appJwt, 'Kilo-Org', 'kilo-maintainer')).toEqual({
      status: 'unavailable',
      retryAfterMs: null,
      httpStatus: 401,
      cause: 'relay_refused',
    });
    expect(await tokens.revokeInstallationTokenWithOutcome(installationToken)).toEqual({
      status: 'unavailable',
      retryAfterMs: null,
      httpStatus: 401,
      cause: 'relay_refused',
    });
    expect(invalidated).toEqual([relayCredential, relayCredential]);
    expect(seen.map(call => [call.method, call.authorization])).toEqual([
      ['GET', `Bearer ${appJwt}`],
      ['DELETE', `token ${installationToken}`],
    ]);
  });

  it('treats an old relay 403 {"error":"not_allowed"} without upstream provenance header as unavailable relay_refused', async () => {
    const { tokens } = client(() => Response.json({ error: 'not_allowed' }, { status: 403 }), {
      baseUrl: 'https://github-app-relay.kiloapps.io/sts-github-app',
      relayAuth: { token: async () => 'sts-relay-jwt', invalidate: () => undefined },
    });
    expect(await tokens.installation('app-jwt', 'Kilo-Org', 'kilo-maintainer')).toEqual({
      status: 'unavailable',
      retryAfterMs: null,
      httpStatus: 403,
      cause: 'relay_refused',
    });
    expect(
      await tokens.createInstallationToken(
        'app-jwt',
        109297838,
        ['Kilo-Org/kilocode'],
        { contents: 'read' },
        Date.now()
      )
    ).toEqual({
      status: 'unavailable',
      retryAfterMs: null,
      httpStatus: 403,
      cause: 'relay_refused',
    });
  });

  it('classifies a relayed 403 with GitHub upstream provenance header as a GitHub refusal', async () => {
    const { tokens } = client(
      () =>
        Response.json(
          { message: 'The Kilo-Org organization has an IP allow list enabled.' },
          {
            status: 403,
            headers: { [GITHUB_RELAY_UPSTREAM_HEADER]: GITHUB_RELAY_UPSTREAM_VALUE },
          }
        ),
      {
        baseUrl: 'https://github-app-relay.kiloapps.io/sts-github-app',
        relayAuth: { token: async () => 'sts-relay-jwt', invalidate: () => undefined },
      }
    );
    expect(await tokens.installation('app-jwt', 'Kilo-Org', 'kilo-maintainer')).toEqual({
      status: 'not_configured',
      problem: 'ip_allow_list',
      httpStatus: 403,
      cause: 'ip_allow_list',
    });
  });

  it('returns unavailable relay_refused without calling fetch when no relay token can be minted', async () => {
    const { tokens, seen } = client(200, {
      baseUrl: 'https://github-app-relay.kiloapps.io/sts-github-app',
      relayAuth: { token: async () => null, invalidate: () => undefined },
    });
    expect(await tokens.installation('app-jwt', 'Kilo-Org', 'kilo-maintainer')).toEqual({
      status: 'unavailable',
      retryAfterMs: null,
      httpStatus: null,
      cause: 'relay_refused',
    });
    expect(await tokens.revokeInstallationToken('ghs_synthetic')).toBe(false);
    expect(seen).toEqual([]);
  });
});

describe('installation token revocation', () => {
  it.each([
    [204, true],
    [401, false],
    [404, false],
    [500, false],
  ] as const)('answers %s as %s', async (status, expected) => {
    const { tokens, seen } = client(status);
    expect(await tokens.revokeInstallationToken('ghs_synthetic')).toBe(expected);
    expect(seen).toEqual([
      {
        method: 'DELETE',
        url: 'https://api.github.com/installation/token',
        authorization: 'token ghs_synthetic',
        relayAuthorization: null,
        userAgent: 'kilo-sts',
      },
    ]);
  });

  it('answers false when GitHub cannot be reached', async () => {
    const { tokens } = client('throw');
    expect(await tokens.revokeInstallationToken('ghs_synthetic')).toBe(false);
  });

  it.each([
    [204, { status: 'revoked' }],
    [401, { status: 'already_revoked' }],
    [404, { status: 'unavailable', retryAfterMs: null, httpStatus: 404, cause: 'other' }],
    [500, { status: 'unavailable', retryAfterMs: null, httpStatus: 500, cause: 'other' }],
  ] as const)('classifies revocation outcome for %s', async (status, expected) => {
    const { tokens } = client(status);
    expect(await tokens.revokeInstallationTokenWithOutcome('ghs_synthetic')).toEqual(expected);
  });

  it('classifies a 429 revocation with Retry-After as unavailable rate_limit', async () => {
    const { tokens } = client(() =>
      Response.json(
        { message: 'Too many requests' },
        { status: 429, headers: { 'retry-after': '45' } }
      )
    );
    expect(await tokens.revokeInstallationTokenWithOutcome('ghs_synthetic')).toEqual({
      status: 'unavailable',
      retryAfterMs: 45_000,
      httpStatus: 429,
      cause: 'rate_limit',
    });
  });

  it('applies the 60s default wait to a 429 revocation without Retry-After', async () => {
    const { tokens } = client(() => new Response(null, { status: 429 }));
    expect(await tokens.revokeInstallationTokenWithOutcome('ghs_synthetic')).toEqual({
      status: 'unavailable',
      retryAfterMs: 60_000,
      httpStatus: 429,
      cause: 'rate_limit',
    });
  });

  it('applies the 60s default wait to a rate-limit 403 revocation without Retry-After', async () => {
    const { tokens } = client(() =>
      Response.json({ message: 'API rate limit exceeded for app' }, { status: 403 })
    );
    expect(await tokens.revokeInstallationTokenWithOutcome('ghs_synthetic')).toEqual({
      status: 'unavailable',
      retryAfterMs: 60_000,
      httpStatus: 403,
      cause: 'rate_limit',
    });
  });

  it.each([
    ['forbidden', 'Resource not accessible by integration'],
    [
      'ip_allow_list',
      'Although you appear to have the correct authorization credentials, the Kilo-Org organization has an IP allow list enabled',
    ],
    ['installation_suspended', 'This installation has been suspended'],
  ] as const)(
    'returns retryAfterMs null for a non-rate-limit 403 revocation (%s) without Retry-After',
    async (cause, message) => {
      const { tokens } = client(() => Response.json({ message }, { status: 403 }));
      expect(await tokens.revokeInstallationTokenWithOutcome('ghs_synthetic')).toEqual({
        status: 'unavailable',
        retryAfterMs: null,
        httpStatus: 403,
        cause,
      });
    }
  );

  it.each([
    ['rate_limit', 'API rate limit exceeded for app', '17', 17_000],
    [
      'secondary_rate_limit',
      'You have exceeded a secondary rate limit. Please wait a few minutes.',
      '25',
      25_000,
    ],
  ] as const)(
    'honors an explicit Retry-After on a rate-limit 403 revocation (%s)',
    async (cause, message, retryAfter, expectedWait) => {
      const { tokens } = client(() =>
        Response.json({ message }, { status: 403, headers: { 'retry-after': retryAfter } })
      );
      expect(await tokens.revokeInstallationTokenWithOutcome('ghs_synthetic')).toEqual({
        status: 'unavailable',
        retryAfterMs: expectedWait,
        httpStatus: 403,
        cause,
      });
    }
  );

  it('applies the 60s default wait to a secondary rate-limit 403 revocation without Retry-After', async () => {
    const { tokens } = client(() =>
      Response.json(
        { message: 'You have exceeded a secondary rate limit. Please wait a few minutes.' },
        { status: 403 }
      )
    );
    expect(await tokens.revokeInstallationTokenWithOutcome('ghs_synthetic')).toEqual({
      status: 'unavailable',
      retryAfterMs: 60_000,
      httpStatus: 403,
      cause: 'secondary_rate_limit',
    });
  });

  it.each([
    [403, { 'retry-after': '30' }, 30_000],
    [403, {}, null],
    [429, { 'retry-after': '45' }, 45_000],
    [429, {}, 60_000],
  ] as const)(
    'classifies a %s revocation whose body disconnects mid-read (headers %j) with retryAfterMs %s',
    async (status, headers, expectedWait) => {
      const disconnecting = () => {
        let pulled = false;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!pulled) {
                pulled = true;
                controller.enqueue(
                  new TextEncoder().encode('{"message":"You have exceeded a secondary rate limit.')
                );
                return;
              }
              controller.error(new Error('connection reset'));
            },
          }),
          { status, headers }
        );
      };
      const { tokens } = client(disconnecting);
      expect(await tokens.revokeInstallationTokenWithOutcome('synthetic_credential')).toEqual({
        status: 'unavailable',
        retryAfterMs: expectedWait,
        httpStatus: status,
        cause: 'transport',
      });
    }
  );

  it.each([403, 429] as const)(
    'answers false when a %s revocation response body disconnects mid-read',
    async status => {
      const disconnecting = () => {
        let pulled = false;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!pulled) {
                pulled = true;
                controller.enqueue(
                  new TextEncoder().encode('{"message":"You have exceeded a secondary rate limit.')
                );
                return;
              }
              controller.error(new Error('connection reset'));
            },
          }),
          { status }
        );
      };
      const { tokens } = client(disconnecting);
      expect(await tokens.revokeInstallationToken('synthetic_credential')).toBe(false);
    }
  );

  it('preserves an explicit Retry-After on a non-rate-limit 403 revocation', async () => {
    const { tokens } = client(() =>
      Response.json(
        { message: 'Resource not accessible by integration' },
        { status: 403, headers: { 'retry-after': '22' } }
      )
    );
    expect(await tokens.revokeInstallationTokenWithOutcome('ghs_synthetic')).toEqual({
      status: 'unavailable',
      retryAfterMs: 22_000,
      httpStatus: 403,
      cause: 'forbidden',
    });
  });

  it('classifies a timeout or transport failure during revocation as unavailable transport', async () => {
    const { tokens } = client('throw');
    expect(await tokens.revokeInstallationTokenWithOutcome('ghs_synthetic')).toEqual({
      status: 'unavailable',
      retryAfterMs: null,
      httpStatus: null,
      cause: 'transport',
    });
  });

  it('treats a relay-refusal 401 revocation as retryable and evicts the relay token', async () => {
    const invalidated: string[] = [];
    const { tokens } = client(
      () =>
        Response.json(
          { error: 'invalid_token' },
          { status: 401, headers: { [GITHUB_RELAY_ERROR_HEADER]: 'expired' } }
        ),
      {
        baseUrl: 'https://example.test/sts-github-app',
        relayAuth: {
          token: async () => 'stale-sts-jwt',
          invalidate: token => invalidated.push(token),
        },
      }
    );
    expect(await tokens.revokeInstallationTokenWithOutcome('ghs_synthetic')).toEqual({
      status: 'unavailable',
      retryAfterMs: null,
      httpStatus: 401,
      cause: 'relay_refused',
    });
    expect(invalidated).toEqual(['stale-sts-jwt']);
  });

  it('treats a relayed non-relay 401 revocation as already_revoked without evicting the relay token', async () => {
    const invalidated: string[] = [];
    const { tokens } = client(
      () =>
        new Response(null, {
          status: 401,
          headers: { [GITHUB_RELAY_UPSTREAM_HEADER]: GITHUB_RELAY_UPSTREAM_VALUE },
        }),
      {
        baseUrl: 'https://example.test/sts-github-app',
        relayAuth: {
          token: async () => 'fresh-sts-jwt',
          invalidate: token => invalidated.push(token),
        },
      }
    );
    expect(await tokens.revokeInstallationTokenWithOutcome('ghs_synthetic')).toEqual({
      status: 'already_revoked',
    });
    expect(invalidated).toEqual([]);
  });

  it('returns unavailable relay_refused without calling fetch when no relay token can be minted for revocation', async () => {
    const { tokens, seen } = client(204, {
      baseUrl: 'https://example.test/sts-github-app',
      relayAuth: { token: async () => null, invalidate: () => undefined },
    });
    expect(await tokens.revokeInstallationTokenWithOutcome('ghs_synthetic')).toEqual({
      status: 'unavailable',
      retryAfterMs: null,
      httpStatus: null,
      cause: 'relay_refused',
    });
    expect(seen).toEqual([]);
  });

  it('classifies a 204 revocation without GitHub upstream provenance as relay_refused without evicting the relay token', async () => {
    const invalidated: string[] = [];
    const { tokens } = client(() => new Response(null, { status: 204 }), {
      baseUrl: 'https://example.test/sts-github-app',
      relayAuth: {
        token: async () => 'fresh-sts-jwt',
        invalidate: token => invalidated.push(token),
      },
    });
    expect(await tokens.revokeInstallationTokenWithOutcome('ghs_synthetic')).toEqual({
      status: 'unavailable',
      retryAfterMs: null,
      httpStatus: 204,
      cause: 'relay_refused',
    });
    expect(invalidated).toEqual([]);
  });

  it('preserves Retry-After on a non-401 relay refusal without evicting the relay token', async () => {
    const invalidated: string[] = [];
    const { tokens } = client(
      () => new Response(null, { status: 503, headers: { 'retry-after': '30' } }),
      {
        baseUrl: 'https://example.test/sts-github-app',
        relayAuth: {
          token: async () => 'fresh-sts-jwt',
          invalidate: token => invalidated.push(token),
        },
      }
    );
    expect(await tokens.revokeInstallationTokenWithOutcome('ghs_synthetic')).toEqual({
      status: 'unavailable',
      retryAfterMs: 30_000,
      httpStatus: 503,
      cause: 'relay_refused',
    });
    expect(invalidated).toEqual([]);
  });
});

describe('organization-only installation token replies', () => {
  it('accepts an org-only reply without repositories when zero repository permissions are granted', async () => {
    const now = Date.now();
    const { tokens, seen } = client(() =>
      Response.json(
        {
          token: 'ghs_org_only',
          expires_at: new Date(now + 3600_000).toISOString(),
          permissions: { members: 'read' },
          repository_selection: 'selected',
        },
        { status: 201 }
      )
    );
    expect(
      await tokens.createInstallationToken(
        'app-jwt',
        109297838,
        ['Kilo-Org/kilocode'],
        { members: 'read' },
        now
      )
    ).toEqual({
      status: 'created',
      token: {
        token: 'ghs_org_only',
        expiresAt: now + 3600_000,
        repositories: [],
        permissions: { members: 'read' },
      },
    });
    expect(seen).toHaveLength(1);
  });

  it('rejects and revokes an org-only reply without repositories if metadata:read is attached', async () => {
    const now = Date.now();
    const { tokens, seen } = client((_url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      return Response.json(
        {
          token: 'ghs_org_only_widened',
          expires_at: new Date(now + 3600_000).toISOString(),
          permissions: { members: 'read', metadata: 'read' },
          repository_selection: 'selected',
        },
        { status: 201 }
      );
    });
    expect(
      await tokens.createInstallationToken(
        'app-jwt',
        109297838,
        ['Kilo-Org/kilocode'],
        { members: 'read' },
        now
      )
    ).toEqual({
      status: 'invalid_response',
      problem: 'the token carries a permission that was not asked for',
      revoked: true,
    });
    expect(seen.map(call => call.method)).toEqual(['POST', 'DELETE']);
  });

  it('still rejects and revokes a repository-scoped reply when repositories is omitted', async () => {
    const now = Date.now();
    const { tokens, seen } = client((_url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      return Response.json(
        {
          token: 'ghs_repo_missing',
          expires_at: new Date(now + 3600_000).toISOString(),
          permissions: { contents: 'read', metadata: 'read' },
          repository_selection: 'selected',
        },
        { status: 201 }
      );
    });
    expect(
      await tokens.createInstallationToken(
        'app-jwt',
        109297838,
        ['Kilo-Org/kilocode'],
        { contents: 'read' },
        now
      )
    ).toEqual({
      status: 'invalid_response',
      problem: 'the token answer omitted repositories',
      revoked: true,
    });
    expect(seen.map(call => call.method)).toEqual(['POST', 'DELETE']);
  });
});

describe('revoking tokens named by invalid installation token replies', () => {
  const now = Date.now();

  function invalidTokens(deleteAnswer: () => Response) {
    const { tokens, seen } = client((_url, init) => {
      if (init?.method === 'DELETE') return deleteAnswer();
      return Response.json(
        {
          token: 'opaque-unverified-value',
          expires_at: new Date(now + 3600_000).toISOString(),
          permissions: { members: 'read', metadata: 'read' },
          repository_selection: 'selected',
        },
        { status: 201 }
      );
    });
    return { tokens, seen };
  }

  function mint(tokens: GithubAppTokens): Promise<unknown> {
    return tokens.createInstallationToken(
      'app-jwt',
      109297838,
      ['Kilo-Org/kilocode'],
      { members: 'read' },
      now
    );
  }

  it('returns the unavailable revocation and unverified token when DELETE is rate limited', async () => {
    const { tokens, seen } = invalidTokens(
      () => new Response(null, { status: 429, headers: { 'retry-after': '30' } })
    );
    expect(await mint(tokens)).toEqual({
      status: 'invalid_response',
      problem: 'the token carries a permission that was not asked for',
      revoked: false,
      revocation: {
        status: 'unavailable',
        retryAfterMs: 30_000,
        httpStatus: 429,
        cause: 'rate_limit',
      },
      unverifiedToken: 'opaque-unverified-value',
    });
    expect(seen.map(call => call.method)).toEqual(['POST', 'DELETE']);
  });

  it('returns the unavailable revocation and unverified token when DELETE answers 500', async () => {
    const { tokens } = invalidTokens(() => new Response(null, { status: 500 }));
    expect(await mint(tokens)).toEqual({
      status: 'invalid_response',
      problem: 'the token carries a permission that was not asked for',
      revoked: false,
      revocation: {
        status: 'unavailable',
        retryAfterMs: null,
        httpStatus: 500,
        cause: 'other',
      },
      unverifiedToken: 'opaque-unverified-value',
    });
  });

  it('treats a non-relay 401 on DELETE as confirmed revocation', async () => {
    const { tokens } = invalidTokens(() => new Response(null, { status: 401 }));
    expect(await mint(tokens)).toEqual({
      status: 'invalid_response',
      problem: 'the token carries a permission that was not asked for',
      revoked: true,
    });
  });
});

describe('Retry-After parsing on 5xx and invalid headers', () => {
  const invalidRetryAfterValues = [
    '0',
    '-5',
    '',
    '   ',
    'soon',
    'NaN',
    'Infinity',
    'Wed, 21 Oct 2015 07:28:00 GMT',
  ] as const;

  function respondingWith(status: number, headers: Record<string, string>, message?: string) {
    return () =>
      message === undefined
        ? new Response(null, { status, headers })
        : Response.json({ message }, { status, headers });
  }

  async function allOutcomes(
    status: number,
    retryAfter?: string,
    message?: string
  ): Promise<{
    installation: unknown;
    mint: unknown;
    revoke: unknown;
  }> {
    const headers: Record<string, string> =
      retryAfter === undefined ? {} : { 'retry-after': retryAfter };
    const makeResponse = respondingWith(status, headers, message);
    const installation = await client(makeResponse).tokens.installation(
      'app-jwt',
      'Kilo-Org',
      'kilo-maintainer'
    );
    const mint = await client(makeResponse).tokens.createInstallationToken(
      'app-jwt',
      109297838,
      ['Kilo-Org/kilocode'],
      { contents: 'read' },
      Date.now()
    );
    const revoke =
      await client(makeResponse).tokens.revokeInstallationTokenWithOutcome('ghs_synthetic');
    return { installation, mint, revoke };
  }

  it.each([
    [500, '5', 5_000],
    [502, '12', 12_000],
    [503, '45', 45_000],
    [504, '120', 120_000],
  ] as const)(
    'preserves a positive Retry-After on %s as %s ms across all calls',
    async (status, retryAfter, expectedWait) => {
      const outcomes = await allOutcomes(status, retryAfter);
      const expected = {
        status: 'unavailable',
        retryAfterMs: expectedWait,
        httpStatus: status,
        cause: 'other',
      };
      expect(outcomes).toEqual({ installation: expected, mint: expected, revoke: expected });
    }
  );

  it.each([500, 502, 503, 504] as const)(
    'returns retryAfterMs null on %s without Retry-After across all calls',
    async status => {
      const outcomes = await allOutcomes(status);
      const expected = {
        status: 'unavailable',
        retryAfterMs: null,
        httpStatus: status,
        cause: 'other',
      };
      expect(outcomes).toEqual({ installation: expected, mint: expected, revoke: expected });
    }
  );

  it.each(invalidRetryAfterValues)(
    'ignores invalid Retry-After %j on a 503 across all calls',
    async retryAfter => {
      const outcomes = await allOutcomes(503, retryAfter);
      const expected = {
        status: 'unavailable',
        retryAfterMs: null,
        httpStatus: 503,
        cause: 'other',
      };
      expect(outcomes).toEqual({ installation: expected, mint: expected, revoke: expected });
    }
  );

  it.each(invalidRetryAfterValues)(
    'falls back to the 60s default for invalid Retry-After %j on a 429 across all calls',
    async retryAfter => {
      const outcomes = await allOutcomes(429, retryAfter);
      const expected = {
        status: 'unavailable',
        retryAfterMs: 60_000,
        httpStatus: 429,
        cause: 'rate_limit',
      };
      expect(outcomes).toEqual({ installation: expected, mint: expected, revoke: expected });
    }
  );

  it.each(invalidRetryAfterValues)(
    'handles invalid Retry-After %j on a 403 revocation by cause',
    async retryAfter => {
      const headers = { 'retry-after': retryAfter };
      const rateLimit = await client(
        respondingWith(403, headers, 'API rate limit exceeded for app')
      ).tokens.revokeInstallationTokenWithOutcome('ghs_synthetic');
      expect(rateLimit).toEqual({
        status: 'unavailable',
        retryAfterMs: 60_000,
        httpStatus: 403,
        cause: 'rate_limit',
      });

      const secondaryRateLimit = await client(
        respondingWith(
          403,
          headers,
          'You have exceeded a secondary rate limit. Please wait a few minutes.'
        )
      ).tokens.revokeInstallationTokenWithOutcome('ghs_synthetic');
      expect(secondaryRateLimit).toEqual({
        status: 'unavailable',
        retryAfterMs: 60_000,
        httpStatus: 403,
        cause: 'secondary_rate_limit',
      });

      const forbidden = await client(
        respondingWith(403, headers, 'Resource not accessible by integration')
      ).tokens.revokeInstallationTokenWithOutcome('ghs_synthetic');
      expect(forbidden).toEqual({
        status: 'unavailable',
        retryAfterMs: null,
        httpStatus: 403,
        cause: 'forbidden',
      });
    }
  );
});
