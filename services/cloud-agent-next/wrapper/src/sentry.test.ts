import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import type { ErrorEvent } from '@sentry/core';
import { getClient } from '@sentry/bun';
import { createControlPlaneLifecycle, runControlPlaneWrapper } from './control-plane/main.js';
import { CONTROL_PLANE_ALLOCATION_ID_ENV } from '../../src/shared/control-plane-protocol.js';
import { createWrapperSentryReporter, WRAPPER_SENTRY_FLUSH_TIMEOUT_MS } from './sentry.js';

async function memoryReporter(flush: () => Promise<boolean> = async () => true) {
  const events: ErrorEvent[] = [];
  const logs: string[] = [];
  const reporter = await createWrapperSentryReporter({
    env: {
      CLOUD_AGENT_SENTRY_DSN: 'https://public@o1.ingest.sentry.io/42',
      CLOUD_AGENT_SENTRY_ENVIRONMENT: 'test',
    },
    log: message => logs.push(message),
    transport: () => ({
      send: async envelope => {
        for (const [header, payload] of envelope[1]) {
          if (header.type === 'event') events.push(payload as ErrorEvent);
        }
        return { statusCode: 200 };
      },
      flush,
    }),
  });
  return { reporter, events, logs };
}

describe('wrapper Sentry reporter', () => {
  it('captures the original exception and only safe per-capture metadata', async () => {
    const { reporter, events, logs } = await memoryReporter();
    const error = new TypeError('Wrapper crash private-error-message');
    Object.assign(error, { request: { authorization: 'private-token' }, env: 'private-env' });
    const eventId = reporter.capture(error, {
      operation: 'uncaught_exception',
      allocationId: 'allocation_one',
      providerInstanceId: 'sandbox_one',
      wrapperInstanceId: '65a7e4f8-df0f-4004-9439-226575a28c3c',
      exitCode: 1,
    });
    await reporter.flush();

    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event?.event_id).toBe(eventId);
    expect(event?.environment).toBe('test');
    expect(event?.exception?.values?.[0]?.type).toBe('TypeError');
    expect(event?.exception?.values?.[0]?.stacktrace?.frames?.length).toBeGreaterThan(0);
    expect(event?.contexts?.cloud_agent).toEqual({
      component: 'wrapper',
      operation: 'uncaught_exception',
      allocationId: 'allocation_one',
      providerInstanceId: 'sandbox_one',
      wrapperInstanceId: '65a7e4f8-df0f-4004-9439-226575a28c3c',
      exitCode: 1,
      errorClass: 'TypeError',
    });
    expect(event).not.toHaveProperty('request');
    expect(event).not.toHaveProperty('user');
    expect(event).not.toHaveProperty('extra');
    expect(event).not.toHaveProperty('breadcrumbs');
    expect(JSON.stringify(event)).not.toContain('private-token');
    expect(JSON.stringify(event)).not.toContain('private-env');
    expect(JSON.stringify(event)).not.toContain('private-error-message');
    expect(logs).toEqual([`wrapper Sentry eventId=${eventId} operation=uncaught_exception`]);
  });

  it('does not retain one session or allocation in the next capture', async () => {
    const { reporter, events } = await memoryReporter();
    reporter.capture(new Error('First'), {
      operation: 'startup',
      sessionId: 'agent_one',
      wrapperRunId: 'run_one',
      exitCode: 1,
    });
    reporter.capture(new Error('Second'), {
      operation: 'unhandled_rejection',
      allocationId: 'allocation_two',
    });
    await reporter.flush();
    expect(events).toHaveLength(2);
    expect(events[0]?.contexts?.cloud_agent).toMatchObject({
      sessionId: 'agent_one',
      wrapperRunId: 'run_one',
    });
    expect(events[1]?.contexts?.cloud_agent).toEqual({
      component: 'wrapper',
      operation: 'unhandled_rejection',
      allocationId: 'allocation_two',
      errorClass: 'Error',
    });
  });

  it('does not serialize non-Error rejection objects', async () => {
    const { reporter, events } = await memoryReporter();
    reporter.capture(
      { request: { authorization: 'private-token' }, prompt: 'private-prompt' },
      { operation: 'unhandled_rejection' }
    );
    await reporter.flush();
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('private-token');
    expect(JSON.stringify(events)).not.toContain('private-prompt');
  });

  it('sends class, cause chain, and SQLSTATE facts without the raw message', async () => {
    // The wrapper bundles the shared sanitizer without the database driver, so a
    // fixture with the pg and Drizzle shapes is the boundary this test covers.
    class DatabaseError extends Error {
      readonly code: string;

      constructor(code: string) {
        super('private-database-message');
        this.name = 'error';
        this.code = code;
      }
    }
    class DrizzleQueryError extends Error {
      constructor(cause: unknown) {
        super('Failed query: select private-column\nparams: private-param');
        this.cause = cause;
      }
    }

    const { reporter, events } = await memoryReporter();
    reporter.capture(new DrizzleQueryError(new DatabaseError('40001')), {
      operation: 'unhandled_rejection',
    });
    await reporter.flush();

    expect(events).toHaveLength(1);
    expect(events[0]?.contexts?.cloud_agent).toEqual({
      component: 'wrapper',
      operation: 'unhandled_rejection',
      errorClass: 'DrizzleQueryError',
      causeClasses: 'DatabaseError',
      sqlState: '40001',
    });
    expect(events[0]?.fingerprint).toEqual(['pg', '40001', 'unhandled_rejection']);
    expect(JSON.stringify(events)).not.toContain('private-');
  });

  it('does not install global crash handlers or send a duplicate original Error', async () => {
    const uncaughtListeners = process.listeners('uncaughtException');
    const rejectionListeners = process.listeners('unhandledRejection');
    const sigtermListeners = process.listeners('SIGTERM');
    const globalClient = getClient();
    const vercel = process.env.VERCEL;
    process.env.VERCEL = '1';
    let memory: Awaited<ReturnType<typeof memoryReporter>>;
    try {
      memory = await memoryReporter();
    } finally {
      if (vercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = vercel;
    }
    const { reporter, events } = memory;
    expect(process.listeners('uncaughtException')).toEqual(uncaughtListeners);
    expect(process.listeners('unhandledRejection')).toEqual(rejectionListeners);
    expect(process.listeners('SIGTERM')).toEqual(sigtermListeners);
    // The v11 NodeClient constructor adds one `beforeExit` flush listener. It is not
    // a crash handler and the wrapper never leaves the process through normal exit.
    expect(getClient()).toBe(globalClient);
    const error = new Error('Wrapper crash');
    reporter.capture(error, { operation: 'uncaught_exception', exitCode: 1 });
    reporter.capture(error, { operation: 'startup', exitCode: 1 });
    await reporter.flush();
    expect(events).toHaveLength(1);
  });

  it('uses the baked wrapper release instead of generic Worker or session release env', async () => {
    const sentryGlobal: typeof globalThis & { SENTRY_RELEASE?: { id?: string } } = globalThis;
    const originalGlobal = sentryGlobal.SENTRY_RELEASE;
    const originalEnv = process.env.SENTRY_RELEASE;
    try {
      sentryGlobal.SENTRY_RELEASE = { id: 'cloud-agent-wrapper@immutable-bundle' };
      process.env.SENTRY_RELEASE = 'worker@newer-deployment';
      const { reporter, events } = await memoryReporter();
      reporter.capture(new Error('Wrapper crash'), { operation: 'startup', exitCode: 1 });
      await reporter.flush();
      expect(events[0]?.release).toBe('cloud-agent-wrapper@immutable-bundle');
    } finally {
      if (originalGlobal === undefined) delete sentryGlobal.SENTRY_RELEASE;
      else sentryGlobal.SENTRY_RELEASE = originalGlobal;
      if (originalEnv === undefined) delete process.env.SENTRY_RELEASE;
      else process.env.SENTRY_RELEASE = originalEnv;
    }
  });

  it('is a no-op without a DSN and does not construct a transport', async () => {
    let transports = 0;
    const logs: string[] = [];
    const reporter = await createWrapperSentryReporter({
      env: {},
      log: message => logs.push(message),
      transport: () => {
        transports += 1;
        throw new Error('No transport should be created');
      },
    });
    expect(reporter.capture(new Error('Wrapper crash'), { operation: 'startup' })).toBeUndefined();
    await reporter.flush();
    expect(transports).toBe(0);
    expect(logs).toEqual([]);
  });

  it.each(['', 'invalid-dsn'])(
    'does not load the SDK or tracing for DSN=%j in a fresh process',
    async dsn => {
      const child = Bun.spawn(
        [
          process.execPath,
          '--eval',
          `
const sdkModules = () => Object.keys(require.cache).filter(path =>
  path.includes('@sentry') || path.includes('@opentelemetry')
);
const { createWrapperSentryReporter } = await import(${JSON.stringify(join(import.meta.dir, 'sentry.ts'))});
const logs = [];
const reporter = await createWrapperSentryReporter({
  env: { CLOUD_AGENT_SENTRY_DSN: ${JSON.stringify(dsn)} },
  log: message => logs.push(message),
});
const noCapture = reporter.capture(new Error('Wrapper crash'), { operation: 'startup' }) === undefined;
await reporter.flush();
const disabled = { sdkModules: sdkModules(), logs, noCapture };
await createWrapperSentryReporter({
  env: { CLOUD_AGENT_SENTRY_DSN: 'https://public@o1.ingest.sentry.io/42' },
  log: message => logs.push(message),
});
console.log(JSON.stringify({ ...disabled, enabledLoadsSdk: sdkModules().length > 0 }));
`,
        ],
        { stdout: 'pipe', stderr: 'pipe', timeout: 5_000 }
      );
      const stdout = new Response(child.stdout).text();
      const stderr = new Response(child.stderr).text();
      try {
        expect(await child.exited).toBe(0);
        expect(await stderr).toBe(
          dsn ? 'Cloud Agent Sentry reporting disabled: invalid CLOUD_AGENT_SENTRY_DSN\n' : ''
        );
        expect(JSON.parse(await stdout)).toEqual({
          sdkModules: [],
          logs: [],
          noCapture: true,
          enabledLoadsSdk: true,
        });
      } finally {
        if (child.exitCode === null) child.kill();
        await child.exited;
      }
    }
  );

  it('hard-bounds a transport flush that never settles', async () => {
    const { reporter, logs } = await memoryReporter(() => new Promise<boolean>(() => undefined));
    reporter.capture(new Error('Wrapper crash'), { operation: 'startup', exitCode: 1 });
    const started = Date.now();
    await reporter.flush();
    expect(Date.now() - started).toBeGreaterThanOrEqual(WRAPPER_SENTRY_FLUSH_TIMEOUT_MS - 20);
    expect(Date.now() - started).toBeLessThan(WRAPPER_SENTRY_FLUSH_TIMEOUT_MS + 1_000);
    expect(logs).toContain('wrapper Sentry failure stage=flush reason=timeout');
  });

  it('attributes initialization, transport, capture, and flush failures to safe diagnostics', async () => {
    const initLogs: string[] = [];
    const initEnv: { CLOUD_AGENT_SENTRY_DSN?: string; CLOUD_AGENT_SENTRY_ENVIRONMENT?: string } = {
      CLOUD_AGENT_SENTRY_ENVIRONMENT: 'test',
    };
    Object.defineProperty(initEnv, 'CLOUD_AGENT_SENTRY_DSN', {
      enumerable: true,
      get: () => {
        throw new Error('private-dsn-message');
      },
    });
    const initFailure = await createWrapperSentryReporter({
      env: initEnv,
      log: message => initLogs.push(message),
    });
    expect(initFailure.capture(new Error('Crash'), { operation: 'startup' })).toBeUndefined();
    await initFailure.flush();
    expect(initLogs).toEqual(['wrapper Sentry failure stage=init']);

    const transportInitLogs: string[] = [];
    const transportInitFailure = await createWrapperSentryReporter({
      env: { CLOUD_AGENT_SENTRY_DSN: 'https://public@example.test/42' },
      log: message => transportInitLogs.push(message),
      transport: () => {
        throw new Error('private-transport-init-message');
      },
    });
    expect(
      transportInitFailure.capture(new Error('Crash'), { operation: 'startup' })
    ).toBeUndefined();
    await transportInitFailure.flush();
    expect(transportInitLogs).toEqual(['wrapper Sentry failure stage=transport reason=init']);

    const missingTransportLogs: string[] = [];
    const missingTransport = await createWrapperSentryReporter({
      env: { CLOUD_AGENT_SENTRY_DSN: 'https://public@example.test/42' },
      log: message => missingTransportLogs.push(message),
      transport: (() => undefined) as never,
    });
    expect(missingTransport.capture(new Error('Crash'), { operation: 'startup' })).toBeUndefined();
    await missingTransport.flush();
    expect(missingTransportLogs).toEqual(['wrapper Sentry failure stage=transport reason=missing']);

    const transportSendLogs: string[] = [];
    const transportSendFailure = await createWrapperSentryReporter({
      env: { CLOUD_AGENT_SENTRY_DSN: 'https://public@example.test/42' },
      log: message => transportSendLogs.push(message),
      transport: () => ({
        send: async () => {
          throw new Error('private-transport-send-message');
        },
        flush: async () => true,
      }),
    });
    transportSendFailure.capture(new Error('Crash'), { operation: 'startup' });
    await transportSendFailure.flush();
    expect(transportSendLogs).toContain('wrapper Sentry failure stage=transport reason=send');

    const captureLogs: string[] = [];
    const captureFailure = await createWrapperSentryReporter({
      env: { CLOUD_AGENT_SENTRY_DSN: 'https://public@example.test/42' },
      log: message => captureLogs.push(message),
      transport: () => ({ send: async () => ({ statusCode: 200 }), flush: async () => true }),
    });
    const context = { operation: 'startup' } as Parameters<typeof captureFailure.capture>[1];
    Object.defineProperty(context, 'allocationId', {
      enumerable: true,
      get: () => {
        throw new Error('private-context-message');
      },
    });
    expect(captureFailure.capture(new Error('Crash'), context)).toBeUndefined();
    await captureFailure.flush();
    expect(captureLogs).toEqual(['wrapper Sentry failure stage=capture']);

    const rejected = await memoryReporter(async () => {
      throw new Error('private-flush-rejected-message');
    });
    rejected.reporter.capture(new Error('Crash'), { operation: 'startup' });
    await rejected.reporter.flush();
    expect(rejected.logs).toContain('wrapper Sentry failure stage=flush reason=rejected');

    const unsuccessful = await memoryReporter(async () => false);
    unsuccessful.reporter.capture(new Error('Crash'), { operation: 'startup' });
    await unsuccessful.reporter.flush();
    expect(unsuccessful.logs).toContain('wrapper Sentry failure stage=flush reason=unsuccessful');

    const allLogs = [
      ...initLogs,
      ...transportInitLogs,
      ...missingTransportLogs,
      ...transportSendLogs,
      ...captureLogs,
      ...rejected.logs,
      ...unsuccessful.logs,
    ].join('\n');
    expect(allLogs).not.toContain('private-');
    expect(allLogs).not.toContain('https://');
  });

  it('never lets diagnostic logging failures escape', async () => {
    const reporter = await createWrapperSentryReporter({
      env: { CLOUD_AGENT_SENTRY_DSN: 'https://public@example.test/42' },
      log: () => {
        throw new Error('Logging failed');
      },
      transport: () => ({
        send: async () => {
          throw new Error('Transport failed');
        },
        flush: async () => false,
      }),
    });
    expect(() => reporter.capture(new Error('Crash'), { operation: 'startup' })).not.toThrow();
    expect(await reporter.flush()).toBeUndefined();
  });

  it('swallows initialization, transport, and logging failures', async () => {
    const unavailable = await createWrapperSentryReporter({
      env: { CLOUD_AGENT_SENTRY_DSN: 'https://public@o1.ingest.sentry.io/42' },
      log: () => undefined,
      transport: () => {
        throw new Error('Transport initialization failed');
      },
    });
    expect(unavailable.capture(new Error('Crash'), { operation: 'startup' })).toBeUndefined();
    await unavailable.flush();

    const { reporter } = await memoryReporter(async () => {
      throw new Error('Transport flush failed');
    });
    reporter.capture(new Error('Crash'), { operation: 'startup' });
    await reporter.flush();

    const loggingFailure = await createWrapperSentryReporter({
      env: { CLOUD_AGENT_SENTRY_DSN: 'https://public@o1.ingest.sentry.io/42' },
      log: () => {
        throw new Error('Logging failed');
      },
      transport: () => ({ send: async () => ({ statusCode: 200 }), flush: async () => true }),
    });
    expect(() =>
      loggingFailure.capture(new Error('Crash'), { operation: 'startup' })
    ).not.toThrow();
    await loggingFailure.flush();
  });
});

describe('control-plane wrapper crash capture', () => {
  function lifecycle(
    sentry: Awaited<ReturnType<typeof createWrapperSentryReporter>>,
    finalize: () => Promise<void>,
    exit: (code: number) => void
  ) {
    const proc = new EventEmitter();
    const lifecycle = createControlPlaneLifecycle({
      connection: {
        wrapperId: 'wrapper_test',
        snapshot: () => ({ phase: 'idle', attempt: 0, outboxBytes: 0 }),
        supportsTransferGrants: () => false,
        supportsSandboxV1: () => false,
        supportsAssistantOutcomeSubtype: () => false,
        supportsGitFailureEvidence: () => false,
        supportsAutoGit: () => false,
        start: () => {},
        send: () => {},
        sendWakeupRequest: () => false,
        recycle: () => {},
        close: () => {},
      },
      diagnostics: { onDiagnostic: () => {}, finalize: async () => {} },
      fileLogs: { finalize },
      process: proc,
      sentry,
      exit,
    });
    return { proc, lifecycle };
  }

  for (const operation of ['uncaught_exception', 'unhandled_rejection'] as const) {
    it(`captures ${operation} and preserves its exit and log finalization policy`, async () => {
      const { reporter, events } = await memoryReporter();
      const exited = Promise.withResolvers<number>();
      const logsFinalized = Promise.withResolvers<void>();
      let finalizes = 0;
      const state = lifecycle(
        reporter,
        async () => {
          finalizes += 1;
          await logsFinalized.promise;
        },
        code => exited.resolve(code)
      );
      const error = new TypeError('Wrapper crash');
      const event = operation === 'uncaught_exception' ? 'uncaughtException' : 'unhandledRejection';
      state.proc.emit(event, error);
      if (operation === 'uncaught_exception') state.proc.emit(event, error);
      await reporter.flush();
      expect(events).toHaveLength(1);
      expect(events[0]?.exception?.values?.[0]?.type).toBe('TypeError');
      expect(events[0]?.contexts?.cloud_agent).toEqual({
        component: 'wrapper',
        operation,
        ...(operation === 'uncaught_exception' ? { exitCode: 1 } : {}),
        errorClass: 'TypeError',
      });
      expect(finalizes).toBe(operation === 'uncaught_exception' ? 1 : 0);
      logsFinalized.resolve();
      if (operation === 'unhandled_rejection') await state.lifecycle.shutdown(0, 'finished');
      expect(await exited.promise).toBe(operation === 'uncaught_exception' ? 1 : 0);
    });
  }

  it('ignores failures during an existing signal shutdown', async () => {
    const { reporter, events, logs } = await memoryReporter();
    let exits = 0;
    const state = lifecycle(
      reporter,
      async () => {},
      () => {
        exits += 1;
      }
    );
    state.proc.emit('SIGTERM');
    await Bun.sleep(0);
    state.proc.emit('uncaughtException', new Error('Shutdown error'));
    state.proc.emit('unhandledRejection', new Error('Shutdown rejection'));
    await reporter.flush();
    expect(events).toEqual([]);
    expect(logs).toEqual([]);
    expect(exits).toBe(1);
  });
});

describe('wrapper fatal startup capture', () => {
  it('captures and flushes a startup exception without optional identity before rejecting', async () => {
    const { reporter, events } = await memoryReporter();
    const error = new TypeError('Startup error');
    const env = {};
    Object.defineProperty(env, 'CONTROL_LOG_UPLOAD_URL', {
      get: () => {
        throw error;
      },
    });
    expect(await runControlPlaneWrapper(env, reporter).catch(error => error)).toBe(error);
    expect(events).toHaveLength(1);
    expect(events[0]?.contexts?.cloud_agent).toEqual({
      component: 'wrapper',
      operation: 'startup',
      exitCode: 1,
      errorClass: 'TypeError',
    });
    expect(events[0]?.exception?.values?.[0]?.stacktrace?.frames?.length).toBeGreaterThan(0);
  });

  it('captures and flushes an original control-plane startup exception with wrapper identities', async () => {
    const { reporter, events } = await memoryReporter();
    const error = new TypeError('Startup error');
    const env = {
      [CONTROL_PLANE_ALLOCATION_ID_ENV]: 'allocation_startup',
      PROVIDER_INSTANCE_ID: 'sandbox_startup',
      CONTROL_WRAPPER_INSTANCE_ID: '65a7e4f8-df0f-4004-9439-226575a28c3c',
    };
    Object.defineProperty(env, 'CONTROL_LOG_UPLOAD_URL', {
      get: () => {
        throw error;
      },
    });
    expect(await runControlPlaneWrapper(env, reporter).catch(error => error)).toBe(error);
    expect(events).toHaveLength(1);
    expect(events[0]?.exception?.values?.[0]?.type).toBe('TypeError');
    expect(events[0]?.contexts?.cloud_agent).toEqual({
      component: 'wrapper',
      operation: 'startup',
      exitCode: 1,
      allocationId: 'allocation_startup',
      providerInstanceId: 'sandbox_startup',
      wrapperInstanceId: '65a7e4f8-df0f-4004-9439-226575a28c3c',
      errorClass: 'TypeError',
    });
  });
});
