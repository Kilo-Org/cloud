import { createExecutionContext } from 'cloudflare:test';
import type { MintResult } from '@kilocode/sts-contracts';
import {
  UTS_SIGN_IN_CREATE_SCOPE,
  UTS_SIGN_IN_LINK_PATH,
  UTS_SIGN_IN_LINK_SCOPE,
  UTS_SIGN_IN_RESOLVE_SCOPE,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/env';
import {
  signInLinker as createSignInLinker,
  signInResolver as createSignInResolver,
  signUpCreator as createSignUpCreator,
} from '../../src/signin/lazy-import';
import { config } from '../runtime/test-env';

/**
 * The lazy import's one call to the Web app: each failure logs one line with the step, the status
 * or a fixed error category and the elapsed time, and never the token, the sign-in input or an
 * error's message.
 */

type StsBinding = NonNullable<Env['STS']>;

type SignInResolverArgs = Parameters<typeof createSignInResolver>;
function signInResolver(
  binding: SignInResolverArgs[0],
  config: SignInResolverArgs[1],
  ctx: SignInResolverArgs[2]
) {
  return createSignInResolver(binding, config, ctx, {
    key: 'synthetic-uts-signin-test-broker-key',
    caller: 'uts',
    environment: config.environment,
  });
}

/** An STS binding that mints `answer`; its bundle is never read here. */
function sts(answer: MintResult): StsBinding {
  return {
    getBundle: async () => ({ status: 'denied', reason: 'unknown_workload' }),
    mintTokens: async () => answer,
  };
}

/** A token that lives an hour: the client serves it and asks for no renewal. */
const futureSeconds = () => Math.floor(Date.now() / 1000) + 3_600;

const issued = (token: string, expiresAt: number): MintResult => ({
  status: 'ok',
  tokens: [
    {
      status: 'issued',
      audience: 'web',
      scope: UTS_SIGN_IN_RESOLVE_SCOPE,
      token,
      jti: 'jti-lazy-import',
      expiresAt,
    },
  ],
});

const input = { provider: 'google' as const, subject: 'provider-subject-1' };

type Recorded = {
  url: string;
  authorization: string | null;
  capabilities: string | null;
  client: string | null;
  observedAt: string | null;
};

/** Answers `fetch` with `answer` and records the one request. */
function standIn(answer: () => Promise<Response> | Response): Recorded[] {
  const calls: Recorded[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: url instanceof Request ? url.url : String(url),
      authorization: headers.get('authorization'),
      capabilities: headers.get('x-uts-resolve-capabilities'),
      client: headers.get('x-uts-provider-client'),
      observedAt: headers.get('x-uts-provider-observed-at'),
    });
    return await answer();
  });
  return calls;
}

function logged(errors: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return errors.mock.calls.map(([line]) => JSON.parse(String(line)));
}

/** `Date.now` answers `startedAt` first, then `startedAt + elapsedMs` for the line. */
function clockAt(startedAt: number, elapsedMs: number): void {
  vi.spyOn(Date, 'now')
    .mockReturnValueOnce(startedAt)
    .mockReturnValue(startedAt + elapsedMs);
}

afterEach(() => vi.restoreAllMocks());

it('sends bound recovery beside the OAuth body and preserves Web’s explicit acknowledgement', async () => {
  const accountId = 'original-account';
  const email = 'person+tag@example.com';
  const observedAt = new Date().toISOString();
  const request = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ outcome: 'ready', accountId, mailboxRecovery: true }));
  const resolve = signInResolver(
    sts(issued('fixture-token', futureSeconds())),
    config,
    createExecutionContext()
  );
  expect(await resolve(input, { observedAt, mailboxRecovery: { accountId, email } })).toEqual({
    outcome: 'ready',
    accountId,
    mailboxRecovery: true,
  });
  const [, init] = request.mock.calls[0];
  const headers = new Headers(init?.headers);
  expect(headers.get('x-uts-resolve-capabilities')).toBe(
    'mailbox_unverified,bound_mailbox_recovery_v1'
  );
  expect(headers.get('x-uts-provider-observed-at')).toBe(observedAt);
  expect(
    JSON.parse(
      Buffer.from(headers.get('x-uts-mailbox-recovery') ?? '', 'base64url').toString('utf8')
    )
  ).toEqual({ accountId, email });
  expect(init?.body).toBe(JSON.stringify(input));
});

it('names the step-up capability only for a caller that renders the providers Web names', async () => {
  const providers = ['linkedin'];
  const calls = standIn(() =>
    Response.json({ outcome: 'mailbox_step_up', accountId: 'original-account', providers })
  );
  const resolve = signInResolver(
    sts(issued('fixture-token', futureSeconds())),
    config,
    createExecutionContext()
  );
  const email = { provider: 'email' as const, subject: 'person@example.com' };
  expect(await resolve(email, { oauthStepUp: true })).toEqual({
    outcome: 'mailbox_step_up',
    accountId: 'original-account',
    providers,
  });
  await resolve(input, { mailboxRecovery: 'offer', oauthStepUp: true });
  await resolve(input, { mailboxRecovery: 'offer' });
  await resolve(email);
  expect(calls.map(call => call.capabilities)).toEqual([
    'mailbox_unverified,oauth_step_up_v1',
    'mailbox_unverified,bound_mailbox_recovery_v1,oauth_step_up_v1',
    'mailbox_unverified,bound_mailbox_recovery_v1',
    'mailbox_unverified',
  ]);
});

describe('lazy import failures', () => {
  it('logs a missing binding without calling Web', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetches = standIn(() => Response.json({ outcome: 'missing' }));
    const proof = vi.fn(() => {
      throw new Error('proof is required only with a broker binding');
    });
    const resolve = createSignInResolver(undefined, config, createExecutionContext(), proof);
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    expect(proof).not.toHaveBeenCalled();
    expect(fetches).toEqual([]);
    const [line] = logged(errors);
    expect(line).toMatchObject({
      event: 'uts.signin.lazy_import_failed',
      stage: 'unavailable',
      reason: 'no_binding',
    });
  });

  it('answers retry for an oversized Web body instead of holding it whole', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    standIn(
      () =>
        new Response(JSON.stringify({ outcome: 'missing', pad: 'x'.repeat(70_000) }), {
          status: 200,
        })
    );
    const resolve = signInResolver(
      sts(issued('tok-oversized', futureSeconds())),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    const [line] = logged(errors);
    expect(line).toMatchObject({
      event: 'uts.signin.lazy_import_failed',
      stage: 'response',
      reason: 'invalid',
    });
  });

  it('logs an STS token that cannot be minted', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetches = standIn(() => Response.json({ outcome: 'missing' }));
    const resolve = signInResolver(
      sts({ status: 'unavailable', retryAfterSeconds: 30 }),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    expect(fetches).toEqual([]);
    const [line] = logged(errors);
    expect(line).toMatchObject({ stage: 'token', reason: 'token_unavailable' });
  });

  it('logs a non-2xx answer with its status and the elapsed time', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetches = standIn(() => Response.json({ error: 'unavailable' }, { status: 502 }));
    const expiresAt = futureSeconds();
    clockAt(1_000_000, 340);
    const resolve = signInResolver(
      sts(issued('sts-token-value', expiresAt)),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    expect(fetches).toEqual([
      {
        url: 'http://localhost:3000/api/internal/uts/sign-in/resolve',
        authorization: 'Bearer sts-token-value',
        capabilities: 'mailbox_unverified',
        client: null,
        observedAt: null,
      },
    ]);
    const [line] = logged(errors);
    expect(line).toEqual({
      event: 'uts.signin.lazy_import_failed',
      stage: 'http',
      reason: 'not_ok',
      status: 502,
      elapsedMs: 340,
    });
    expect(JSON.stringify(line)).not.toContain('sts-token-value');
  });

  it('logs a timed-out request as a category, never its message', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    standIn(() => {
      throw Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
      });
    });
    const expiresAt = futureSeconds();
    clockAt(1_000_000, 8_000);
    const resolve = signInResolver(
      sts(issued('sts-token-value', expiresAt)),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    const [line] = logged(errors);
    expect(line).toEqual({
      event: 'uts.signin.lazy_import_failed',
      stage: 'request',
      reason: 'failed',
      elapsedMs: 8_000,
      error: 'timeout',
    });
  });

  it('logs an aborted body read as a timeout', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    standIn(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(
                Object.assign(new Error('The operation was aborted due to timeout'), {
                  name: 'TimeoutError',
                })
              );
            },
          })
        )
    );
    const expiresAt = futureSeconds();
    clockAt(1_000_000, 7_500);
    const resolve = signInResolver(
      sts(issued('sts-token-value', expiresAt)),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    const [line] = logged(errors);
    expect(line).toEqual({
      event: 'uts.signin.lazy_import_failed',
      stage: 'request',
      reason: 'body',
      elapsedMs: 7_500,
      error: 'timeout',
    });
  });

  it('logs another failed request as the network category', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    standIn(() => {
      throw new TypeError('no route to someone@example.test');
    });
    const expiresAt = futureSeconds();
    clockAt(1_000_000, 120);
    const resolve = signInResolver(
      sts(issued('sts-token-value', expiresAt)),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    const [line] = logged(errors);
    expect(line).toEqual({
      event: 'uts.signin.lazy_import_failed',
      stage: 'request',
      reason: 'failed',
      elapsedMs: 120,
      error: 'network',
    });
    expect(JSON.stringify(line)).not.toContain('someone@example.test');
  });

  it('logs a body that is not JSON, without quoting it', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    standIn(() => new Response('someone@example.test is not a resolve answer'));
    const expiresAt = futureSeconds();
    clockAt(1_000_000, 90);
    const resolve = signInResolver(
      sts(issued('sts-token-value', expiresAt)),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    const [line] = logged(errors);
    expect(line).toEqual({
      event: 'uts.signin.lazy_import_failed',
      stage: 'response',
      reason: 'invalid',
      elapsedMs: 90,
      error: 'invalid_json',
    });
    expect(JSON.stringify(line)).not.toContain('someone@example.test');
  });

  it('logs a JSON body that is not a resolve answer', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    standIn(() => Response.json({ outcome: 'ready' }));
    const expiresAt = futureSeconds();
    clockAt(1_000_000, 75);
    const resolve = signInResolver(
      sts(issued('sts-token-value', expiresAt)),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    const [line] = logged(errors);
    expect(line).toEqual({
      event: 'uts.signin.lazy_import_failed',
      stage: 'response',
      reason: 'invalid',
      elapsedMs: 75,
      error: 'invalid_schema',
    });
  });

  it('logs a resolve that answered retry, and answers it as it is', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    standIn(() => Response.json({ outcome: 'retry' }));
    const resolve = signInResolver(
      sts(issued('sts-token-value', futureSeconds())),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    const [line] = logged(errors);
    expect(line).toMatchObject({ stage: 'outcome', reason: 'retry' });
  });

  it('answers a resolve outcome without a line and never logs an input', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    standIn(() => Response.json({ outcome: 'missing' }));
    const resolve = signInResolver(
      sts(issued('sts-token-value', futureSeconds())),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'missing' });
    expect(errors.mock.calls).toEqual([]);
  });

  it('names the answers it understands and the client it authenticated with', async () => {
    const fetches = standIn(() => Response.json({ outcome: 'missing' }));
    const resolve = signInResolver(
      sts(issued('sts-token-value', futureSeconds())),
      config,
      createExecutionContext()
    );
    const observedAt = new Date(Date.now() - 5_000).toISOString();
    expect(await resolve(input, { providerClientId: 'client-fixture', observedAt })).toEqual({
      outcome: 'missing',
    });
    expect(fetches).toEqual([
      expect.objectContaining({
        capabilities: 'mailbox_unverified',
        client: 'client-fixture',
        observedAt,
      }),
    ]);
  });

  it('answers the mailbox step a Web deploy can add, and every older outcome, as they are', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const answers = [
      { outcome: 'mailbox_unverified' },
      { outcome: 'email_in_use' },
      { outcome: 'refused' },
      { outcome: 'sso_required' },
      { outcome: 'missing' },
      { outcome: 'ready', accountId: 'account-fixture' },
    ] as const;
    for (const answer of answers) {
      standIn(() => Response.json(answer));
      const resolve = signInResolver(
        sts(issued('sts-token-value', futureSeconds())),
        config,
        createExecutionContext()
      );
      expect(await resolve(input)).toEqual(answer);
    }
    expect(errors.mock.calls).toEqual([]);
  });
});

describe('signInLinker', () => {
  const linkInput = {
    accountId: 'web-account-1',
    provider: 'github' as const,
    subject: 'github-subject-1',
    email: 'person@example.com',
    emailVerified: true,
    clientId: 'github-client',
    observedAt: new Date().toISOString(),
  };
  const linker = () =>
    createSignInLinker(
      sts({
        status: 'ok',
        tokens: [
          {
            status: 'issued',
            audience: 'web',
            scope: UTS_SIGN_IN_LINK_SCOPE,
            token: 'sts-link-token',
            jti: 'jti-link',
            expiresAt: futureSeconds(),
          },
        ],
      }),
      config,
      createExecutionContext(),
      {
        key: 'synthetic-uts-signin-test-broker-key',
        caller: 'uts',
        environment: config.environment,
      }
    );

  it('posts the exact link request to Web’s link route and hands back each answer', async () => {
    const answers = [
      { outcome: 'linked' },
      { outcome: 'method_in_use' },
      { outcome: 'provider_already_linked' },
      { outcome: 'sso_required' },
      { outcome: 'refused', reason: 'account_blocked' },
    ] as const;
    for (const answer of answers) {
      const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(answer));
      expect(await linker()(linkInput)).toEqual(answer);
      const [url, init] = request.mock.calls[0];
      expect(String(url instanceof Request ? url.url : url)).toContain(UTS_SIGN_IN_LINK_PATH);
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sts-link-token');
      expect(init?.body).toBe(JSON.stringify(linkInput));
      vi.restoreAllMocks();
    }
  });

  it.each([
    ['a 503 retry answer', () => Response.json({ outcome: 'retry' }, { status: 503 })],
    ['a 200 retry answer', () => Response.json({ outcome: 'retry' })],
    ['an unknown outcome', () => Response.json({ outcome: 'ready', accountId: 'x' })],
    ['a body that is not JSON', () => new Response('<html>', { status: 200 })],
  ])('answers retry and logs one line without the input for %s', async (_name, answer) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    standIn(answer);
    expect(await linker()(linkInput)).toEqual({ outcome: 'retry' });
    const lines = logged(errors);
    expect(lines).toEqual([expect.objectContaining({ event: 'uts.signin.link_failed' })]);
    expect(JSON.stringify(lines)).not.toContain(linkInput.subject);
    expect(JSON.stringify(lines)).not.toContain(linkInput.email);
  });
});

describe('signUpCreator', () => {
  const creator = () =>
    createSignUpCreator(
      sts({
        status: 'ok',
        tokens: [
          {
            status: 'issued',
            audience: 'web',
            scope: UTS_SIGN_IN_CREATE_SCOPE,
            token: 'sts-create-token',
            jti: 'jti-create',
            expiresAt: futureSeconds(),
          },
        ],
      }),
      config,
      createExecutionContext(),
      {
        key: 'synthetic-uts-signin-test-broker-key',
        caller: 'uts',
        environment: config.environment,
      }
    );

  it('answers retry and logs the status when canceling a refused response body rejects', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    standIn(
      () =>
        new Response(
          new ReadableStream({
            cancel: () => Promise.reject(new Error('cancel failed')),
          }),
          { status: 503 }
        )
    );
    expect(
      await creator()({
        provider: 'google',
        subject: 'provider-subject-1',
        email: 'person@example.com',
        emailVerified: true,
        admissionId: '00000000-0000-4000-8000-000000000001',
        clientId: 'google-client',
        clientIp: '192.0.2.1',
      })
    ).toEqual({ outcome: 'retry' });
    const lines = logged(errors);
    expect(lines).toEqual([
      expect.objectContaining({
        event: 'uts.signin.create_failed',
        stage: 'http',
        reason: 'status_503',
      }),
    ]);
    expect(JSON.stringify(lines)).not.toContain('provider-subject-1');
  });
});
