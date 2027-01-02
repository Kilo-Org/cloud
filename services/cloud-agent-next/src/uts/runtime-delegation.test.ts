import { describe, expect, it, vi } from 'vitest';
import type { MintBinding } from '@kilocode/service-token-client';
import type * as RuntimeAuthorizationContract from '@kilocode/worker-utils/runtime-authorization-contract';
import { UTS_ENDPOINTS, resourceOriginOf } from '@kilocode/uts-contracts';
import {
  createRuntimeDelegation,
  renewRuntimeDelegation,
  revokeRuntimeDelegation,
  runtimeDelegationCall,
  runtimeDelegationDeadlineSeconds,
  delegationCallerToken,
  type DelegationCallerToken,
  type RuntimeDelegationCall,
} from './runtime-delegation.js';

const callerOk: DelegationCallerToken = async () => ({ status: 'ok', token: 'sts-token' });

const stalledCaller: DelegationCallerToken = signal =>
  new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

async function settleBefore<T>(promise: Promise<T>, ms = 1_000): Promise<T | 'did-not-settle'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<'did-not-settle'>(resolve => {
        timer = setTimeout(() => resolve('did-not-settle'), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function call(fetchImpl: typeof fetch): RuntimeDelegationCall {
  return { environment: 'production', callerToken: callerOk, fetch: fetchImpl };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const issued = {
  access_token: 'inference-token',
  issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
  token_type: 'Bearer',
  expires_in: 300,
  scope: 'kilo-gateway:inference',
  delegation_id: '00000000-0000-0000-0000-000000000000',
};

describe('runtime delegation deadline', () => {
  it('derives the absolute deadline from the 24 hour resource ceiling', () => {
    expect(runtimeDelegationDeadlineSeconds({}, 1_000_000)).toBe(1_000_000 / 1000 + 24 * 3600);
  });

  it('honours the development-only shorter lifetime', () => {
    expect(
      runtimeDelegationDeadlineSeconds(
        { ENVIRONMENT: 'development', RUNTIME_AUTHORIZATION_LIFETIME_MS: '600000' } as never,
        1_000_000
      )
    ).toBe(1_000_000 / 1000 + 600);
  });

  it('caps the deadline at the issuer maximum when the Worker ceiling drifts higher', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/worker-utils/runtime-authorization-contract', async importOriginal => {
      const actual = (await importOriginal()) as typeof RuntimeAuthorizationContract;
      return {
        ...actual,
        runtimeAuthorizationMaximumLifetimeMs: () => 48 * 60 * 60 * 1000,
      };
    });
    try {
      const { runtimeDelegationDeadlineSeconds: deadline } =
        await import('./runtime-delegation.js');
      expect(deadline({}, 1_000_000)).toBe(1_000_000 / 1000 + 24 * 3600);
    } finally {
      vi.doUnmock('@kilocode/worker-utils/runtime-authorization-contract');
      vi.resetModules();
    }
  });

  it('ignores the override outside development', () => {
    expect(
      runtimeDelegationDeadlineSeconds(
        { ENVIRONMENT: 'production', RUNTIME_AUTHORIZATION_LIFETIME_MS: '600000' } as never,
        1_000_000
      )
    ).toBe(1_000_000 / 1000 + 24 * 3600);
  });
});

describe('createRuntimeDelegation', () => {
  it('exchanges the subject grant for the renewable inference custody at the deadline', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse(issued));
    const result = await createRuntimeDelegation(call(fetchImpl), {
      subjectToken: 'kilo-api-grant',
      deadlineSeconds: 1_800_000_000,
      signal: new AbortController().signal,
    });

    expect(result).toEqual({
      status: 'issued',
      accessToken: 'inference-token',
      expiresInSeconds: 300,
      delegationId: '00000000-0000-0000-0000-000000000000',
    });
    const [target, init] = fetchImpl.mock.calls[0] ?? [];
    expect(target).toBe(`${UTS_ENDPOINTS.production.issuer}/token`);
    const body: unknown = init?.body;
    const text = typeof body === 'string' ? body : '';
    expect(Object.fromEntries(new URLSearchParams(text))).toMatchObject({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: 'kilo-api-grant',
      resource: resourceOriginOf('production', 'kilo-gateway') ?? '',
      scope: 'kilo-gateway:inference',
      session_deadline: '1800000000',
    });
    expect(init?.redirect).toBe('manual');
  });

  it('refuses an answer without a delegation handle', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({ ...issued, delegation_id: undefined })
    );
    await expect(
      createRuntimeDelegation(call(fetchImpl), {
        subjectToken: 'grant',
        deadlineSeconds: 1_800_000_000,
        signal: new AbortController().signal,
      })
    ).resolves.toEqual({ status: 'refused', reason: 'invalid_response' });
  });

  it('refuses a substituted scope', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({ ...issued, scope: 'kilo-api:profile.read' })
    );
    await expect(
      createRuntimeDelegation(call(fetchImpl), {
        subjectToken: 'grant',
        deadlineSeconds: 1_800_000_000,
        signal: new AbortController().signal,
      })
    ).resolves.toEqual({ status: 'refused', reason: 'invalid_response' });
  });

  it('maps the contract refusals and the limiter retry', async () => {
    const grant = await createRuntimeDelegation(
      call(vi.fn<typeof fetch>(async () => jsonResponse({ error: 'invalid_grant' }, 400))),
      {
        subjectToken: 'grant',
        deadlineSeconds: 1_800_000_000,
        signal: new AbortController().signal,
      }
    );
    expect(grant).toEqual({ status: 'refused', reason: 'invalid_grant' });

    const limited = await createRuntimeDelegation(
      call(
        vi.fn<typeof fetch>(async () =>
          jsonResponse({ error: 'slow_down', limit: 'caller' }, 429, { 'retry-after': '7' })
        )
      ),
      {
        subjectToken: 'grant',
        deadlineSeconds: 1_800_000_000,
        signal: new AbortController().signal,
      }
    );
    expect(limited).toEqual({ status: 'refused', reason: 'slow_down', retryAfterSeconds: 7 });

    const down = await createRuntimeDelegation(
      call(vi.fn<typeof fetch>(async () => new Response('', { status: 503 }))),
      {
        subjectToken: 'grant',
        deadlineSeconds: 1_800_000_000,
        signal: new AbortController().signal,
      }
    );
    expect(down).toEqual({ status: 'refused', reason: 'unavailable' });
  });

  it('never calls the issuer without a Worker caller token', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse(issued));
    const result = await createRuntimeDelegation(
      {
        environment: 'production',
        callerToken: async () => ({ status: 'denied' }),
        fetch: fetchImpl,
      },
      {
        subjectToken: 'grant',
        deadlineSeconds: 1_800_000_000,
        signal: new AbortController().signal,
      }
    );
    expect(result).toEqual({ status: 'refused', reason: 'caller_denied' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses an aborted caller-token preflight without calling the issuer', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse(issued));
    const result = await createRuntimeDelegation(
      {
        environment: 'production',
        callerToken: async () => {
          controller.abort();
          return { status: 'ok', token: 'sts-token' };
        },
        fetch: fetchImpl,
      },
      {
        subjectToken: 'grant',
        deadlineSeconds: 1_800_000_000,
        signal: controller.signal,
      }
    );

    expect(result).toEqual({
      status: 'refused',
      reason: 'caller_unavailable',
      retryAfterSeconds: 5,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('renewRuntimeDelegation', () => {
  it('renews the stored handle and keeps it', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({ ...issued, delegation_id: undefined })
    );
    const result = await renewRuntimeDelegation(call(fetchImpl), {
      delegationId: '00000000-0000-0000-0000-000000000000',
      signal: new AbortController().signal,
    });

    expect(result).toEqual({
      status: 'issued',
      accessToken: 'inference-token',
      expiresInSeconds: 300,
    });
    const [target, init] = fetchImpl.mock.calls[0] ?? [];
    expect(target).toBe(`${UTS_ENDPOINTS.production.issuer}/internal/delegations/renew`);
    const body: unknown = init?.body;
    expect(JSON.parse(typeof body === 'string' ? body : '')).toEqual({
      delegation_id: '00000000-0000-0000-0000-000000000000',
    });
  });

  it('sends the renewal request with the issuer json contract', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({ ...issued, delegation_id: undefined })
    );
    await renewRuntimeDelegation(call(fetchImpl), {
      delegationId: '00000000-0000-0000-0000-000000000000',
      signal: new AbortController().signal,
    });

    const [, init] = fetchImpl.mock.calls[0] ?? [];
    const headers = new Headers(init?.headers);
    const [scheme, token] = (headers.get('authorization') ?? '').split(' ');
    expect(scheme).toBe('Bearer');
    expect(token).toBe('sts-token');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('accept')).toBe('application/json');
    expect(init?.redirect).toBe('manual');
  });

  it('refuses renewal after the record ended', async () => {
    const result = await renewRuntimeDelegation(
      call(vi.fn<typeof fetch>(async () => jsonResponse({ error: 'invalid_grant' }, 400))),
      {
        delegationId: '00000000-0000-0000-0000-000000000000',
        signal: new AbortController().signal,
      }
    );
    expect(result).toEqual({ status: 'refused', reason: 'invalid_grant' });
  });

  it('aborts a stalled caller-token acquisition at fetchTimeoutMs without calling the issuer', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({ ...issued, delegation_id: undefined })
    );
    const result = await settleBefore(
      renewRuntimeDelegation(
        { environment: 'production', callerToken: stalledCaller, fetch: fetchImpl },
        {
          delegationId: '00000000-0000-0000-0000-000000000000',
          signal: new AbortController().signal,
          fetchTimeoutMs: 25,
        }
      )
    );

    expect(result).toEqual({
      status: 'refused',
      reason: 'caller_unavailable',
      retryAfterSeconds: 5,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('revokeRuntimeDelegation', () => {
  it('accepts the idempotent 204', async () => {
    await expect(
      revokeRuntimeDelegation(
        call(vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))),
        {
          delegationId: '00000000-0000-0000-0000-000000000000',
          signal: new AbortController().signal,
        }
      )
    ).resolves.toEqual({ status: 'revoked' });
  });

  it('reports a refusal without retrying a 429 as success', async () => {
    await expect(
      revokeRuntimeDelegation(
        call(
          vi.fn<typeof fetch>(async () =>
            jsonResponse({ error: 'slow_down', limit: 'delegation' }, 429, { 'retry-after': '3' })
          )
        ),
        {
          delegationId: '00000000-0000-0000-0000-000000000000',
          signal: new AbortController().signal,
        }
      )
    ).resolves.toEqual({ status: 'refused', retryAfterSeconds: 3 });
  });

  it('aborts a stalled caller-token acquisition at fetchTimeoutMs without calling the issuer', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    const result = await settleBefore(
      revokeRuntimeDelegation(
        { environment: 'production', callerToken: stalledCaller, fetch: fetchImpl },
        {
          delegationId: '00000000-0000-0000-0000-000000000000',
          signal: new AbortController().signal,
          fetchTimeoutMs: 25,
        }
      )
    );

    expect(result).toEqual({ status: 'refused', retryAfterSeconds: 5 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses an aborted caller-token preflight without calling the issuer', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    const result = await revokeRuntimeDelegation(
      {
        environment: 'production',
        callerToken: async () => {
          controller.abort();
          return { status: 'ok', token: 'sts-token' };
        },
        fetch: fetchImpl,
      },
      {
        delegationId: '00000000-0000-0000-0000-000000000000',
        signal: controller.signal,
      }
    );

    expect(result).toEqual({ status: 'refused', retryAfterSeconds: 5 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends the revocation request without an accept header', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    await revokeRuntimeDelegation(call(fetchImpl), {
      delegationId: '00000000-0000-0000-0000-000000000000',
      signal: new AbortController().signal,
    });

    const [target, init] = fetchImpl.mock.calls[0] ?? [];
    expect(target).toBe(`${UTS_ENDPOINTS.production.issuer}/internal/delegations/revoke`);
    const headers = new Headers(init?.headers);
    const [scheme, token] = (headers.get('authorization') ?? '').split(' ');
    expect(scheme).toBe('Bearer');
    expect(token).toBe('sts-token');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.has('accept')).toBe(false);
    expect(init?.redirect).toBe('manual');
  });

  it.each([400, 401, 429, 503])('cancels the response body on a %i refusal', async status => {
    const cancel = vi.fn(async () => {});
    const body = new ReadableStream<Uint8Array>({ cancel });
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(body, {
          status,
          headers: status === 429 ? { 'retry-after': '2' } : undefined,
        })
    );

    const result = await revokeRuntimeDelegation(call(fetchImpl), {
      delegationId: '00000000-0000-0000-0000-000000000000',
      signal: new AbortController().signal,
    });

    expect(result).toEqual(
      status === 429 ? { status: 'refused', retryAfterSeconds: 2 } : { status: 'refused' }
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe('renewRuntimeDelegation response-stream resilience', () => {
  it('maps an interrupted renewal body stream to invalid_response instead of throwing', async () => {
    const brokenBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('stream interrupted'));
      },
    });
    await expect(
      renewRuntimeDelegation(
        call(vi.fn<typeof fetch>(async () => new Response(brokenBody, { status: 200 }))),
        {
          delegationId: '00000000-0000-0000-0000-000000000000',
          signal: new AbortController().signal,
        }
      )
    ).resolves.toEqual({ status: 'refused', reason: 'invalid_response' });
  });

  it('maps an interrupted revocation body stream to a refusal instead of throwing', async () => {
    const brokenBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('stream interrupted'));
      },
    });
    await expect(
      revokeRuntimeDelegation(
        call(vi.fn<typeof fetch>(async () => new Response(brokenBody, { status: 500 }))),
        {
          delegationId: '00000000-0000-0000-0000-000000000000',
          signal: new AbortController().signal,
        }
      )
    ).resolves.toEqual({ status: 'refused' });
  });
});

describe('delegationCallerToken', () => {
  it('denies without a binding and never reaches the network', async () => {
    const token = delegationCallerToken(undefined, undefined, {
      key: 'synthetic-cloud-agent-next-test-broker-key',
      caller: 'cloud-agent-next',
      environment: 'production',
    });
    await expect(token(new AbortController().signal)).resolves.toEqual({ status: 'denied' });
  });
});

describe('runtimeDelegationCall', () => {
  it.each(['exchange', 'lifecycle'] as const)(
    'forwards waitUntil so a %s renewal returns the usable cached STS token immediately',
    async action => {
      vi.useFakeTimers();
      const start = Date.UTC(2026, 10, 26, 12, 0, 0);
      vi.setSystemTime(start);
      const renewal = Promise.withResolvers<void>();
      try {
        let calls = 0;
        const binding: MintBinding = {
          mintTokens: vi.fn<MintBinding['mintTokens']>(async request => {
            calls += 1;
            if (calls > 1) {
              await renewal.promise;
              return {
                status: 'ok' as const,
                tokens: request.tokens.map(({ audience, scope }) => ({
                  status: 'issued' as const,
                  audience,
                  scope,
                  token: `${scope}:renewed`,
                  jti: `jti-${scope}:renewed`,
                  expiresAt: Math.floor(Date.now() / 1000) + 300,
                })),
              };
            }
            return {
              status: 'ok' as const,
              tokens: request.tokens.map(({ audience, scope }) => ({
                status: 'issued' as const,
                audience,
                scope,
                token: `${scope}:first`,
                jti: `jti-${scope}`,
                expiresAt: Math.floor(Date.now() / 1000) + 300,
              })),
            };
          }),
        };
        const waitUntil = vi.fn((promise: Promise<unknown>) => {
          void promise.catch(() => {});
        });
        const env = {
          ENVIRONMENT: 'production',
          STS: binding,
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
        };
        const call = runtimeDelegationCall(env, action, waitUntil);
        const signal = new AbortController().signal;

        const first = call.callerToken(signal);
        await vi.advanceTimersByTimeAsync(20);
        const minted = await first;
        expect(minted.status).toBe('ok');
        const token = minted.status === 'ok' ? minted.token : '';
        expect(waitUntil).toHaveBeenCalledTimes(1);
        waitUntil.mockClear();

        await vi.advanceTimersByTimeAsync(241_000);
        let settled = false;
        const renewalRead = call.callerToken(signal).then(answer => {
          settled = true;
          return answer;
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(true);
        await expect(renewalRead).resolves.toEqual({ status: 'ok', token });
        expect(waitUntil).toHaveBeenCalledTimes(1);
      } finally {
        renewal.resolve();
        await vi.advanceTimersByTimeAsync(20);
        vi.useRealTimers();
      }
    }
  );
});

describe('delegation cleanup with stalled body cancellation', () => {
  it('does not block exchange on a discarded oversized declared body whose cancellation stays pending', async () => {
    const cancellation = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cancellation.promise);
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      controller.abort();
      return new Response(new ReadableStream<Uint8Array>({ cancel }), {
        status: 200,
        headers: { 'content-length': String(16_384 + 1) },
      });
    });

    try {
      const result = await settleBefore(
        createRuntimeDelegation(call(fetchImpl), {
          subjectToken: 'grant',
          deadlineSeconds: 1_800_000_000,
          signal: controller.signal,
        }),
        250
      );

      expect(result).toEqual({ status: 'refused', reason: 'invalid_response' });
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      cancellation.resolve();
    }

    await expect(
      createRuntimeDelegation(call(vi.fn<typeof fetch>(async () => jsonResponse(issued))), {
        subjectToken: 'grant',
        deadlineSeconds: 1_800_000_000,
        signal: new AbortController().signal,
      })
    ).resolves.toMatchObject({ status: 'issued' });
  });

  it('releases the reader lock and returns promptly when an over-limit renewal stream cancellation stays pending', async () => {
    const cancellation = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cancellation.promise);
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new Uint8Array(16_384 + 1));
      },
      cancel,
    });
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      controller.abort();
      return new Response(stream, { status: 200 });
    });

    try {
      const result = await settleBefore(
        renewRuntimeDelegation(call(fetchImpl), {
          delegationId: '00000000-0000-0000-0000-000000000000',
          signal: controller.signal,
        }),
        250
      );

      expect(result).toEqual({ status: 'refused', reason: 'invalid_response' });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(stream.locked).toBe(false);
    } finally {
      cancellation.resolve();
    }

    await expect(
      renewRuntimeDelegation(
        call(
          vi.fn<typeof fetch>(async () => jsonResponse({ ...issued, delegation_id: undefined }))
        ),
        {
          delegationId: '00000000-0000-0000-0000-000000000000',
          signal: new AbortController().signal,
        }
      )
    ).resolves.toMatchObject({ status: 'issued' });
  });

  it.each([429, 502])(
    'returns the %i revocation refusal while cancellation of its discarded body stays pending',
    async status => {
      const cancellation = Promise.withResolvers<void>();
      const cancel = vi.fn(() => cancellation.promise);
      const controller = new AbortController();
      const fetchImpl = vi.fn<typeof fetch>(async () => {
        controller.abort();
        return new Response(new ReadableStream<Uint8Array>({ cancel }), {
          status,
          headers: status === 429 ? { 'retry-after': '2' } : undefined,
        });
      });

      try {
        const result = await settleBefore(
          revokeRuntimeDelegation(call(fetchImpl), {
            delegationId: '00000000-0000-0000-0000-000000000000',
            signal: controller.signal,
          }),
          250
        );

        expect(result).toEqual(
          status === 429 ? { status: 'refused', retryAfterSeconds: 2 } : { status: 'refused' }
        );
        expect(cancel).toHaveBeenCalledTimes(1);
      } finally {
        cancellation.resolve();
      }

      await expect(
        revokeRuntimeDelegation(
          call(vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))),
          {
            delegationId: '00000000-0000-0000-0000-000000000000',
            signal: new AbortController().signal,
          }
        )
      ).resolves.toEqual({ status: 'revoked' });
    }
  );

  it('handles a cancellation promise that rejects after the refusal has already returned', async () => {
    const cancellation = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cancellation.promise);
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      controller.abort();
      return new Response(new ReadableStream<Uint8Array>({ cancel }), { status: 502 });
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const result = await settleBefore(
        revokeRuntimeDelegation(call(fetchImpl), {
          delegationId: '00000000-0000-0000-0000-000000000000',
          signal: controller.signal,
        }),
        250
      );
      expect(result).toEqual({ status: 'refused' });

      cancellation.reject(new Error('late cancellation rejection'));
      await Promise.resolve();
      await Promise.resolve();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      cancellation.resolve();
      process.off('unhandledRejection', unhandled);
    }
  });
});
