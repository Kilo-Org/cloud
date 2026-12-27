import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Sentry from '@sentry/cloudflare';
import type { ErrorEvent } from '@sentry/core';
import {
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
} from '@kilocode/worker-utils/runtime-authorization';
import { getTRPCErrorFromUnknown, TRPCError } from '@trpc/server';
import { HTTPException } from 'hono/http-exception';
import { ZodError } from 'zod';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { logger, withLogTags } from './logger.js';
import { ContainersLaunchInterruptedError } from './sandbox-containers/launch-interrupted.js';
import { CLOUD_AGENT_PARENT_AUTHORITY_DENIED } from './cloud-agent-authority.js';
import {
  captureCloudAgentException,
  cloudAgentSentryOptions,
  instrumentCloudAgentDurableObject,
  instrumentCloudAgentWorker,
  invalidateDurableObjectSentryOptionsCache,
  shouldCaptureCloudAgentException,
} from './sentry.js';
import { rpcMethodForError } from './sentry-rpc-method.js';
import {
  getSentryConfig,
  invalidateSentryConfigCache,
  SENTRY_ERROR_OPTIONS,
} from './shared/sentry.js';
import type { Env } from './types.js';

const sentryMocks = vi.hoisted(() => ({
  instrument: vi.fn(),
  withScope: vi.fn(),
  withIsolationScope: vi.fn(),
  startSpan: vi.fn(),
  startNewTrace: vi.fn(),
  continueTrace: vi.fn(),
  init: vi.fn(),
}));

vi.mock('@sentry/cloudflare', async importOriginal => {
  const actual = await importOriginal<typeof Sentry>();
  sentryMocks.withScope.mockImplementation(actual.withScope);
  sentryMocks.withIsolationScope.mockImplementation(actual.withIsolationScope);
  sentryMocks.startSpan.mockImplementation(actual.startSpan);
  sentryMocks.startNewTrace.mockImplementation(actual.startNewTrace);
  sentryMocks.continueTrace.mockImplementation(actual.continueTrace);
  sentryMocks.init.mockImplementation(actual._INTERNAL_init);
  return {
    ...actual,
    instrumentDurableObjectWithSentry:
      sentryMocks.instrument as unknown as typeof actual.instrumentDurableObjectWithSentry,
    withScope: sentryMocks.withScope as unknown as typeof actual.withScope,
    withIsolationScope:
      sentryMocks.withIsolationScope as unknown as typeof actual.withIsolationScope,
    startSpan: sentryMocks.startSpan as unknown as typeof actual.startSpan,
    startNewTrace: sentryMocks.startNewTrace as unknown as typeof actual.startNewTrace,
    continueTrace: sentryMocks.continueTrace as unknown as typeof actual.continueTrace,
    _INTERNAL_init: sentryMocks.init as unknown as typeof actual._INTERNAL_init,
  };
});

function clearSentryMocks(): void {
  for (const mock of Object.values(sentryMocks)) mock.mockClear();
}

afterEach(() => {
  // The SDK keeps one client per isolate. Each test needs its own transport, so
  // drop the cached client instead of reusing the client of an earlier test.
  delete (globalThis as { __SENTRY_CLOUDFLARE_CLIENT__?: unknown }).__SENTRY_CLOUDFLARE_CLIENT__;
  clearSentryMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const telemetryEnv = {
  CLOUD_AGENT_SENTRY_DSN: `https://public${String.fromCharCode(64)}o1.ingest.sentry.io/42`,
  CLOUD_AGENT_SENTRY_ENVIRONMENT: 'test',
  CF_VERSION_METADATA: { id: 'worker-version' },
};

function memoryOptions() {
  const events: ErrorEvent[] = [];
  const options: Sentry.CloudflareOptions = {
    ...cloudAgentSentryOptions(telemetryEnv),
    transport: () => ({
      send: async envelope => {
        for (const [header, payload] of envelope[1]) {
          if (header.type === 'event') events.push(payload as ErrorEvent);
        }
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
  };
  return { events, options };
}

function executionContext() {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    ctx: {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
      passThroughOnException() {},
      props: {},
    } as ExecutionContext,
  };
}

/** Mirrors pg-protocol: the wire label is set as an own `name`. */
class DatabaseError extends Error {
  readonly code: string;

  constructor(code: string) {
    super('private-database-message');
    this.name = 'error';
    this.code = code;
  }
}

describe('Cloud Agent exception policy', () => {
  it('does not report expected authentication, billing, or input errors', () => {
    for (const code of ['UNAUTHORIZED', 'FORBIDDEN', 'BAD_REQUEST', 'PAYMENT_REQUIRED'] as const) {
      expect(shouldCaptureCloudAgentException(new TRPCError({ code }))).toBe(false);
    }
    expect(shouldCaptureCloudAgentException(new HTTPException(400))).toBe(false);
    expect(shouldCaptureCloudAgentException(new HTTPException(503))).toBe(true);
    expect(shouldCaptureCloudAgentException(new TRPCError({ code: 'INTERNAL_SERVER_ERROR' }))).toBe(
      true
    );
    expect(shouldCaptureCloudAgentException(new TypeError('Unexpected bug'))).toBe(true);
  });

  it('does not report a deliberate Cloud Agent authority refusal', () => {
    const denial = new Error(CLOUD_AGENT_PARENT_AUTHORITY_DENIED);
    expect(shouldCaptureCloudAgentException(denial, 'workspace')).toBe(false);
    expect(shouldCaptureCloudAgentException(denial, 'session')).toBe(false);
    expect(
      shouldCaptureCloudAgentException(
        new Error(`Cloud Agent delegation failed: ${CLOUD_AGENT_PARENT_AUTHORITY_DENIED}`),
        'workspace'
      )
    ).toBe(false);
    expect(
      shouldCaptureCloudAgentException(new Error('Workspace launch failed'), 'workspace')
    ).toBe(true);
    const event: ErrorEvent = {
      type: undefined,
      exception: { values: [{ type: 'Error', value: 'Cloud Agent internal error' }] },
    };
    const hint = { originalException: denial };
    expect(cloudAgentSentryOptions(telemetryEnv, 'workspace').beforeSend?.(event, hint)).toBeNull();
  });

  it('does not report a lost client or Durable Object connection', () => {
    expect(shouldCaptureCloudAgentException(new Error('Network connection lost.'))).toBe(false);
  });

  it('does not report a tRPC internal error caused by a lost connection', () => {
    const error = getTRPCErrorFromUnknown(new Error('Network connection lost.'));
    expect(error.code).toBe('INTERNAL_SERVER_ERROR');
    expect(shouldCaptureCloudAgentException(error)).toBe(false);
  });

  it.each(['Durable Object reset because its code was updated.', 'Unexpected bug'])(
    'still reports a tRPC internal error caused by %j',
    message => {
      const error = getTRPCErrorFromUnknown(new Error(message));
      expect(shouldCaptureCloudAgentException(error)).toBe(true);
    }
  );

  it('still reports server faults that resemble a connection loss', () => {
    expect(shouldCaptureCloudAgentException(new Error('Network connection lost'))).toBe(true);
    expect(shouldCaptureCloudAgentException(new Error('Network connection lost. Details'))).toBe(
      true
    );
    expect(
      shouldCaptureCloudAgentException(
        new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Network connection lost.' })
      )
    ).toBe(true);
    expect(shouldCaptureCloudAgentException(new HTTPException(500))).toBe(true);
  });

  it.each([new RuntimeAuthorizationRevokedError(), new RuntimeAuthorizationExpiredError()])(
    'drops $name only on the Durable Object side',
    error => {
      expect(shouldCaptureCloudAgentException(error, 'session')).toBe(false);
      expect(shouldCaptureCloudAgentException(error, 'worker')).toBe(true);
      const trpcError = getTRPCErrorFromUnknown(error);
      expect(trpcError.code).toBe('INTERNAL_SERVER_ERROR');
      expect(shouldCaptureCloudAgentException(trpcError, 'worker')).toBe(true);
      const event: ErrorEvent = {
        type: undefined,
        exception: { values: [{ type: error.name, value: error.message }] },
      };
      const hint = { originalException: error };
      expect(cloudAgentSentryOptions(telemetryEnv, 'session').beforeSend?.(event, hint)).toBeNull();
      expect(cloudAgentSentryOptions(telemetryEnv).beforeSend?.(event, hint)).not.toBeNull();
    }
  );

  it.each([
    ['sandbox-control', new ZodError([])],
    ['sandbox-container', new Error('container lease update timed out')],
    ['session', new Error('Session message hydration is unavailable')],
    ['session', new Error('Runtime credential proxy scope resolution unavailable')],
  ] as const)('still reports %s failures without an excluded class: %s', (component, error) => {
    expect(shouldCaptureCloudAgentException(error, component)).toBe(true);
  });

  it('drops only typed launch cancellation from sandbox-container reports', () => {
    const cancellation = new ContainersLaunchInterruptedError();
    const event: ErrorEvent = {
      type: undefined,
      exception: { values: [{ type: cancellation.name, value: cancellation.message }] },
    };
    const container = cloudAgentSentryOptions(telemetryEnv, 'sandbox-container');
    expect(container.beforeSend?.(event, { originalException: cancellation })).toBeNull();
    expect(
      container.beforeSend?.(event, { originalException: new Error(cancellation.message) })
    ).not.toBeNull();
    expect(
      cloudAgentSentryOptions(telemetryEnv).beforeSend?.(event, { originalException: cancellation })
    ).not.toBeNull();
  });

  it('disables reporting when configuration is missing or malformed', () => {
    expect(cloudAgentSentryOptions({})).toMatchObject({ enabled: false, dsn: '' });
    expect(cloudAgentSentryOptions({ CLOUD_AGENT_SENTRY_DSN: 'not-a-dsn' })).toMatchObject({
      enabled: false,
      dsn: '',
    });
  });

  it('keeps the existing error path when capture itself fails', () => {
    vi.spyOn(Sentry.Scope.prototype, 'captureException').mockImplementation(() => {
      throw new Error('Sentry is unavailable');
    });
    expect(() =>
      captureCloudAgentException(new Error('Original bug'), { operation: 'http' })
    ).not.toThrow();
  });

  it('keeps the exception and known correlation ID if durable identity cannot be read', async () => {
    const options = cloudAgentSentryOptions(
      telemetryEnv,
      'sandbox-control',
      { sandboxId: 'sandbox_one' },
      () => {
        throw new Error('private-storage-failure');
      }
    );
    const sent = await options.beforeSend?.(
      { type: undefined, exception: { values: [{ value: 'private-exception' }] } },
      {}
    );
    expect(sent?.tags).toEqual({ component: 'sandbox-control', sandboxId: 'sandbox_one' });
    expect(sent).not.toHaveProperty('user');
    expect(sent?.exception?.values?.[0]?.value).toBe(
      'Cloud Agent internal error; inspect correlated logs for details'
    );
  });
});

describe('Cloud Agent Worker SDK capture', () => {
  it.each(['fetch', 'queue', 'scheduled'] as const)(
    'isolates overlapping %s calls when the second call flushes before the first',
    async handler => {
      const events: ErrorEvent[] = [];
      const transport = vi.fn(async (input: string, init: RequestInit) => {
        expect(new URL(input).origin).toBe('https://o1.ingest.sentry.io');
        expect(new URL(input).pathname).toBe('/api/42/envelope/');
        expect(init.method).toBe('POST');
        if (typeof init.body !== 'string') throw new Error('Expected a serialized Sentry envelope');
        const lines = init.body.split('\n');
        for (let index = 1; index < lines.length; index += 2) {
          const header = JSON.parse(lines[index]) as { type: string };
          expect(header.type).toBe('event');
          events.push(JSON.parse(lines[index + 1]) as ErrorEvent);
        }
        return new Response('', { status: 200 });
      });
      vi.stubGlobal('fetch', transport);
      const first = {
        started: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
        ...executionContext(),
      };
      const second = {
        started: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
        ...executionContext(),
      };
      async function report(sessionId: string): Promise<void> {
        const call = sessionId === 'workspace_first' ? first : second;
        try {
          await withLogTags({ source: handler }, async () => {
            logger.setTags({
              userId: call === first ? 'oauth/google:12345' : 'user-second',
              orgId: call === first ? '(personal)' : 'org-second',
              sessionId,
              sandboxId: `${sessionId}_sandbox`,
              email: 'private-email',
              prompt: 'private-prompt',
            });
            call.started.resolve();
            await call.release.promise;
            throw new TypeError('private-request-failure');
          });
        } catch (error) {
          captureCloudAgentException(getTRPCErrorFromUnknown(error), {
            operation: handler,
            messageId: `${sessionId}_message`,
          });
        }
      }
      const worker = instrumentCloudAgentWorker({
        async fetch(request: Request, _env: Env, _ctx: ExecutionContext) {
          await report(new URL(request.url).pathname.slice(1));
          return new Response('Internal error', { status: 500 });
        },
        async queue(batch: MessageBatch<unknown>, _env: Env, _ctx: ExecutionContext) {
          await report(batch.queue);
        },
        async scheduled(controller: ScheduledController, _env: Env, _ctx: ExecutionContext) {
          await report(controller.cron);
        },
      });
      async function dispatch(sessionId: string, ctx: ExecutionContext): Promise<void> {
        if (handler === 'fetch') {
          const response = await worker.fetch(
            new Request(`https://worker.example/${sessionId}`),
            telemetryEnv as Env,
            ctx
          );
          expect(response.status).toBe(500);
          await response.text();
        } else if (handler === 'queue') {
          await worker.queue(
            { queue: sessionId, messages: [] } as unknown as MessageBatch<unknown>,
            telemetryEnv as Env,
            ctx
          );
        } else {
          await worker.scheduled(
            { cron: sessionId, scheduledTime: Date.now() } as ScheduledController,
            telemetryEnv as Env,
            ctx
          );
        }
      }
      const firstCompletion = dispatch('workspace_first', first.ctx);
      const secondCompletion = dispatch('workspace_second', second.ctx);
      await Promise.all([first.started.promise, second.started.promise]);
      second.release.resolve();
      await secondCompletion;
      await Promise.all(second.pending);
      expect(events).toHaveLength(1);
      first.release.resolve();
      await firstCompletion;
      await Promise.all(first.pending);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(events.map(event => event.contexts?.cloud_agent)).toEqual([
        {
          component: 'worker',
          operation: handler,
          sessionId: 'workspace_second',
          sandboxId: 'workspace_second_sandbox',
          messageId: 'workspace_second_message',
          errorClass: 'TRPCError',
          causeClasses: 'TypeError',
          trpcCode: 'INTERNAL_SERVER_ERROR',
        },
        {
          component: 'worker',
          operation: handler,
          sessionId: 'workspace_first',
          sandboxId: 'workspace_first_sandbox',
          messageId: 'workspace_first_message',
          errorClass: 'TRPCError',
          causeClasses: 'TypeError',
          trpcCode: 'INTERNAL_SERVER_ERROR',
        },
      ]);
      expect(events.map(event => event.user)).toEqual([
        { id: 'user-second' },
        { id: 'oauth/google:12345' },
      ]);
      expect(events.map(event => event.tags)).toEqual([
        {
          component: 'worker',
          operation: handler,
          orgId: 'org-second',
          sessionId: 'workspace_second',
          sandboxId: 'workspace_second_sandbox',
          errorClass: 'TRPCError',
          causeClasses: 'TypeError',
          trpcCode: 'INTERNAL_SERVER_ERROR',
        },
        {
          component: 'worker',
          operation: handler,
          orgId: '(personal)',
          sessionId: 'workspace_first',
          sandboxId: 'workspace_first_sandbox',
          errorClass: 'TRPCError',
          causeClasses: 'TypeError',
          trpcCode: 'INTERNAL_SERVER_ERROR',
        },
      ]);
      expect(events.every(event => event.release === 'worker-version')).toBe(true);
      expect(JSON.stringify(events)).not.toContain('private-');
    }
  );

  it.each([undefined, '', 'not-a-dsn'])(
    'calls raw handlers without changing scope or synchronous behavior when DSN is %j',
    dsn => {
      const scopes: ReturnType<typeof Sentry.getCurrentScope>[] = [];
      const response = new Response('raw');
      const error = new TypeError('Raw queue fault');
      const transport = vi.fn();
      vi.stubGlobal('fetch', transport);
      const worker = instrumentCloudAgentWorker({
        fetch(_request: Request, _env: Env, _ctx: ExecutionContext) {
          scopes.push(Sentry.getCurrentScope());
          return response;
        },
        queue(_batch: MessageBatch<unknown>, _env: Env, _ctx: ExecutionContext): void {
          scopes.push(Sentry.getCurrentScope());
          throw error;
        },
        scheduled(_controller: ScheduledController, _env: Env, _ctx: ExecutionContext): void {
          scopes.push(Sentry.getCurrentScope());
        },
      });
      const scope = Sentry.getCurrentScope();
      const env = { CLOUD_AGENT_SENTRY_DSN: dsn } as Env;
      const { ctx, pending } = executionContext();
      expect(worker.fetch(new Request('https://worker.example/'), env, ctx)).toBe(response);
      expect(() =>
        worker.queue({ queue: 'test', messages: [] } as unknown as MessageBatch<unknown>, env, ctx)
      ).toThrow(error);
      expect(
        worker.scheduled(
          { cron: 'test', scheduledTime: Date.now() } as ScheduledController,
          env,
          ctx
        )
      ).toBeUndefined();
      expect(scopes).toHaveLength(3);
      for (const handlerScope of scopes) expect(handlerScope).toBe(scope);
      expect(pending).toEqual([]);
      expect(transport).not.toHaveBeenCalled();
    }
  );

  it('captures an uncaught request exception with a readable stack and safe metadata', async () => {
    const { events, options } = memoryOptions();
    const worker = Sentry.withSentry((_env: Env) => options, {
      async fetch(_request: Request, _env: Env, _ctx: ExecutionContext) {
        Sentry.getCurrentScope().setUser({
          id: 'private-sdk-user',
          email: 'private-email',
          username: 'private-username',
          ip_address: '203.0.113.14',
        });
        throw new TypeError('private-prompt-and-token');
      },
    });
    const { ctx, pending } = executionContext();
    await expect(
      worker.fetch(
        new Request('https://worker.example/stream?ticket=private-ticket'),
        telemetryEnv as Env,
        ctx
      )
    ).rejects.toThrow('private-prompt-and-token');
    await Promise.all(pending);
    expect(events).toHaveLength(1);
    expect(options.dataCollection).toEqual({
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: { allow: [] },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      graphQL: { document: false, variables: false },
      queues: false,
    });
    expect(events[0]).not.toHaveProperty('user');
    expect(events[0]?.tags).not.toHaveProperty('orgId');
    expect(events[0]?.release).toBe('worker-version');
    expect(events[0]?.exception?.values?.[0]?.type).toBe('TypeError');
    expect(events[0]?.exception?.values?.[0]?.stacktrace?.frames?.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain('private-');
    expect(JSON.stringify(events)).not.toContain('203.0.113.14');
  });

  // An identity whose read throws makes the sanitize step inside beforeSend fail.
  const throwingIdentity = () => ({
    get sessionId(): string {
      throw new Error('unreadable identity');
    },
  });

  // A throw from a synchronous beforeSend makes core 10 capture the error as an
  // internal event that skips beforeSend; a rejected promise does not.
  it('sends no event when the Worker beforeSend fails', async () => {
    // The SDK never reads `status`; the hook's capture filter does.
    const unreadable = new HTTPException(500, { message: 'private-prompt-and-token' });
    Object.defineProperty(unreadable, 'status', {
      get(): never {
        throw new Error('unreadable status');
      },
    });
    const itemTypes: string[] = [];
    const options: Sentry.CloudflareOptions = {
      ...cloudAgentSentryOptions(telemetryEnv),
      transport: () => ({
        send: async envelope => {
          for (const [header] of envelope[1]) itemTypes.push(String(header.type));
          return { statusCode: 200 };
        },
        flush: async () => true,
      }),
    };
    let client: ReturnType<typeof Sentry.getClient>;
    const worker = Sentry.withSentry((_env: Env) => options, {
      async fetch(_request: Request, _env: Env, _ctx: ExecutionContext) {
        client = Sentry.getClient();
        throw unreadable;
      },
    });
    const { ctx, pending } = executionContext();
    await expect(
      worker.fetch(new Request('https://worker.example/send'), telemetryEnv as Env, ctx)
    ).rejects.toBe(unreadable);
    await Promise.all(pending);
    await expect(client?.flush(2000)).resolves.toBe(true);

    expect(itemTypes).not.toContain('event');
  });

  it('keeps the sanitized event when the log line fails', async () => {
    const event: ErrorEvent = {
      type: undefined,
      exception: { values: [{ type: 'Error', value: 'defect' }] },
    };
    const hint = { originalException: new Error('defect') };
    const expected = cloudAgentSentryOptions(telemetryEnv).beforeSend?.(event, hint);
    expect(expected).not.toBeNull();
    vi.spyOn(logger, 'withFields').mockImplementation(() => {
      throw new Error('logger failed');
    });

    expect(cloudAgentSentryOptions(telemetryEnv).beforeSend?.(event, hint)).toEqual(expected);
    const withIdentity = cloudAgentSentryOptions(telemetryEnv, 'worker', {}, () => ({}));
    await expect(Promise.resolve(withIdentity.beforeSend?.(event, hint))).resolves.toEqual(
      expected
    );
  });

  it('resolves beforeSend to null when the sanitize step throws', async () => {
    const event: ErrorEvent = {
      type: undefined,
      exception: { values: [{ type: 'Error', value: 'private-value' }] },
    };
    const hint = { originalException: new Error('defect') };

    const withIdentity = cloudAgentSentryOptions(telemetryEnv, 'session', {}, throwingIdentity);
    await expect(Promise.resolve(withIdentity.beforeSend?.(event, hint))).resolves.toBeNull();

    const unreadable: ErrorEvent = {
      type: undefined,
      get exception(): ErrorEvent['exception'] {
        throw new Error('unreadable exception');
      },
    };
    expect(cloudAgentSentryOptions(telemetryEnv).beforeSend?.(unreadable, hint)).toBeNull();
    expect(SENTRY_ERROR_OPTIONS.beforeSend(unreadable)).toBeNull();
  });

  // A zero rate or sampler still makes the SDK treat tracing as configured and
  // create unsampled spans and scopes, so tracing must stay unconfigured.
  it('leaves tracing unconfigured so no trace is sampled', () => {
    const candidates: Sentry.CloudflareOptions[] = [
      SENTRY_ERROR_OPTIONS,
      cloudAgentSentryOptions(telemetryEnv),
    ];
    for (const options of candidates) {
      expect('tracesSampleRate' in options).toBe(false);
      expect('tracesSampler' in options).toBe(false);
      expect(options.tracesSampleRate).toBeUndefined();
      expect(options.tracesSampler).toBeUndefined();
    }
  });

  it.each([
    ['Network connection lost.', 0],
    ['Internal defect', 1],
  ] as const)(
    'sends %j through the handled and unhandled capture paths only for a server fault',
    async (message, expectedEvents) => {
      const { events, options } = memoryOptions();
      const error = new Error(message);
      const worker = Sentry.withSentry((_env: Env) => options, {
        async fetch(_request: Request, _env: Env, _ctx: ExecutionContext) {
          captureCloudAgentException(error, { operation: 'http' });
          throw error;
        },
      });
      const { ctx, pending } = executionContext();
      await expect(
        worker.fetch(new Request('https://worker.example/trpc/send'), telemetryEnv as Env, ctx)
      ).rejects.toThrow(message);
      await Promise.all(pending);
      expect(events).toHaveLength(expectedEvents);
    }
  );

  it('captures handled internal failures once and excludes expected tRPC failures', async () => {
    const { events, options } = memoryOptions();
    const worker = Sentry.withSentry((_env: Env) => options, {
      async fetch(_request: Request, _env: Env, _ctx: ExecutionContext) {
        captureCloudAgentException(new TRPCError({ code: 'UNAUTHORIZED' }), {
          operation: 'send',
        });
        const error = new Error('private-message');
        const context = {
          operation: 'send',
          sessionId: 'workspace_one',
          userId: 'authenticated-kilo-user',
          orgId: 'validated-org',
        };
        captureCloudAgentException(error, context);
        captureCloudAgentException(error, context);
        return new Response('Internal error', { status: 500 });
      },
    });
    const { ctx, pending } = executionContext();
    expect(
      (
        await worker.fetch(
          new Request('https://worker.example/trpc/send'),
          telemetryEnv as Env,
          ctx
        )
      ).status
    ).toBe(500);
    await Promise.all(pending);
    expect(events).toHaveLength(1);
    expect(events[0]?.user).toEqual({ id: 'authenticated-kilo-user' });
    expect(events[0]?.tags).toMatchObject({ orgId: 'validated-org', sessionId: 'workspace_one' });
    expect(events[0]?.contexts?.cloud_agent).toEqual({
      component: 'worker',
      operation: 'send',
      sessionId: 'workspace_one',
      errorClass: 'Error',
    });
  });

  it('captures queue and scheduled faults without changing retries or rejection behavior', async () => {
    const { events, options } = memoryOptions();
    const worker = Sentry.withSentry((_env: Env) => options, {
      async queue(_batch: MessageBatch, _env: Env, _ctx: ExecutionContext) {
        throw new Error('Queue fault');
      },
      async scheduled(_controller: ScheduledController, _env: Env, _ctx: ExecutionContext) {
        throw new Error('Scheduled fault');
      },
    });
    const { ctx, pending } = executionContext();
    await expect(
      worker.queue({ queue: 'test', messages: [] } as unknown as MessageBatch, {} as Env, ctx)
    ).rejects.toThrow('Queue fault');
    await expect(
      worker.scheduled(
        { cron: 'test', scheduledTime: Date.now() } as ScheduledController,
        telemetryEnv as Env,
        ctx
      )
    ).rejects.toThrow('Scheduled fault');
    await Promise.all(pending);
    expect(events).toHaveLength(2);
  });

  it('sends class and platform facts for stackless failures without their text', async () => {
    const { events, options } = memoryOptions();
    const drizzle = new DrizzleQueryError(
      'select private-column',
      ['private-param'],
      new DatabaseError('23505')
    );
    const platformError = Object.assign(new Error('Durable Object is overloaded.'), {
      retryable: false,
      overloaded: true,
    });
    // Both failures reach the capture without a stack, so the envelope has no frames.
    drizzle.stack = undefined;
    platformError.stack = undefined;
    const worker = Sentry.withSentry((_env: Env) => options, {
      async fetch(_request: Request, _env: Env, _ctx: ExecutionContext) {
        captureCloudAgentException(drizzle, { operation: 'send' });
        captureCloudAgentException(platformError, { operation: 'http' });
        return new Response('ok');
      },
    });
    const { ctx, pending } = executionContext();
    expect(
      (
        await worker.fetch(
          new Request('https://worker.example/trpc/send'),
          telemetryEnv as Env,
          ctx
        )
      ).status
    ).toBe(200);
    await Promise.all(pending);

    expect(events).toHaveLength(2);
    const pg = events.find(event => event.contexts?.cloud_agent?.sqlState === '23505');
    expect(pg?.contexts?.cloud_agent).toMatchObject({
      component: 'worker',
      operation: 'send',
      errorClass: 'DrizzleQueryError',
      causeClasses: 'DatabaseError',
      sqlState: '23505',
    });
    expect(pg?.tags).toMatchObject({ sqlState: '23505' });
    expect(pg?.fingerprint).toEqual(['pg', '23505', 'send']);
    expect(pg?.exception?.values?.[0]?.stacktrace?.frames ?? []).toEqual([]);

    const platform = events.find(event => event.contexts?.cloud_agent?.cfKind === 'overloaded');
    expect(platform?.contexts?.cloud_agent).toMatchObject({
      component: 'worker',
      operation: 'http',
      errorClass: 'Error',
      cfKind: 'overloaded',
      retryable: false,
      overloaded: true,
    });
    expect(platform?.fingerprint).toEqual(['cf', 'overloaded', 'http']);
    expect(platform?.exception?.values?.[0]?.stacktrace?.frames ?? []).toEqual([]);
    expect(JSON.stringify(events)).not.toContain('private-');
  });

  it('keeps the event when an unreadable cause meets the log-tag capture scope', async () => {
    const events: ErrorEvent[] = [];
    const transport = vi.fn(async (_input: string, init: RequestInit) => {
      if (typeof init.body !== 'string') throw new Error('Expected a serialized Sentry envelope');
      const lines = init.body.split('\n');
      for (let index = 1; index < lines.length; index += 2) {
        const header = JSON.parse(lines[index]) as { type: string };
        if (header.type === 'event') events.push(JSON.parse(lines[index + 1]) as ErrorEvent);
      }
      return new Response('', { status: 200 });
    });
    vi.stubGlobal('fetch', transport);
    const unreadableCause = new TypeError('private-request-failure');
    Object.defineProperty(unreadableCause, 'cause', {
      get(): never {
        throw new Error('private-cause-failure');
      },
    });
    const worker = instrumentCloudAgentWorker({
      async fetch(_request: Request, _env: Env, _ctx: ExecutionContext) {
        withLogTags({ source: 'fetch' }, () => {
          logger.setTags({
            sessionId: 'workspace_cause',
            orgId: '(personal)',
            userId: 'user-cause',
          });
          captureCloudAgentException(unreadableCause, { operation: 'http' });
          captureCloudAgentException(new TypeError('private-benign-failure'), {
            operation: 'send',
          });
        });
        return new Response('Internal error', { status: 500 });
      },
      async queue() {},
      async scheduled() {},
    });
    const { ctx, pending } = executionContext();
    const response = await worker.fetch(
      new Request('https://worker.example/trpc/send'),
      telemetryEnv as Env,
      ctx
    );
    expect(response.status).toBe(500);
    await response.text();
    await Promise.all(pending);

    expect(events).toHaveLength(2);
    const benign = events.find(event => event.contexts?.cloud_agent?.operation === 'send');
    expect(benign?.contexts?.cloud_agent).toMatchObject({
      component: 'worker',
      operation: 'send',
      sessionId: 'workspace_cause',
      errorClass: 'TypeError',
    });
    expect(benign?.user).toEqual({ id: 'user-cause' });
    const unreadable = events.find(event => event.contexts?.cloud_agent?.operation === 'http');
    expect(unreadable?.contexts?.cloud_agent).toEqual({
      component: 'worker',
      operation: 'http',
      errorClass: 'TypeError',
    });
    expect(JSON.stringify(events)).not.toContain('private-');
  });
});

describe('Cloud Agent Durable Object instrumentation', () => {
  class ProbeDurableObject {
    readonly ctx: unknown;
    readonly env: unknown;

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }

    readValue(): number {
      return 42;
    }
  }

  function fakeInstrument(
    _options: unknown,
    DurableObjectClass: new (ctx: unknown, env: unknown) => object
  ) {
    return class extends DurableObjectClass {};
  }

  function installInstrumentMock() {
    sentryMocks.instrument.mockClear();
    sentryMocks.instrument.mockImplementation(fakeInstrument);
  }

  function clearCachedClient() {
    delete (globalThis as { __SENTRY_CLOUDFLARE_CLIENT__?: unknown }).__SENTRY_CLOUDFLARE_CLIENT__;
  }

  it('initializes one shared client per isolate without SDK auto-instrumentation', () => {
    installInstrumentMock();
    invalidateDurableObjectSentryOptionsCache();
    const Instrumented = instrumentCloudAgentDurableObject(
      ProbeDurableObject as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => ProbeDurableObject;
    const ctx = { id: { name: 'workspace_once' } } as DurableObjectState;
    const env = telemetryEnv as Env;
    const first = new Instrumented(ctx, env);
    const second = new Instrumented(ctx, env);
    expect(first).toBeInstanceOf(ProbeDurableObject);
    expect(second).toBeInstanceOf(ProbeDurableObject);
    expect(first.ctx).toBe(ctx);
    expect(first.env).toBe(env);
    expect(sentryMocks.instrument).not.toHaveBeenCalled();
    expect(sentryMocks.init).toHaveBeenCalledTimes(1);
    expect(
      (Sentry.getClient()?.getOptions() as { cacheClient?: boolean } | undefined)?.cacheClient
    ).toBe(true);
  });

  it('walks and wraps a fresh prototype once across Durable Object instances', () => {
    installInstrumentMock();
    class FreshDurableObject extends ProbeDurableObject {
      count(): number {
        return 1;
      }
    }
    const getOwnPropertyNames = vi.spyOn(Object, 'getOwnPropertyNames');
    const Instrumented = instrumentCloudAgentDurableObject(
      FreshDurableObject as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => FreshDurableObject;
    const ctx = { id: { name: 'workspace_walk' } } as DurableObjectState;
    const env = telemetryEnv as Env;
    new Instrumented(ctx, env);
    getOwnPropertyNames.mockClear();
    new Instrumented(ctx, env);
    const prototypeCalls = getOwnPropertyNames.mock.calls.filter(
      ([value]) => value === FreshDurableObject.prototype
    );
    expect(prototypeCalls).toHaveLength(0);
    expect(sentryMocks.instrument).not.toHaveBeenCalled();
  });

  it('runs non-throwing handlers without SDK instrumentation, scope forks, or spans', async () => {
    installInstrumentMock();
    class HotProbeDurableObject {
      readonly ctx: unknown;
      readonly env: unknown;

      constructor(ctx: unknown, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }

      readValue(): number {
        return 42;
      }

      async asyncValue(): Promise<number> {
        await Promise.resolve();
        return 7;
      }

      fetch(): string {
        return 'fetched';
      }

      alarm(): string {
        return 'alarmed';
      }

      webSocketMessage(): string {
        return 'message';
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      HotProbeDurableObject as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => HotProbeDurableObject;
    const storage = { get: vi.fn() };
    const waitUntil = vi.fn();
    const ctx = {
      id: { name: 'workspace_hot' },
      storage,
      waitUntil,
    } as unknown as DurableObjectState;
    const env = telemetryEnv as Env;
    const instance = new Instrumented(ctx, env);
    expect(instance.ctx).toBe(ctx);
    expect(instance.env).toBe(env);
    expect((instance.ctx as DurableObjectState).storage).toBe(storage);
    expect(sentryMocks.instrument).not.toHaveBeenCalled();

    for (const mock of [
      sentryMocks.instrument,
      sentryMocks.withScope,
      sentryMocks.withIsolationScope,
      sentryMocks.startSpan,
      sentryMocks.startNewTrace,
      sentryMocks.continueTrace,
    ]) {
      mock.mockClear();
    }
    expect(instance.readValue()).toBe(42);
    await expect(instance.asyncValue()).resolves.toBe(7);
    expect(instance.fetch()).toBe('fetched');
    expect(instance.alarm()).toBe('alarmed');
    expect(instance.webSocketMessage()).toBe('message');
    expect(sentryMocks.instrument).not.toHaveBeenCalled();
    expect(sentryMocks.withScope).not.toHaveBeenCalled();
    expect(sentryMocks.withIsolationScope).not.toHaveBeenCalled();
    expect(sentryMocks.startSpan).not.toHaveBeenCalled();
    expect(sentryMocks.startNewTrace).not.toHaveBeenCalled();
    expect(sentryMocks.continueTrace).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
    expect(storage.get).not.toHaveBeenCalled();
  });

  it('captures only internal failures with scope work, mechanism, and bounded flush', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    const setTag = vi.spyOn(Sentry.Scope.prototype, 'setTag');
    class FailureProbeDurableObject {
      readonly ctx: unknown;
      readonly env: unknown;

      constructor(ctx: unknown, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }

      forbidden(): never {
        throw new TRPCError({ code: 'FORBIDDEN' });
      }

      rpcFailure(): never {
        throw new TypeError('internal-rpc-failure');
      }

      rpcRejectsUndefined(): Promise<void> {
        return Promise.reject();
      }

      fetch(): never {
        throw new SyntaxError('fetch-failure');
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      FailureProbeDurableObject as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => FailureProbeDurableObject;
    const flushes: Promise<unknown>[] = [];
    const waitUntil = vi.fn((promise: Promise<unknown>) => {
      flushes.push(promise);
    });
    const ctx = {
      id: { name: 'workspace_failure' },
      waitUntil,
    } as unknown as DurableObjectState;
    const instance = new Instrumented(ctx, telemetryEnv as Env);
    capture.mockClear();
    setTag.mockClear();
    waitUntil.mockClear();
    for (const mock of [
      sentryMocks.instrument,
      sentryMocks.withScope,
      sentryMocks.withIsolationScope,
    ]) {
      mock.mockClear();
    }

    expect(() => instance.forbidden()).toThrow();
    expect(sentryMocks.withScope).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();

    const rpcError = (() => {
      try {
        instance.rpcFailure();
      } catch (error) {
        return error;
      }
      throw new Error('Expected rpcFailure to throw');
    })();
    expect(sentryMocks.withScope).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenLastCalledWith(rpcError, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(setTag).not.toHaveBeenCalled();
    expect(waitUntil).toHaveBeenCalledTimes(1);

    await expect(instance.rpcRejectsUndefined()).rejects.toThrow('undefined');
    expect(sentryMocks.withScope).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(setTag).toHaveBeenCalledWith('rpcMethod', 'rpcRejectsUndefined');
    expect(waitUntil).toHaveBeenCalledTimes(2);

    expect(() => instance.fetch()).toThrow('fetch-failure');
    expect(capture).toHaveBeenCalledTimes(3);
    expect(setTag).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(3);
    await Promise.all(flushes);
    expect(sentryMocks.instrument).not.toHaveBeenCalled();
  });

  it('contains a rejected Sentry flush when capturing a Durable Object failure', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    const failure = new TypeError('internal-rpc-failure');
    class RejectedFlushProbeDurableObject extends ProbeDurableObject {
      fail(): never {
        throw failure;
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      RejectedFlushProbeDurableObject as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => RejectedFlushProbeDurableObject;
    const flushes: Promise<unknown>[] = [];
    const waitUntil = vi.fn((promise: Promise<unknown>) => {
      flushes.push(promise);
    });
    const ctx = {
      id: { name: 'workspace_rejected_flush' },
      waitUntil,
    } as unknown as DurableObjectState;
    const instance = new Instrumented(ctx, telemetryEnv as Env);
    const client = Sentry.getClient();
    expect(client).toBeDefined();
    const flush = vi.spyOn(client!, 'flush').mockRejectedValue(new Error('flush-failed'));
    capture.mockClear();
    waitUntil.mockClear();

    let caught: unknown;
    try {
      instance.fail();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(failure);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledWith(2000);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(failure, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(flushes).toHaveLength(1);
    await expect(flushes[0]).resolves.toBe(false);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('filters component-specific exclusions through Durable Object capture', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    class ContainerProbeDurableObject {
      interrupted(): never {
        throw new ContainersLaunchInterruptedError();
      }

      failed(): never {
        throw new Error('container-lease-failure');
      }
    }
    class SessionProbeDurableObject {
      interrupted(): never {
        throw new ContainersLaunchInterruptedError();
      }
    }
    const ContainerInstrumented = instrumentCloudAgentDurableObject(
      ContainerProbeDurableObject as never,
      'sandbox-container'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => ContainerProbeDurableObject;
    const SessionInstrumented = instrumentCloudAgentDurableObject(
      SessionProbeDurableObject as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => SessionProbeDurableObject;
    const flushes: Promise<unknown>[] = [];
    const waitUntil = vi.fn((promise: Promise<unknown>) => {
      flushes.push(promise);
    });
    const ctx = {
      id: { name: 'workspace_component_filter' },
      waitUntil,
    } as unknown as DurableObjectState;
    const container = new ContainerInstrumented(ctx, telemetryEnv as Env);
    const session = new SessionInstrumented(ctx, telemetryEnv as Env);
    capture.mockClear();
    waitUntil.mockClear();
    sentryMocks.withScope.mockClear();

    const cancellation = (() => {
      try {
        container.interrupted();
      } catch (error) {
        return error;
      }
      throw new Error('Expected interrupted to throw');
    })();
    expect(cancellation).toBeInstanceOf(ContainersLaunchInterruptedError);
    expect(sentryMocks.withScope).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();

    const containerError = (() => {
      try {
        container.failed();
      } catch (error) {
        return error;
      }
      throw new Error('Expected failed to throw');
    })();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(containerError, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(waitUntil).toHaveBeenCalledTimes(1);

    const sessionCancellation = (() => {
      try {
        session.interrupted();
      } catch (error) {
        return error;
      }
      throw new Error('Expected session interrupted to throw');
    })();
    expect(sessionCancellation).toBeInstanceOf(ContainersLaunchInterruptedError);
    expect(sentryMocks.withScope).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenLastCalledWith(sessionCancellation, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(waitUntil).toHaveBeenCalledTimes(2);
    await Promise.all(flushes);
  });

  it('isolates shared options by active Durable Object instance and component', async () => {
    installInstrumentMock();
    class ContextProbeDurableObject extends ProbeDurableObject {
      async observe(
        options: Sentry.CloudflareOptions,
        error: Error,
        waitFor?: Promise<void>
      ): Promise<ErrorEvent | null> {
        if (waitFor) await waitFor;
        const event = await options.beforeSend?.(
          {
            type: undefined,
            exception: { values: [{ type: 'Error', value: 'private-value' }] },
          },
          { originalException: error }
        );
        return event ?? null;
      }
    }
    const SessionProbe = instrumentCloudAgentDurableObject(
      ContextProbeDurableObject as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => ContextProbeDurableObject;
    const SandboxProbe = instrumentCloudAgentDurableObject(
      ContextProbeDurableObject as never,
      'sandbox-control'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => ContextProbeDurableObject;
    const env = telemetryEnv as Env;
    const session = new SessionProbe(
      { id: { name: 'private-owner:workspace_one' } } as DurableObjectState,
      env
    );
    const sandbox = new SandboxProbe({ id: { name: 'sandbox_one' } } as DurableObjectState, env);
    const options = Sentry.getClient()?.getOptions() as Sentry.CloudflareOptions;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const sessionCall = session.observe(options, new Error('session failure'), gate);
    const sandboxCall = sandbox.observe(options, new Error('sandbox failure'), gate);
    release();
    const [sessionEvent, sandboxEvent] = await Promise.all([sessionCall, sandboxCall]);
    expect(sessionEvent).not.toBeNull();
    expect(sandboxEvent).not.toBeNull();
    expect(sessionEvent?.contexts?.cloud_agent).toMatchObject({
      component: 'session',
      sessionId: 'workspace_one',
    });
    expect(sandboxEvent?.contexts?.cloud_agent).toMatchObject({
      component: 'sandbox-control',
      sandboxId: 'sandbox_one',
    });
  });

  it('propagates Durable Object context during construction', async () => {
    installInstrumentMock();
    let constructionEvent: Promise<ErrorEvent | null> | undefined;
    class ConstructorProbeDurableObject extends ProbeDurableObject {
      constructor(ctx: DurableObjectState, env: Env) {
        super(ctx, env);
        const options = Sentry.getClient()?.getOptions() as Sentry.CloudflareOptions;
        constructionEvent = Promise.resolve(
          options.beforeSend?.(
            {
              type: undefined,
              exception: { values: [{ type: 'Error', value: 'private-value' }] },
            },
            { originalException: new Error('constructor failure') }
          ) ?? null
        );
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      ConstructorProbeDurableObject as never,
      'sandbox-control'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => ConstructorProbeDurableObject;
    new Instrumented(
      { id: { name: 'sandbox_constructor' } } as DurableObjectState,
      telemetryEnv as Env
    );
    const event = await constructionEvent;
    expect(event?.contexts?.cloud_agent).toMatchObject({
      component: 'sandbox-control',
      sandboxId: 'sandbox_constructor',
    });
  });

  it('captures a detached method rejection passed to waitUntil', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    const setTag = vi.spyOn(Sentry.Scope.prototype, 'setTag');
    const failure = new TypeError('wait-until-background-failure');
    class WaitUntilProbeDurableObject {
      readonly ctx: DurableObjectState;
      readonly env: unknown;

      constructor(ctx: DurableObjectState, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }

      async background(): Promise<never> {
        throw failure;
      }

      async scheduleBackground(): Promise<string> {
        this.ctx.waitUntil(this.background());
        return 'scheduled';
      }

      async scheduleThenBackground(): Promise<string> {
        this.ctx.waitUntil(this.background().then(() => 'done'));
        return 'scheduled';
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      WaitUntilProbeDurableObject as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => WaitUntilProbeDurableObject;
    const waitUntil = vi.fn((promise: Promise<unknown>) => {
      // The runtime consumes waitUntil promises through the intrinsic `then`,
      // which requires a native promise with the Promise internal slot. The
      // rejection itself is handled there without propagating out of the outer
      // method.
      void Promise.prototype.then.call(promise, undefined, () => {});
    });
    const ctx = {
      id: { name: 'workspace_wait_until' },
      waitUntil,
    } as unknown as DurableObjectState;
    const instance = new Instrumented(ctx, telemetryEnv as Env);
    await expect(instance.scheduleBackground()).resolves.toBe('scheduled');
    await Promise.resolve();
    expect(waitUntil).toHaveBeenCalled();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(failure, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(setTag).not.toHaveBeenCalled();

    capture.mockClear();
    waitUntil.mockClear();
    await expect(instance.scheduleThenBackground()).resolves.toBe('scheduled');
    await Promise.resolve();
    await Promise.resolve();
    expect(waitUntil).toHaveBeenCalled();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(failure, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(setTag).not.toHaveBeenCalled();
  });

  it('reports a shared nested promise passed to waitUntil even when another call catches it', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    const setTag = vi.spyOn(Sentry.Scope.prototype, 'setTag');
    const failure = new TypeError('shared-wait-until-failure');
    const gate = Promise.withResolvers<never>();
    class SharedWaitUntilProbeDurableObject {
      readonly ctx: DurableObjectState;
      readonly env: unknown;

      constructor(ctx: DurableObjectState, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }

      background(): Promise<never> {
        return gate.promise;
      }

      async scheduleAndCatch(): Promise<string> {
        const scheduled = this.background();
        this.ctx.waitUntil(scheduled);
        const caught = this.background();
        try {
          await caught;
        } catch {
          return 'caught';
        }
        return 'unreachable';
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      SharedWaitUntilProbeDurableObject as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => SharedWaitUntilProbeDurableObject;
    const waitUntil = vi.fn();
    const ctx = {
      id: { name: 'workspace_shared_wait_until' },
      waitUntil,
    } as unknown as DurableObjectState;
    const instance = new Instrumented(ctx, telemetryEnv as Env);

    const call = instance.scheduleAndCatch();
    expect(waitUntil).toHaveBeenCalledTimes(1);
    const scheduled = waitUntil.mock.calls[0]?.[0] as Promise<unknown>;
    expect(scheduled).toBeInstanceOf(Promise);
    expect(() => Promise.prototype.then.call(scheduled, undefined, () => {})).not.toThrow();
    gate.reject(failure);
    await expect(call).resolves.toBe('caught');
    await Promise.resolve();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(failure, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(setTag).not.toHaveBeenCalled();
  });

  it('reports a raw shared waitUntil promise even when another call catches it', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    const setTag = vi.spyOn(Sentry.Scope.prototype, 'setTag');
    const failure = new TypeError('raw-shared-wait-until-failure');
    const gate = Promise.withResolvers<never>();
    class RawSharedWaitUntilProbeDurableObject {
      readonly ctx: DurableObjectState;
      readonly env: unknown;
      readonly pending = gate.promise;

      constructor(ctx: DurableObjectState, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }

      background(): Promise<never> {
        return this.pending;
      }

      async scheduleAndCatch(): Promise<string> {
        void this.background();
        this.ctx.waitUntil(this.pending);
        const caught = this.background();
        try {
          await caught;
        } catch {
          return 'caught';
        }
        return 'unreachable';
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      RawSharedWaitUntilProbeDurableObject as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => RawSharedWaitUntilProbeDurableObject;
    const waitUntil = vi.fn();
    const ctx = {
      id: { name: 'workspace_raw_shared_wait_until' },
      waitUntil,
    } as unknown as DurableObjectState;
    const instance = new Instrumented(ctx, telemetryEnv as Env);

    const call = instance.scheduleAndCatch();
    expect(waitUntil).toHaveBeenCalledTimes(1);
    const scheduled = waitUntil.mock.calls[0]?.[0] as Promise<unknown>;
    expect(scheduled).toBe(instance.pending);
    expect(scheduled).toBeInstanceOf(Promise);
    expect(() => Promise.prototype.then.call(scheduled, undefined, () => {})).not.toThrow();
    gate.reject(failure);
    await expect(call).resolves.toBe('caught');
    await Promise.resolve();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(failure, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(setTag).not.toHaveBeenCalled();
  });

  it('captures a detached custom thenable rejection consumed by waitUntil once', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    const setTag = vi.spyOn(Sentry.Scope.prototype, 'setTag');
    const failure = new TypeError('wait-until-custom-thenable-failure');
    let thenCalls = 0;
    const customThenable: PromiseLike<never> = {
      then(onFulfilled, onRejected) {
        thenCalls += 1;
        return Promise.reject(failure).then(onFulfilled, onRejected);
      },
    };
    class CustomThenableWaitUntilProbeDurableObject {
      readonly ctx: DurableObjectState;
      readonly env: unknown;

      constructor(ctx: DurableObjectState, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }

      backgroundThenable(): PromiseLike<never> {
        return customThenable;
      }

      async scheduleCustomThenable(): Promise<string> {
        this.ctx.waitUntil(this.backgroundThenable() as unknown as Promise<unknown>);
        return 'scheduled';
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      CustomThenableWaitUntilProbeDurableObject as never,
      'session'
    ) as unknown as new (
      ctx: DurableObjectState,
      env: Env
    ) => CustomThenableWaitUntilProbeDurableObject;
    const waitUntil = vi.fn();
    const ctx = {
      id: { name: 'workspace_custom_thenable_wait_until' },
      waitUntil,
    } as unknown as DurableObjectState;
    const instance = new Instrumented(ctx, telemetryEnv as Env);

    await expect(instance.scheduleCustomThenable()).resolves.toBe('scheduled');
    expect(waitUntil).toHaveBeenCalledTimes(1);
    const scheduled = waitUntil.mock.calls[0]?.[0] as PromiseLike<unknown>;
    expect(scheduled).toBeDefined();
    expect(scheduled).not.toBe(customThenable);
    expect(thenCalls).toBe(0);
    expect(capture).not.toHaveBeenCalled();

    const observed = await new Promise<unknown>(resolve => {
      scheduled.then(
        () => resolve('fulfilled'),
        reason => resolve(reason)
      );
    });
    expect(observed).toBe(failure);
    expect(thenCalls).toBe(1);
    await Promise.resolve();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(failure, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(setTag).not.toHaveBeenCalled();
    expect(rpcMethodForError(failure)).toBeUndefined();
  });

  it('captures observed waitUntil rejections as detached when the outer method recovers', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    const setTag = vi.spyOn(Sentry.Scope.prototype, 'setTag');
    class ObservedWaitUntilProbeDurableObject {
      readonly ctx: DurableObjectState;
      readonly env: unknown;
      readonly gates: Array<PromiseWithResolvers<never>> = [];

      constructor(ctx: DurableObjectState, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }

      background(): Promise<never> {
        const gate = Promise.withResolvers<never>();
        this.gates.push(gate);
        return gate.promise;
      }

      async scheduleThenCatch(): Promise<string> {
        const pending = this.background();
        this.ctx.waitUntil(pending);
        try {
          await pending;
        } catch {
          return 'recovered';
        }
        return 'unreachable';
      }

      async catchThenSchedule(): Promise<string> {
        const pending = this.background();
        const recovered = pending.catch(() => 'recovered');
        this.ctx.waitUntil(pending);
        return await recovered;
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      ObservedWaitUntilProbeDurableObject as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => ObservedWaitUntilProbeDurableObject;
    const waitUntil = vi.fn();
    const ctx = {
      id: { name: 'workspace_observed_wait_until' },
      waitUntil,
    } as unknown as DurableObjectState;
    const instance = new Instrumented(ctx, telemetryEnv as Env);
    const assertNativePromise = (value: unknown) => {
      expect(value).toBeInstanceOf(Promise);
      expect(() => Promise.prototype.then.call(value, undefined, () => {})).not.toThrow();
    };

    const scheduleFirstError = new TypeError('schedule-then-catch-failure');
    const scheduleFirst = instance.scheduleThenCatch();
    expect(waitUntil).toHaveBeenCalledTimes(1);
    assertNativePromise(waitUntil.mock.calls[0]?.[0]);
    instance.gates[0]?.reject(scheduleFirstError);
    await expect(scheduleFirst).resolves.toBe('recovered');
    await Promise.resolve();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(scheduleFirstError, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(setTag).not.toHaveBeenCalled();

    capture.mockClear();
    setTag.mockClear();
    waitUntil.mockClear();

    const catchFirstError = new TypeError('catch-then-schedule-failure');
    const catchFirst = instance.catchThenSchedule();
    expect(waitUntil).toHaveBeenCalledTimes(1);
    assertNativePromise(waitUntil.mock.calls[0]?.[0]);
    instance.gates[1]?.reject(catchFirstError);
    await expect(catchFirst).resolves.toBe('recovered');
    await Promise.resolve();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(catchFirstError, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(setTag).not.toHaveBeenCalled();
  });

  it('captures a propagated observed waitUntil rejection once with outer RPC attribution', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    const failure = new TypeError('observed-wait-until-propagation-failure');
    let rejectBackground!: (error: unknown) => void;
    class PropagatingWaitUntilProbeDurableObject {
      readonly ctx: DurableObjectState;
      readonly env: unknown;

      constructor(ctx: DurableObjectState, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }

      background(): Promise<never> {
        return new Promise<never>((_resolve, reject) => {
          rejectBackground = reject;
        });
      }

      async scheduleThenPropagate(): Promise<never> {
        const pending = this.background();
        this.ctx.waitUntil(pending);
        return await pending;
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      PropagatingWaitUntilProbeDurableObject as never,
      'session'
    ) as unknown as new (
      ctx: DurableObjectState,
      env: Env
    ) => PropagatingWaitUntilProbeDurableObject;
    const waitUntil = vi.fn();
    const ctx = {
      id: { name: 'workspace_propagating_wait_until' },
      waitUntil,
    } as unknown as DurableObjectState;
    const instance = new Instrumented(ctx, telemetryEnv as Env);

    const call = instance.scheduleThenPropagate();
    rejectBackground(failure);
    await expect(call).rejects.toBe(failure);
    await Promise.resolve();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(failure, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(rpcMethodForError(failure)).toBe('scheduleThenPropagate');
  });

  it('does not report a caught nested rejection that was not passed to waitUntil', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    const failure = new TypeError('unreported-caught-failure');
    let rejectBackground!: (error: unknown) => void;
    class CaughtWaitUntilProbeDurableObject {
      readonly ctx: DurableObjectState;
      readonly env: unknown;

      constructor(ctx: DurableObjectState, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }

      background(): Promise<never> {
        return new Promise<never>((_resolve, reject) => {
          rejectBackground = reject;
        });
      }

      async catchWithoutScheduling(): Promise<string> {
        const pending = this.background();
        try {
          await pending;
        } catch {
          return 'caught';
        }
        return 'unreachable';
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      CaughtWaitUntilProbeDurableObject as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => CaughtWaitUntilProbeDurableObject;
    const waitUntil = vi.fn();
    const ctx = {
      id: { name: 'workspace_caught_wait_until' },
      waitUntil,
    } as unknown as DurableObjectState;
    const instance = new Instrumented(ctx, telemetryEnv as Env);

    const call = instance.catchWithoutScheduling();
    rejectBackground(failure);
    await expect(call).resolves.toBe('caught');
    await Promise.resolve();
    expect(capture).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('captures a rejected waitUntil promise chain started during construction', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    const failure = new TypeError('startup-reconcile-failure');
    class StartupWaitUntilProbe {
      readonly ctx: DurableObjectState;
      readonly env: unknown;

      constructor(ctx: DurableObjectState, env: unknown) {
        this.ctx = ctx;
        this.env = env;
        ctx.waitUntil(
          Promise.resolve().then(() => {
            throw failure;
          })
        );
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      StartupWaitUntilProbe as never,
      'sandbox-control'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => StartupWaitUntilProbe;
    const waitUntil = vi.fn((promise: Promise<unknown>) => {
      void Promise.prototype.then.call(promise, undefined, () => {});
    });
    const ctx = {
      id: { name: 'sandbox_startup_wait_until' },
      waitUntil,
    } as unknown as DurableObjectState;
    new Instrumented(ctx, telemetryEnv as Env);
    await Promise.resolve();
    await Promise.resolve();
    // One call schedules the startup chain; the second schedules its capture flush.
    expect(waitUntil).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(failure, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
  });

  it('captures a detached method rejection started during fresh class construction', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    const setTag = vi.spyOn(Sentry.Scope.prototype, 'setTag');
    const failure = new TypeError('constructor-detached-method-failure');
    class ConstructorDetachedProbe {
      readonly ctx: DurableObjectState;
      readonly env: unknown;

      constructor(ctx: DurableObjectState, env: unknown) {
        this.ctx = ctx;
        this.env = env;
        void this.background();
      }

      async background(): Promise<never> {
        throw failure;
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      ConstructorDetachedProbe as never,
      'sandbox-control'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => ConstructorDetachedProbe;
    const waitUntil = vi.fn();
    const ctx = {
      id: { name: 'sandbox_constructor_detached' },
      waitUntil,
    } as unknown as DurableObjectState;
    new Instrumented(ctx, telemetryEnv as Env);
    await Promise.resolve();
    await Promise.resolve();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(failure, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(setTag).not.toHaveBeenCalled();
    expect(rpcMethodForError(failure)).toBeUndefined();
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('unwraps a constructor method promise passed to blockConcurrencyWhile', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    const setTag = vi.spyOn(Sentry.Scope.prototype, 'setTag');
    const failure = new TypeError('constructor-block-concurrency-failure');
    class BlockConcurrencyProbe {
      readonly ctx: DurableObjectState;
      readonly env: unknown;

      constructor(ctx: DurableObjectState, env: unknown) {
        this.ctx = ctx;
        this.env = env;
        void ctx.blockConcurrencyWhile(() => this.initializeStorage());
      }

      async initializeStorage(): Promise<never> {
        throw failure;
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      BlockConcurrencyProbe as never,
      'sandbox-control'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => BlockConcurrencyProbe;
    const waitUntil = vi.fn();
    const receivedPromises: Promise<unknown>[] = [];
    const blockConcurrencyWhile = vi.fn((callback: () => Promise<unknown>) => {
      const promise = callback();
      // Native Promise-consuming APIs require the Promise internal slot.
      expect(() => Promise.prototype.then.call(promise, undefined, () => {})).not.toThrow();
      receivedPromises.push(promise);
      return promise;
    });
    const ctx = {
      id: { name: 'sandbox_constructor_block_concurrency' },
      waitUntil,
      blockConcurrencyWhile,
    } as unknown as DurableObjectState;
    new Instrumented(ctx, telemetryEnv as Env);
    await Promise.resolve();
    await Promise.resolve();
    expect(receivedPromises).toHaveLength(1);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(failure, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(setTag).not.toHaveBeenCalled();
    expect(rpcMethodForError(failure)).toBeUndefined();
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('captures synchronous Durable Object construction failures', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    const setTag = vi.spyOn(Sentry.Scope.prototype, 'setTag');
    const failure = new TypeError('constructor-failure');
    class ThrowingConstructorDurableObject extends ProbeDurableObject {
      constructor(ctx: DurableObjectState, env: Env) {
        super(ctx, env);
        throw failure;
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      ThrowingConstructorDurableObject as never,
      'sandbox-control'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => ThrowingConstructorDurableObject;
    const flushes: Promise<unknown>[] = [];
    const waitUntil = vi.fn((promise: Promise<unknown>) => {
      flushes.push(promise);
    });
    const ctx = {
      id: { name: 'sandbox_constructor_failure' },
      waitUntil,
    } as unknown as DurableObjectState;
    let thrown: unknown;
    try {
      new Instrumented(ctx, telemetryEnv as Env);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(failure);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(failure, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
    expect(setTag).not.toHaveBeenCalled();
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(flushes);
  });

  it('wraps own built-in handler fields after target and subclass construction', async () => {
    installInstrumentMock();
    const capture = vi
      .spyOn(Sentry.Scope.prototype, 'captureException')
      .mockImplementation(() => 'event-id');
    class FieldProbeDurableObject extends ProbeDurableObject {
      fetch = (): never => {
        throw new SyntaxError('field-fetch-failure');
      };
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      FieldProbeDurableObject as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => FieldProbeDurableObject;
    const waitUntil = vi.fn();
    const ctx = {
      id: { name: 'workspace_field' },
      waitUntil,
    } as unknown as DurableObjectState;
    const direct = new Instrumented(ctx, telemetryEnv as Env);
    const directError = (() => {
      try {
        direct.fetch();
      } catch (error) {
        return error;
      }
      throw new Error('Expected direct fetch to throw');
    })();
    expect(directError).toBeInstanceOf(SyntaxError);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenLastCalledWith(directError, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });

    capture.mockClear();
    class SubclassFieldProbe extends Instrumented {
      fetch = (): never => {
        throw new RangeError('subclass-field-fetch-failure');
      };
    }
    const subclass = new SubclassFieldProbe(ctx, telemetryEnv as Env);
    await Promise.resolve();
    const subclassError = (() => {
      try {
        subclass.fetch();
      } catch (error) {
        return error;
      }
      throw new Error('Expected subclass fetch to throw');
    })();
    expect(subclassError).toBeInstanceOf(RangeError);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenLastCalledWith(subclassError, {
      mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
    });
  });

  it('reads the active Durable Object context through shared Worker options', async () => {
    installInstrumentMock();
    const workerOptions = cloudAgentSentryOptions(telemetryEnv);
    class SharedWorkerOptionsProbe extends ProbeDurableObject {
      async observe(options: Sentry.CloudflareOptions): Promise<ErrorEvent | null> {
        const event = await options.beforeSend?.(
          {
            type: undefined,
            exception: { values: [{ type: 'Error', value: 'private-value' }] },
          },
          { originalException: new Error('session failure') }
        );
        return event ?? null;
      }
    }
    const Instrumented = instrumentCloudAgentDurableObject(
      SharedWorkerOptionsProbe as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => SharedWorkerOptionsProbe;
    const session = new Instrumented(
      { id: { name: 'private-owner:workspace_shared' } } as DurableObjectState,
      telemetryEnv as Env
    );
    const event = await session.observe(workerOptions);
    expect(event?.contexts?.cloud_agent).toMatchObject({
      component: 'session',
      sessionId: 'workspace_shared',
    });
  });

  it('reads the active Worker context through shared Durable Object options', async () => {
    installInstrumentMock();
    invalidateDurableObjectSentryOptionsCache();
    class SharedDurableObjectOptionsProbe extends ProbeDurableObject {}
    const Instrumented = instrumentCloudAgentDurableObject(
      SharedDurableObjectOptionsProbe as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => SharedDurableObjectOptionsProbe;
    new Instrumented(
      { id: { name: 'workspace_worker' } } as DurableObjectState,
      telemetryEnv as Env
    );
    const durableObjectOptions = Sentry.getClient()?.getOptions() as Sentry.CloudflareOptions;
    let workerEvent: ErrorEvent | null | undefined;
    const worker = instrumentCloudAgentWorker({
      async fetch(_request: Request, _env: Env, _ctx: ExecutionContext) {
        workerEvent = await durableObjectOptions.beforeSend?.(
          {
            type: undefined,
            contexts: { cloud_agent: { component: 'session', sessionId: 'private-stale' } },
            exception: { values: [{ type: 'Error', value: 'private-value' }] },
          },
          { originalException: new Error('worker failure') }
        );
        return new Response('ok');
      },
      async queue() {},
      async scheduled() {},
    });
    const { ctx, pending } = executionContext();
    await worker.fetch(new Request('https://worker.example/shared'), telemetryEnv as Env, ctx);
    await Promise.all(pending);
    expect(workerEvent?.contexts?.cloud_agent).toMatchObject({ component: 'worker' });
  });

  it('caches Durable Object Sentry options with expiry, bounds, and invalidation', () => {
    installInstrumentMock();
    invalidateDurableObjectSentryOptionsCache();
    class OptionsCacheProbeDurableObject extends ProbeDurableObject {}
    const Instrumented = instrumentCloudAgentDurableObject(
      OptionsCacheProbeDurableObject as never,
      'session'
    ) as unknown as new (ctx: DurableObjectState, env: Env) => OptionsCacheProbeDurableObject;
    const ctx = { id: { name: 'workspace_cache' } } as DurableObjectState;
    const env = telemetryEnv as Env;
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const build = (versionEnv: Env) => {
      clearCachedClient();
      new Instrumented(ctx, versionEnv);
      const options = sentryMocks.init.mock.calls.at(-1)?.[0] as
        | Sentry.CloudflareOptions
        | undefined;
      expect(options).toBeDefined();
      return options!;
    };
    try {
      const first = build(env);
      expect(build({ ...env }).beforeSend).toBe(first.beforeSend);
      invalidateDurableObjectSentryOptionsCache();
      const afterInvalidation = build(env);
      expect(afterInvalidation.beforeSend).not.toBe(first.beforeSend);
      now.mockReturnValue(1_000 + 60_001);
      const afterExpiry = build(env);
      expect(afterExpiry.beforeSend).not.toBe(afterInvalidation.beforeSend);
      invalidateDurableObjectSentryOptionsCache();
      const fixedNow = 200_000;
      now.mockReturnValue(fixedNow);
      const oldest = build({ ...env, CF_VERSION_METADATA: { id: 'release-0' } });
      for (let index = 1; index < 17; index += 1) {
        build({ ...env, CF_VERSION_METADATA: { id: `release-${index}` } });
      }
      expect(build({ ...env, CF_VERSION_METADATA: { id: 'release-0' } }).beforeSend).not.toBe(
        oldest.beforeSend
      );
    } finally {
      now.mockRestore();
      invalidateDurableObjectSentryOptionsCache();
    }
  });

  it('caches parsed Sentry configuration with expiry, bounds, and invalidation', () => {
    invalidateSentryConfigCache();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const first = getSentryConfig(telemetryEnv);
      expect(getSentryConfig({ ...telemetryEnv })).toBe(first);
      invalidateSentryConfigCache();
      const afterInvalidation = getSentryConfig(telemetryEnv);
      expect(afterInvalidation).not.toBe(first);
      now.mockReturnValue(1_000 + 60_001);
      const afterExpiry = getSentryConfig(telemetryEnv);
      expect(afterExpiry).not.toBe(afterInvalidation);
      for (let index = 0; index < 64; index += 1) {
        getSentryConfig({
          CLOUD_AGENT_SENTRY_DSN: telemetryEnv.CLOUD_AGENT_SENTRY_DSN,
          CLOUD_AGENT_SENTRY_ENVIRONMENT: `env-${index}`,
        });
      }
      expect(getSentryConfig(telemetryEnv)).not.toBe(afterExpiry);
    } finally {
      now.mockRestore();
    }
  });

  it('parses a repeated Sentry configuration only once', () => {
    invalidateSentryConfigCache();
    const OriginalURL = URL;
    let parses = 0;
    vi.stubGlobal(
      'URL',
      new Proxy(OriginalURL, {
        construct(target, args) {
          parses += 1;
          return Reflect.construct(target, args);
        },
      })
    );
    try {
      const first = getSentryConfig(telemetryEnv);
      for (let index = 0; index < 10; index += 1) {
        expect(getSentryConfig({ ...telemetryEnv })).toBe(first);
      }
      expect(parses).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
