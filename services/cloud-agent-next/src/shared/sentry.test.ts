import { describe, expect, it, vi } from 'vitest';
import type { ErrorEvent } from '@sentry/core';
import { TRPCError } from '@trpc/server';
import { TRPC_ERROR_CODES_BY_KEY } from '@trpc/server/unstable-core-do-not-import';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import {
  confirmedTransientCloudflareErrorKind,
  getSentryConfig,
  sanitizeSentryEvent,
} from './sentry.js';

describe('Cloud Agent Sentry configuration', () => {
  it('is disabled without a valid trusted HTTPS DSN', () => {
    for (const dsn of [
      undefined,
      '',
      'not-a-url',
      'http://public@o1.ingest.sentry.io/42',
      'https://o1.ingest.sentry.io/42',
      'https://public:secret@o1.ingest.sentry.io/42',
      'https://public@o1.ingest.sentry.io:444/42',
      'https://public@o1.ingest.sentry.io/42?secret=value',
      'https://public@o1.ingest.sentry.io/42#fragment',
      'https://public@o1.ingest.sentry.io/private/path',
    ]) {
      expect(getSentryConfig({ CLOUD_AGENT_SENTRY_DSN: dsn })).toBeUndefined();
    }
  });

  it('normalizes trusted configuration without accepting extra environment values', () => {
    expect(
      getSentryConfig({
        CLOUD_AGENT_SENTRY_DSN: 'https://public@o1.ingest.sentry.io/42',
        CLOUD_AGENT_SENTRY_ENVIRONMENT: 'staging',
      })
    ).toEqual({ dsn: 'https://public@o1.ingest.sentry.io/42', environment: 'staging' });
    expect(
      getSentryConfig({ CLOUD_AGENT_SENTRY_DSN: 'https://public@o1.ingest.sentry.io/42' })
    ).toEqual({ dsn: 'https://public@o1.ingest.sentry.io/42', environment: 'production' });
  });

  it('disables invalid environments and warns once per variable without logging values', async () => {
    vi.resetModules();
    const { getSentryConfig } = await import('./sentry.js');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(getSentryConfig({})).toBeUndefined();
      expect(warning).not.toHaveBeenCalled();
      for (const environment of ['private staging', 'private.staging', 'x'.repeat(33)]) {
        expect(
          getSentryConfig({
            CLOUD_AGENT_SENTRY_DSN: 'https://public@o1.ingest.sentry.io/42',
            CLOUD_AGENT_SENTRY_ENVIRONMENT: environment,
          })
        ).toBeUndefined();
      }
      for (const dsn of ['private-invalid-dsn', 'https://public:private@o1.ingest.sentry.io/42']) {
        expect(getSentryConfig({ CLOUD_AGENT_SENTRY_DSN: dsn })).toBeUndefined();
      }
      expect(warning.mock.calls).toEqual([
        ['Cloud Agent Sentry reporting disabled: invalid CLOUD_AGENT_SENTRY_ENVIRONMENT'],
        ['Cloud Agent Sentry reporting disabled: invalid CLOUD_AGENT_SENTRY_DSN'],
      ]);
      expect(
        getSentryConfig({
          CLOUD_AGENT_SENTRY_DSN: 'https://public@o1.ingest.sentry.io/42',
          CLOUD_AGENT_SENTRY_ENVIRONMENT: 'staging',
        })?.environment
      ).toBe('staging');
    } finally {
      warning.mockRestore();
    }
  });
});

describe('Cloud Agent Sentry privacy', () => {
  it('keeps safe local paths and valid credential-free absolute frame URLs', () => {
    const filenames = [
      '/usr/local/bin/kilocode-control-plane-wrapper.js',
      '/index.js',
      './dist/app.js',
      '../src/app.ts',
      'src/@kilo/app.ts',
      'C:/runtime/app.js',
      'node:internal/process/task_queues',
      'https://frames.invalid/app.js',
      'http://frames.invalid:8080/app.js',
      'file:///usr/local/bin/app.js',
      'webpack://runtime/src/app.js',
      'a'.repeat(256),
    ];
    const sanitized = sanitizeSentryEvent({
      type: undefined,
      exception: {
        values: [{ stacktrace: { frames: filenames.map(filename => ({ filename })) } }],
      },
    });
    expect(
      sanitized?.exception?.values?.[0]?.stacktrace?.frames?.map(frame => frame.filename)
    ).toEqual(filenames);
  });

  it('rejects unsafe frame URLs including protocol-relative credentials without retaining userinfo', () => {
    const credentialedUrl = new URL('https://frames.invalid/app.js');
    credentialedUrl.username = 'synthetic-user';
    credentialedUrl.password = 'synthetic-password';
    const usernameOnlyUrl = new URL('https://frames.invalid/app.js');
    usernameOnlyUrl.username = 'synthetic-user';
    const filenames = [
      credentialedUrl.href,
      credentialedUrl.href.replace('://', ':'),
      credentialedUrl.href.replace('://', ':/'),
      credentialedUrl.href.replace('https:', ''),
      `/${credentialedUrl.href}`,
      `/${credentialedUrl.href.replace('://', ':/')}`,
      `/${usernameOnlyUrl.href}`,
      '/webpack://synthetic-user:synthetic-password@frames.invalid/app.js',
      usernameOnlyUrl.href,
      usernameOnlyUrl.href.replace('://', ':'),
      usernameOnlyUrl.href.replace('://', ':/'),
      usernameOnlyUrl.href.replace('https:', ''),
      '//frames.invalid/app.js',
      '//frames.invalid',
      'https://',
      '/app.js?token=synthetic-token',
      '/app.js#synthetic-fragment',
      'https://frames.invalid/app.js?token=synthetic-token',
      'https://frames.invalid/app.js#synthetic-fragment',
      '//frames.invalid/app.js?token=synthetic-token',
      '//frames.invalid/app.js#synthetic-fragment',
      'https://synthetic-user%40frames.invalid/app.js',
      'webpack:synthetic-user:synthetic-password@frames.invalid/app.js',
      'webpack:synthetic-user@frames.invalid/app.js',
      'webpack:/synthetic-user:synthetic-password@frames.invalid/app.js',
      'webpack:///synthetic-user:synthetic-password@frames.invalid/app.js',
      'app with spaces.js',
      'a'.repeat(257),
    ];
    const sanitized = sanitizeSentryEvent({
      type: undefined,
      exception: {
        values: [{ stacktrace: { frames: filenames.map(filename => ({ filename })) } }],
      },
    });
    const frames = sanitized?.exception?.values?.[0]?.stacktrace?.frames;
    expect(frames).toHaveLength(filenames.length);
    expect(frames?.every(frame => frame.filename === undefined)).toBe(true);
    expect(JSON.stringify(sanitized).includes('synthetic-')).toBe(false);
  });

  it('keeps exception stacks and correlation IDs without customer content', () => {
    const frameUrl = new URL('https://host/file.js');
    frameUrl.username = 'user';
    frameUrl.password = 'private-password';
    const event: ErrorEvent = {
      type: undefined,
      event_id: 'event-id',
      release: 'worker-version',
      environment: 'test',
      message: 'private-message',
      request: {
        url: 'https://worker.example/stream?ticket=private-ticket',
        data: { prompt: 'private-prompt' },
        headers: { Authorization: 'private-token', Cookie: 'private-cookie' },
      },
      user: {
        id: 'private-sdk-id',
        email: 'private-email',
        username: 'private-username',
        ip_address: 'private-ip',
        token: 'private-token',
      },
      extra: { code: 'private-code', env: { API_KEY: 'private-key' } },
      breadcrumbs: [{ message: 'private-log' }],
      tags: { user: 'private-user', orgId: 'private-org', authorization: 'private-token' },
      contexts: {
        cloud_agent: {
          component: 'worker',
          operation: 'send',
          sessionId: 'workspace_one',
          sandboxId: 'sandbox_one',
          messageId: 'message_one',
          prompt: 'private-context',
        },
        runtime: { command: 'private-command' },
      },
      exception: {
        values: [
          {
            type: 'TypeError',
            value: 'private-exception-message',
            stacktrace: {
              frames: [
                {
                  filename: '/usr/local/bin/kilocode-wrapper.js',
                  function: 'handleMessage',
                  lineno: 11,
                  colno: 22,
                  in_app: true,
                  pre_context: ['private-code'],
                  context_line: 'private-code',
                  post_context: ['private-code'],
                  vars: { token: 'private-variable' },
                },
                { filename: frameUrl.toString() },
              ],
            },
          },
        ],
      },
    };
    const sanitized = sanitizeSentryEvent(event);
    expect(JSON.stringify(sanitized)).not.toContain('private-');
    expect(sanitized).not.toHaveProperty('user');
    expect(sanitized?.tags).toEqual({
      component: 'worker',
      operation: 'send',
      sessionId: 'workspace_one',
      sandboxId: 'sandbox_one',
    });
    expect(sanitized?.exception?.values?.[0]?.stacktrace?.frames?.[0]).toEqual({
      filename: '/usr/local/bin/kilocode-wrapper.js',
      function: 'handleMessage',
      lineno: 11,
      colno: 22,
      in_app: true,
    });
    expect(sanitized?.exception?.values?.[0]?.stacktrace?.frames?.[1]).toEqual({});
    expect(sanitized?.contexts).toEqual({
      cloud_agent: {
        component: 'worker',
        operation: 'send',
        sessionId: 'workspace_one',
        sandboxId: 'sandbox_one',
        messageId: 'message_one',
      },
    });
    expect(sanitized?.event_id).toBe('event-id');
    expect(sanitized?.release).toBe('worker-version');
    expect(event.exception?.values?.[0]?.value).toBe('private-exception-message');
  });

  it('drops plain log events and normalizes untrusted exception types', () => {
    expect(sanitizeSentryEvent({ type: undefined, message: 'a log' })).toBeNull();
    expect(
      sanitizeSentryEvent({
        type: undefined,
        exception: { values: [{ type: 'private-type', value: 'private-value' }] },
      })?.exception?.values?.[0]?.type
    ).toBe('Error');
  });

  it('drops malformed identity even when passed through the trusted identity fields', () => {
    const sanitized = sanitizeSentryEvent(
      { type: undefined, exception: { values: [{}] } },
      { userId: 'private@example.test', orgId: 'private prompt\nprivate token' }
    );
    expect(sanitized).not.toHaveProperty('user');
    expect(sanitized?.tags).not.toHaveProperty('orgId');
    expect(JSON.stringify(sanitized)).not.toContain('private');
  });
});

const DEBUG_ID = '2f361bcc-1d43-4fa2-b8d4-c6db9a131c85';

function eventWithContext(
  cloudAgent: Record<string, unknown>,
  type = 'TypeError',
  value = 'private-exception-message'
): ErrorEvent {
  return {
    type: undefined,
    contexts: { cloud_agent: cloudAgent },
    exception: { values: [{ type, value }] },
  };
}

/** Mirrors pg-protocol: the wire label is set as an own `name`. */
class DatabaseError extends Error {
  readonly code: unknown;

  constructor(code: unknown) {
    super('private-database-message');
    this.name = 'error';
    this.code = code;
  }
}

function namedError(name: string, cause?: unknown): Error {
  const error = new Error('private-message');
  error.name = name;
  if (cause !== undefined) error.cause = cause;
  return error;
}

describe('Cloud Agent Sentry source-map metadata', () => {
  it('keeps the frame path and image identity the symbolication lookup matches', () => {
    const sanitized = sanitizeSentryEvent({
      type: undefined,
      exception: {
        values: [
          {
            stacktrace: {
              frames: [
                {
                  filename: 'index.js',
                  abs_path: '/index.js',
                  lineno: 3,
                  colno: 7,
                  pre_context: ['private-code'],
                  context_line: 'private-code',
                  vars: { token: 'private-token' },
                },
              ],
            },
          },
        ],
      },
      debug_meta: {
        images: [
          { type: 'sourcemap', code_file: '/index.js', debug_id: DEBUG_ID },
          { type: 'sourcemap', code_file: '/index.js', debug_id: 'private-not-a-debug-id' },
          {
            type: 'sourcemap',
            code_file: 'https://synthetic-user:synthetic-password@frames.invalid/app.js',
            debug_id: DEBUG_ID,
          },
          {
            type: 'wasm',
            code_file: '/index.wasm',
            debug_id: '3f361bcc-1d43-4fa2-b8d4-c6db9a131c85',
            code_id: 'private-code-id',
          },
        ],
      },
    });
    expect(sanitized?.debug_meta).toEqual({
      images: [{ type: 'sourcemap', code_file: '/index.js', debug_id: DEBUG_ID }],
    });
    expect(sanitized?.exception?.values?.[0]?.stacktrace?.frames?.[0]).toEqual({
      filename: 'index.js',
      abs_path: '/index.js',
      lineno: 3,
      colno: 7,
    });
    expect(JSON.stringify(sanitized)).not.toContain('synthetic-');
    expect(JSON.stringify(sanitized)).not.toContain('private-');
  });

  it.each([
    'https://synthetic-user:synthetic-credential@frames.invalid/app.js',
    '/https://synthetic-user:synthetic-credential@frames.invalid/app.js',
    '//frames.invalid/app.js',
    '/source with spaces.js',
    `/${'x'.repeat(256)}`,
  ])('omits an unsafe frame abs_path (%s)', absPath => {
    const sanitized = sanitizeSentryEvent({
      type: undefined,
      exception: {
        values: [{ stacktrace: { frames: [{ filename: 'index.js', abs_path: absPath }] } }],
      },
    });
    expect(sanitized?.exception?.values?.[0]?.stacktrace?.frames).toEqual([
      { filename: 'index.js' },
    ]);
    expect(JSON.stringify(sanitized)).not.toContain(absPath);
  });
});

describe('Cloud Agent Sentry error facts', () => {
  it('reports the class, cause chain, tRPC code, and SQLSTATE with the fingerprint', () => {
    const drizzle = new DrizzleQueryError(
      'private-query',
      ['private-param'],
      new DatabaseError('23505')
    );
    const sanitized = sanitizeSentryEvent(
      eventWithContext({ component: 'worker' }),
      {},
      {
        exception: drizzle,
      }
    );
    // pg-protocol sets the wire label `error` as an own `name`, so the
    // constructor name carries the class.
    expect(sanitized?.contexts?.cloud_agent).toEqual({
      component: 'worker',
      errorClass: 'DrizzleQueryError',
      causeClasses: 'DatabaseError',
      sqlState: '23505',
    });
    expect(sanitized?.tags).toEqual({
      component: 'worker',
      errorClass: 'DrizzleQueryError',
      causeClasses: 'DatabaseError',
      sqlState: '23505',
    });
    expect(sanitized?.fingerprint).toEqual(['pg', '23505', 'unknown']);
    expect(JSON.stringify(sanitized)).not.toContain('private-');
  });

  it('uses the own class name, the constructor name, and Error for an invalid class', () => {
    const context = { component: 'worker' };
    const minified = namedError('CloudAgentFixtureError');
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: minified })?.tags
    ).toMatchObject({ errorClass: 'CloudAgentFixtureError' });
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: new TypeError('x') })?.tags
    ).toMatchObject({ errorClass: 'TypeError' });
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: namedError('not a name!') })
        ?.tags
    ).toMatchObject({ errorClass: 'Error' });
    // The Pg wire label is the only own name that defers to the constructor.
    expect(
      sanitizeSentryEvent(
        eventWithContext(context),
        {},
        {
          exception: Object.assign(new Error('x'), { name: 'error' }),
        }
      )?.tags
    ).toMatchObject({ errorClass: 'error' });
  });

  it.each([
    ['A'.repeat(64), 'A'.repeat(64)],
    ['A'.repeat(65), 'Error'],
  ])('enforces the class-name length limit for %s', (name, expected) => {
    const sanitized = sanitizeSentryEvent(
      eventWithContext({}),
      {},
      {
        exception: namedError(name),
      }
    );

    expect(sanitized?.tags?.errorClass).toBe(expected);
  });

  it('walks at most three cause levels and stops on a cycle', () => {
    const deep = namedError(
      'Level0',
      namedError('Level1', namedError('Level2', namedError('Level3', namedError('Level4'))))
    );
    const context = { component: 'worker' };
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: deep })?.contexts?.cloud_agent
    ).toMatchObject({ errorClass: 'Level0', causeClasses: 'Level1,Level2,Level3' });

    const first = namedError('CycleFirst');
    const second = namedError('CycleSecond', first);
    first.cause = second;
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: first })?.contexts
        ?.cloud_agent
    ).toMatchObject({ errorClass: 'CycleFirst', causeClasses: 'CycleSecond' });
  });

  it('accepts a tRPC code only from a TRPCError and a SQLSTATE only from Pg', () => {
    const context = { component: 'worker' };
    const trpc = new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'private-trpc-message' });
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: trpc })?.contexts?.cloud_agent
    ).toMatchObject({ errorClass: 'TRPCError', trpcCode: 'INTERNAL_SERVER_ERROR' });

    const unknownCode = Object.assign(new Error('private-message'), {
      name: 'TRPCError',
      code: 'NOT_A_TRPC_CODE',
    });
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: unknownCode })?.contexts
        ?.cloud_agent
    ).not.toHaveProperty('trpcCode');

    const wrapped = new DrizzleQueryError('private-query', ['private-param'], trpc);
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: wrapped })?.contexts
        ?.cloud_agent
    ).toMatchObject({
      errorClass: 'DrizzleQueryError',
      causeClasses: 'TRPCError',
      trpcCode: 'INTERNAL_SERVER_ERROR',
    });

    const epipe = Object.assign(new Error('private-pipe-message'), { code: 'EPIPE' });
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: epipe })?.contexts
        ?.cloud_agent
    ).toMatchObject({ errorClass: 'Error' });
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: epipe })?.contexts
        ?.cloud_agent
    ).not.toHaveProperty('sqlState');
    expect(
      sanitizeSentryEvent(
        eventWithContext(context),
        {},
        {
          exception: new DrizzleQueryError('private-query', ['private-param'], epipe),
        }
      )?.contexts?.cloud_agent
    ).not.toHaveProperty('sqlState');
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: new DatabaseError('EPIPE') })
        ?.contexts?.cloud_agent
    ).toMatchObject({ errorClass: 'DatabaseError', sqlState: 'EPIPE' });
  });

  it.each(['40p01', '4000', '400001', 40001])('omits malformed Pg SQLSTATE %s', code => {
    const sanitized = sanitizeSentryEvent(
      eventWithContext({}),
      {},
      {
        exception: new DatabaseError(code),
      }
    );
    expect(sanitized?.contexts?.cloud_agent).toEqual({ errorClass: 'DatabaseError' });
    expect(sanitized?.tags).not.toHaveProperty('sqlState');
    expect(sanitized?.fingerprint).toEqual(['{{ default }}', 'DatabaseError']);
  });

  it('accepts every installed tRPC error code through the sanitizer', () => {
    const context = { component: 'worker' };
    const codes = Object.keys(TRPC_ERROR_CODES_BY_KEY) as (keyof typeof TRPC_ERROR_CODES_BY_KEY)[];
    expect(codes).toHaveLength(21);
    for (const code of codes) {
      expect(
        sanitizeSentryEvent(eventWithContext(context), {}, { exception: new TRPCError({ code }) })
          ?.contexts?.cloud_agent
      ).toMatchObject({ trpcCode: code });
    }
  });

  it('maps only known Cloudflare platform text and keeps flags from the deepest cause', () => {
    const context = { component: 'worker' };
    const reference = 'synthetic-cloudflare-reference-67a2';
    const kinds: [string, string][] = [
      ['Durable Object exceeded its CPU time limit and was reset.', 'cpu_limit_reset'],
      ["Durable Object's isolate exceeded its memory limit and was reset.", 'memory_limit_reset'],
      [
        'Durable Object storage operation exceeded timeout which caused object to be reset.',
        'storage_timeout_reset',
      ],
      ['Internal error while starting up Durable Object storage', 'storage_internal_reset'],
      [
        'Internal error in Durable Object storage caused object to be reset',
        'storage_internal_reset',
      ],
      [
        `Internal error in Durable Object storage read caused object to be reset; reference = ${reference}`,
        'storage_internal_reset',
      ],
      ['Durable Object is overloaded. Please back off.', 'overloaded'],
      [
        'Your account is generating too much load on Durable Objects. Please back off and try again later.',
        'account_overload',
      ],
      ['Durable Object reset because its code was updated.', 'code_updated_reset'],
      ["The Durable Object's code has been updated", 'code_updated_reset'],
      [
        'The RPC receiver does not implement the method listWorkspaceArtifacts',
        'rpc_method_missing',
      ],
      ['Network connection lost.', 'network_lost'],
      [`internal error; reference = ${reference}`, 'internal_error'],
      ['internal error', 'internal_error'],
    ];
    for (const [message, kind] of kinds) {
      const sanitized = sanitizeSentryEvent(
        eventWithContext(context, 'Error', message),
        {},
        {
          exception: new Error(message),
        }
      );
      expect(sanitized?.contexts?.cloud_agent).toMatchObject({ cfKind: kind });
      expect(sanitized?.fingerprint).toEqual(['cf', kind, 'unknown']);
      expect(JSON.stringify(sanitized)).not.toContain(reference);
    }
    for (const message of [
      'Network connection lost. Retry later.',
      'internal error while processing',
      'Internal error in Durable Object storage write while saving',
      "Durable Object's isolate exceeded its memory limit due to overflowing the storage cache. Application note.",
      'A call to blockConcurrencyWhile() in a Durable Object waited for too long. Application note.',
      'private application message',
    ]) {
      expect(
        sanitizeSentryEvent(eventWithContext(context), {}, { exception: new Error(message) })
          ?.contexts?.cloud_agent
      ).not.toHaveProperty('cfKind');
    }

    const deepest = Object.assign(new Error('Durable Object is overloaded.'), {
      retryable: false,
      overloaded: true,
      durableObjectReset: false,
      remote: true,
    });
    const outer = new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'internal error; reference = 42',
      cause: deepest,
    });
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: outer })?.contexts
        ?.cloud_agent
    ).toMatchObject({
      cfKind: 'overloaded',
      retryable: false,
      overloaded: true,
      durableObjectReset: false,
      remote: true,
    });

    expect(
      sanitizeSentryEvent(
        eventWithContext(context),
        {},
        {
          exception: Object.assign(new Error('private application message'), { remote: true }),
        }
      )?.contexts?.cloud_agent
    ).toEqual({ component: 'worker', errorClass: 'Error' });
  });

  it.each(['write', 'deleteAll()'])(
    'groups the Workerd storage %s reset without its reference',
    storageOp => {
      const reference = 'synthetic-workerd-storage-reference';
      const message = `Internal error in Durable Object storage ${storageOp} caused object to be reset; reference = ${reference}`;
      const sanitized = sanitizeSentryEvent(
        eventWithContext({ operation: 'send' }, 'Error', message),
        {},
        {
          exception: Object.assign(new Error(message), { durableObjectReset: true }),
        }
      );

      expect(sanitized?.contexts?.cloud_agent).toMatchObject({
        cfKind: 'storage_internal_reset',
        durableObjectReset: true,
      });
      expect(sanitized?.fingerprint).toEqual(['cf', 'storage_internal_reset', 'send']);
      expect(JSON.stringify(sanitized)).not.toContain(reference);
    }
  );

  it.each([
    [
      "Durable Object's isolate exceeded its memory limit due to overflowing the storage cache. " +
        'This could be due to writing too many values to storage without stopping to wait for writes to complete, ' +
        'or due to reading too many values in a single operation (e.g. a large list()). ' +
        'All objects in the isolate were reset.',
      'memory_limit_reset',
    ],
    [
      'A call to blockConcurrencyWhile() in a Durable Object waited for too long. ' +
        'The call was canceled and the Durable Object was reset.',
      'concurrency_timeout_reset',
    ],
  ])('groups the Workerd reset %s without exposing its message', (message, kind) => {
    const sanitized = sanitizeSentryEvent(
      eventWithContext({ operation: 'send' }, 'Error', message),
      {},
      {
        exception: Object.assign(new Error(message), { durableObjectReset: true }),
      }
    );

    expect(sanitized?.contexts?.cloud_agent).toMatchObject({
      cfKind: kind,
      durableObjectReset: true,
    });
    expect(sanitized?.fingerprint).toEqual(['cf', kind, 'send']);
    expect(JSON.stringify(sanitized)).not.toContain(message);
  });

  it('confirms only exact, non-excluded network_lost errors as transient', () => {
    expect(confirmedTransientCloudflareErrorKind(new Error('Network connection lost.'))).toBe(
      'network_lost'
    );
    for (const excluded of [
      'Network connection lost.',
      null,
      Object.assign(new Error('Network connection lost.'), { overloaded: true }),
      Object.assign(new Error('Network connection lost.'), { remote: true }),
      new Error('Network connection lost'),
      new Error('Network connection lost. Retry later.'),
    ]) {
      expect(confirmedTransientCloudflareErrorKind(excluded)).toBeUndefined();
    }
  });

  it('confirms only narrow reset and internal-reference forms', () => {
    expect(
      confirmedTransientCloudflareErrorKind(
        new Error('Internal error in Durable Object storage caused object to be reset')
      )
    ).toBe('storage_internal_reset');
    expect(
      confirmedTransientCloudflareErrorKind(
        new Error(
          'Internal error in Durable Object storage caused object to be reset; reference = synthetic-reference'
        )
      )
    ).toBe('storage_internal_reset');
    expect(
      confirmedTransientCloudflareErrorKind(
        new Error('Durable Object reset because its code was updated.')
      )
    ).toBe('code_updated_reset');
    expect(
      confirmedTransientCloudflareErrorKind(
        new Error(
          'Internal error in Durable Object storage write caused object to be reset; reference = synthetic-reference'
        )
      )
    ).toBe('storage_internal_reset');
    expect(
      confirmedTransientCloudflareErrorKind(
        new Error('internal error; reference = synthetic-reference')
      )
    ).toBe('internal_error');
    for (const excluded of [
      new Error('Internal error in Durable Object storage read caused object to be reset'),
      new Error('Internal error in Durable Object storage write caused object to be reset'),
      new Error(
        'Internal error in Durable Object storage caused object to be reset; reference = two tokens'
      ),
      new Error('Durable Object exceeded its CPU time limit and was reset.'),
      new Error("Durable Object's isolate exceeded its memory limit and was reset."),
      new Error(
        'Durable Object storage operation exceeded timeout which caused object to be reset.'
      ),
      new Error('internal error'),
      new Error('internal error; reference = '),
      Object.assign(new Error('internal error; reference = synthetic-reference'), {
        remote: true,
      }),
      Object.assign(new Error('internal error; reference = synthetic-reference'), {
        overloaded: true,
      }),
    ]) {
      expect(confirmedTransientCloudflareErrorKind(excluded)).toBeUndefined();
    }
  });

  it('omits a non-boolean flag from a recognized Cloudflare error', () => {
    const remote = 'synthetic-non-boolean-flag';
    const sanitized = sanitizeSentryEvent(
      eventWithContext({}),
      {},
      {
        exception: Object.assign(new Error('Durable Object is overloaded.'), {
          overloaded: true,
          remote,
        }),
      }
    );

    expect(sanitized?.contexts?.cloud_agent).toMatchObject({
      cfKind: 'overloaded',
      overloaded: true,
    });
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain('"remote"');
    expect(serialized).not.toContain(remote);
  });

  it('accepts an RPC method only from an RPC capture with a bounded name', () => {
    const context = { component: 'session', sessionId: 'workspace_one' };
    const event = eventWithContext(context);
    expect(
      sanitizeSentryEvent(
        event,
        {},
        { exception: new TypeError('x'), rpcMethod: 'rpcFailure', rpcOp: 'rpc' }
      )?.contexts?.cloud_agent
    ).toMatchObject({ rpcMethod: 'rpcFailure' });
    for (const facts of [
      { rpcMethod: 'alarm', rpcOp: 'function' },
      { rpcMethod: 'bad name!', rpcOp: 'rpc' },
      { rpcMethod: 'rpcFailure' },
      { rpcMethod: 7, rpcOp: 'rpc' },
    ]) {
      expect(
        sanitizeSentryEvent(event, {}, { exception: new TypeError('x'), ...facts })?.contexts
          ?.cloud_agent
      ).not.toHaveProperty('rpcMethod');
    }
  });

  it('keeps and uses a valid RPC method when the rejection value is undefined', () => {
    const event = eventWithContext({ component: 'session' }, 'Error', 'undefined');
    const sanitized = sanitizeSentryEvent(
      event,
      {},
      {
        exception: undefined,
        rpcMethod: 'rpcRejectsUndefined',
        rpcOp: 'rpc',
      }
    );
    expect(sanitized?.tags?.rpcMethod).toBe('rpcRejectsUndefined');
    expect(sanitized?.contexts?.cloud_agent?.rpcMethod).toBe('rpcRejectsUndefined');
    expect(sanitized?.fingerprint).toEqual(['{{ default }}', 'Error', 'rpc:rpcRejectsUndefined']);

    expect(
      sanitizeSentryEvent(event, {}, { rpcMethod: 'bad name!', rpcOp: 'rpc' })?.fingerprint
    ).toBeUndefined();
  });

  it('fingerprints by SQLSTATE or Cloudflare kind and operation', () => {
    const pg = sanitizeSentryEvent(
      eventWithContext({ component: 'worker', operation: 'send' }),
      {},
      { exception: new DatabaseError('23505') }
    );
    expect(pg?.fingerprint).toEqual(['pg', '23505', 'send']);

    const cf = sanitizeSentryEvent(
      eventWithContext({ component: 'worker', operation: 'http' }),
      {},
      { exception: new Error('Durable Object is overloaded.') }
    );
    expect(cf?.fingerprint).toEqual(['cf', 'overloaded', 'http']);

    const both = sanitizeSentryEvent(
      eventWithContext({ component: 'worker' }),
      {},
      { exception: new DatabaseError('23505'), rpcMethod: 'rpcFailure', rpcOp: 'rpc' }
    );
    expect(both?.fingerprint).toEqual(['pg', '23505', 'rpcFailure']);

    const plain = sanitizeSentryEvent(
      eventWithContext({ component: 'worker' }),
      {},
      {
        exception: new TypeError('x'),
      }
    );
    expect(plain?.fingerprint).toEqual(['{{ default }}', 'TypeError']);
    expect(
      sanitizeSentryEvent(eventWithContext({ component: 'worker' }))?.fingerprint
    ).toBeUndefined();
  });

  it('separates stackless failures of the same class by validated causes, tRPC code, RPC, and operation', () => {
    function fingerprint(
      causeName: string,
      code: TRPCError['code'],
      rpcMethod: string,
      operation: string
    ) {
      return sanitizeSentryEvent(
        eventWithContext({ operation }, 'TRPCError'),
        {},
        {
          exception: new TRPCError({ code, cause: namedError(causeName) }),
          rpcMethod,
          rpcOp: 'rpc',
        }
      )?.fingerprint;
    }

    const base = fingerprint('TypeError', 'INTERNAL_SERVER_ERROR', 'read', 'send');
    expect(base).toEqual([
      '{{ default }}',
      'TRPCError',
      'cause:TypeError',
      'trpc:INTERNAL_SERVER_ERROR',
      'rpc:read',
      'operation:send',
    ]);
    expect(fingerprint('RangeError', 'INTERNAL_SERVER_ERROR', 'read', 'send')).not.toEqual(base);
    expect(fingerprint('TypeError', 'TIMEOUT', 'read', 'send')).not.toEqual(base);
    expect(fingerprint('TypeError', 'INTERNAL_SERVER_ERROR', 'write', 'send')).not.toEqual(base);
    expect(fingerprint('TypeError', 'INTERNAL_SERVER_ERROR', 'read', 'receive')).not.toEqual(base);
  });

  it('ignores unreadable error properties instead of dropping the sanitized event', () => {
    const context = { component: 'worker' };
    const hostileCause = new TypeError('x');
    Object.defineProperty(hostileCause, 'cause', {
      get(): never {
        throw new Error('private-cause-failure');
      },
    });
    const hostileName = new TypeError('x');
    Object.defineProperty(hostileName, 'name', {
      get(): never {
        throw new Error('private-name-failure');
      },
    });
    const hostileConstructor = new TypeError('x');
    Object.defineProperty(hostileConstructor, 'constructor', {
      get(): never {
        throw new Error('private-constructor-failure');
      },
    });
    const hostileMessage = new TypeError('x');
    Object.defineProperty(hostileMessage, 'message', {
      get(): never {
        throw new Error('private-message-failure');
      },
    });
    for (const exception of [hostileCause, hostileName, hostileConstructor, hostileMessage]) {
      const sanitized = sanitizeSentryEvent(eventWithContext(context), {}, { exception });
      expect(sanitized?.exception?.values?.[0]?.value).toBe(
        'Cloud Agent internal error; inspect correlated logs for details'
      );
      expect(JSON.stringify(sanitized)).not.toContain('private-');
    }
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: hostileCause })?.contexts
        ?.cloud_agent
    ).toMatchObject({ errorClass: 'TypeError' });
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: hostileName })?.contexts
        ?.cloud_agent
    ).toMatchObject({ errorClass: 'TypeError' });
    expect(
      sanitizeSentryEvent(eventWithContext(context), {}, { exception: hostileConstructor })
        ?.contexts?.cloud_agent
    ).toMatchObject({ errorClass: 'Error' });
  });
});
