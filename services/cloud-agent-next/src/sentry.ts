import { AsyncLocalStorage } from 'node:async_hooks';
import * as Sentry from '@sentry/cloudflare';
import { getAsyncContextStrategy, getMainCarrier, type ErrorEvent } from '@sentry/core';
import { isNetworkConnectionLost } from '@kilocode/worker-utils';
import {
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
} from '@kilocode/worker-utils/runtime-authorization';
import { TRPCError } from '@trpc/server';
import { HTTPException } from 'hono/http-exception';
import type { DurableObject } from 'cloudflare:workers';
import { CLOUD_AGENT_PARENT_AUTHORITY_DENIED } from './cloud-agent-authority.js';
import type { Env } from './types.js';
import { logger, sentryLogIdentity, withSentryLogTagCapture } from './logger.js';
import { ContainersLaunchInterruptedError } from './sandbox-containers/launch-interrupted.js';
import { sessionIdFromDoName } from './session-identity.js';
import {
  isRetryableFunction,
  markRetryable,
  retryableMethodNames,
} from './utils/retryable-registry.js';
import {
  type CloudAgentSentryIdentity,
  getSentryConfig,
  sanitizeSentryEvent,
  SENTRY_ERROR_OPTIONS,
} from './shared/sentry.js';
import {
  readSentryIdentity,
  type SentryIdentityReader,
  type SentryIdentitySource,
} from './sentry-identity.js';
import {
  type DurableObjectSentryContext,
  currentDurableObjectSentryContext,
  prepareDurableObjectWaitUntilPromise,
  registerDurableObjectSentryContext,
  rpcMethodForError,
  runInDurableObjectSentryContext,
  wrapDurableObjectBuiltInHandlers,
  wrapDurableObjectPrototype,
} from './sentry-rpc-method.js';

export function shouldCaptureCloudAgentException(error: unknown, component = 'worker'): boolean {
  if (error instanceof TRPCError) {
    if (isNetworkConnectionLost(error.cause)) return false;
    return error.code === 'INTERNAL_SERVER_ERROR';
  }
  if (error instanceof HTTPException) return error.status >= 500;
  // A Cloud Agent authority refusal is a deliberate 403 that the tRPC route
  // reports as a client refusal, not an internal fault.
  if (error instanceof Error && error.message.includes(CLOUD_AGENT_PARENT_AUTHORITY_DENIED)) {
    return false;
  }
  // A closed client or Durable Object connection is a transport event, not a
  // server fault; the exact platform message is the evidence of the closure.
  if (isNetworkConnectionLost(error)) return false;
  if (component === 'sandbox-container' && error instanceof ContainersLaunchInterruptedError) {
    return false;
  }
  if (
    component !== 'worker' &&
    (error instanceof RuntimeAuthorizationRevokedError ||
      error instanceof RuntimeAuthorizationExpiredError)
  ) {
    return false;
  }
  return true;
}

type CloudAgentSentryRuntimeConfig = { dsn: string; environment: string };

type CloudAgentSentryOptionsContext = {
  component: string;
  identity: Pick<CloudAgentSentryIdentity, 'sessionId' | 'sandboxId'>;
  readIdentity?: SentryIdentityReader;
  release?: string;
  environment?: string;
};

function buildCloudAgentSentryOptions(
  config: CloudAgentSentryRuntimeConfig | undefined,
  release: string | undefined,
  contextFor: (event: ErrorEvent) => CloudAgentSentryOptionsContext
): Sentry.CloudflareOptions {
  return {
    ...SENTRY_ERROR_OPTIONS,
    ...config,
    dsn: config?.dsn ?? '',
    enabled: config !== undefined,
    release,
    spotlight: false,
    debug: false,
    // The hook never throws or rejects: core then sends an internal event about
    // the failure, and that event skips beforeSend. A sanitize error drops the event.
    beforeSend(event, hint) {
      try {
        const active = contextFor(event);
        const { component, identity, readIdentity } = active;
        const originalException = hint.originalException;
        if (!shouldCaptureCloudAgentException(originalException, component)) return null;
        const logged = sentryLogIdentityOrEmpty(originalException);
        const taggedRpcMethod = event.tags?.rpcMethod;
        const rpcMethod =
          rpcMethodForError(originalException) ??
          (typeof taggedRpcMethod === 'string' ? taggedRpcMethod : undefined);
        const facts = {
          exception: originalException,
          rpcMethod,
          rpcOp: rpcMethod === undefined ? undefined : 'rpc',
        };
        const cloudAgent = event.contexts?.cloud_agent;
        const finish = (stored?: CloudAgentSentryIdentity) => {
          const sanitized = sanitizeSentryEvent(
            {
              ...event,
              ...(active.release === undefined ? {} : { release: active.release }),
              ...(active.environment === undefined ? {} : { environment: active.environment }),
              contexts: {
                cloud_agent: {
                  ...cloudAgent,
                  component,
                  sessionId:
                    stored?.sessionId ??
                    cloudAgent?.sessionId ??
                    identity.sessionId ??
                    logged.sessionId,
                  sandboxId:
                    stored?.sandboxId ??
                    cloudAgent?.sandboxId ??
                    identity.sandboxId ??
                    logged.sandboxId,
                },
              },
            },
            {
              userId:
                stored?.userId ??
                (typeof cloudAgent?.userId === 'string' ? cloudAgent.userId : logged.userId),
              orgId:
                stored?.orgId ??
                (typeof cloudAgent?.orgId === 'string' ? cloudAgent.orgId : logged.orgId),
            },
            facts
          );
          if (sanitized) {
            try {
              logger
                .withFields({ sentryEventId: sanitized.event_id, component, ...identity })
                .error('Cloud Agent exception captured');
            } catch {
              // A failed log line keeps the sanitized event.
            }
          }
          return sanitized;
        };
        const finishOrDrop = (stored?: CloudAgentSentryIdentity) => {
          try {
            return finish(stored);
          } catch {
            return null;
          }
        };
        // A failed identity lookup must not drop the original exception.
        return readIdentity
          ? Promise.resolve()
              .then(readIdentity)
              .then(finishOrDrop, () => finishOrDrop())
          : finishOrDrop();
      } catch {
        return null;
      }
    },
  };
}

const workerSentryContext = new AsyncLocalStorage<CloudAgentSentryOptionsContext>();

function resolveCloudAgentSentryContext(
  event: ErrorEvent,
  fallback: (event: ErrorEvent) => CloudAgentSentryOptionsContext
): CloudAgentSentryOptionsContext {
  // A Durable Object method runs inside its instance's async context. An active
  // Durable Object context always wins over the Worker's invocation context,
  // even when both share the isolate-wide cached Sentry client.
  return currentDurableObjectSentryContext() ?? workerSentryContext.getStore() ?? fallback(event);
}

export function cloudAgentSentryOptions(
  env: Pick<
    Env,
    'CLOUD_AGENT_SENTRY_DSN' | 'CLOUD_AGENT_SENTRY_ENVIRONMENT' | 'CF_VERSION_METADATA'
  >,
  component = 'worker',
  identity: Pick<CloudAgentSentryIdentity, 'sessionId' | 'sandboxId'> = {},
  readIdentity?: SentryIdentityReader
): Sentry.CloudflareOptions {
  const config = getSentryConfig(env);
  const release = env.CF_VERSION_METADATA?.id;
  return buildCloudAgentSentryOptions(config, release, event =>
    resolveCloudAgentSentryContext(event, () => ({
      component,
      identity,
      readIdentity,
      release,
      environment: config?.environment,
    }))
  );
}

const DURABLE_OBJECT_OPTIONS_CACHE_MAX_SIZE = 16;
const DURABLE_OBJECT_OPTIONS_CACHE_TTL_MS = 60_000;
const durableObjectOptionsCache = new Map<
  string,
  { options: Sentry.CloudflareOptions; expiresAt: number }
>();

export function invalidateDurableObjectSentryOptionsCache(): void {
  durableObjectOptionsCache.clear();
}

function durableObjectSentryOptions(
  env: Pick<
    Env,
    'CLOUD_AGENT_SENTRY_DSN' | 'CLOUD_AGENT_SENTRY_ENVIRONMENT' | 'CF_VERSION_METADATA'
  >
): Sentry.CloudflareOptions {
  const config = getSentryConfig(env);
  const release = env.CF_VERSION_METADATA?.id;
  const key = `${config?.dsn ?? ''}\0${config?.environment ?? ''}\0${release ?? ''}`;
  const now = Date.now();
  const cached = durableObjectOptionsCache.get(key);
  if (cached !== undefined && cached.expiresAt > now) return cached.options;
  const options = buildCloudAgentSentryOptions(config, release, event =>
    resolveCloudAgentSentryContext(event, () => {
      const cloudAgent = event.contexts?.cloud_agent;
      return {
        component: typeof cloudAgent?.component === 'string' ? cloudAgent.component : 'worker',
        identity: {
          sessionId: typeof cloudAgent?.sessionId === 'string' ? cloudAgent.sessionId : undefined,
          sandboxId: typeof cloudAgent?.sandboxId === 'string' ? cloudAgent.sandboxId : undefined,
        },
        release,
        environment: config?.environment,
      };
    })
  );
  for (const [cachedKey, entry] of durableObjectOptionsCache) {
    if (entry.expiresAt <= now) durableObjectOptionsCache.delete(cachedKey);
  }
  if (durableObjectOptionsCache.size >= DURABLE_OBJECT_OPTIONS_CACHE_MAX_SIZE) {
    const oldest = durableObjectOptionsCache.keys().next().value;
    if (oldest !== undefined) durableObjectOptionsCache.delete(oldest);
  }
  durableObjectOptionsCache.set(key, {
    options,
    expiresAt: now + DURABLE_OBJECT_OPTIONS_CACHE_TTL_MS,
  });
  return options;
}

// Log-tag identity is optional enrichment. An unreadable `cause` in an active
// capture scope must not drop an event that has other identity inputs.
function sentryLogIdentityOrEmpty(error: unknown): CloudAgentSentryIdentity {
  try {
    return sentryLogIdentity(error);
  } catch {
    return {};
  }
}

export function captureCloudAgentException(
  error: unknown,
  context: CloudAgentSentryIdentity & { operation: string; messageId?: string }
): void {
  if (!shouldCaptureCloudAgentException(error)) return;
  try {
    Sentry.withScope(scope => {
      scope.setContext('cloud_agent', { component: 'worker', ...context });
      scope.captureException(error);
    });
  } catch {
    // Error reporting must not change the original response or retry policy.
  }
}

export function instrumentCloudAgentWorker<
  T extends Required<Pick<ExportedHandler<Env>, 'fetch' | 'queue' | 'scheduled'>>,
>(worker: T) {
  // The handler is generic here, so the SDK cannot infer its `Env` and widens the
  // callback parameter to `ResolveEnv<T, Env>`.
  const instrumented = Sentry.withSentry(env => cloudAgentSentryOptions(env as Env), { ...worker });
  function withRequestScope<R>(fn: () => R): R {
    // SDK request initialization otherwise mutates a shared current scope before awaiting.
    return withSentryLogTagCapture(() => Sentry.withScope(fn));
  }
  function workerContextFor(env: Env, config: CloudAgentSentryRuntimeConfig) {
    return {
      component: 'worker',
      identity: {},
      release: env.CF_VERSION_METADATA?.id,
      environment: config.environment,
    };
  }
  return {
    ...worker,
    fetch(...args: Parameters<T['fetch']>) {
      const config = getSentryConfig(args[1]);
      if (!config) return worker.fetch(args[0], args[1], args[2]);
      return workerSentryContext.run(workerContextFor(args[1], config), () =>
        withRequestScope(() => instrumented.fetch(args[0], args[1], args[2]))
      );
    },
    queue(...args: Parameters<T['queue']>) {
      const config = getSentryConfig(args[1]);
      if (!config) return worker.queue(args[0], args[1], args[2]);
      return workerSentryContext.run(workerContextFor(args[1], config), () =>
        withRequestScope(() => instrumented.queue(args[0], args[1], args[2]))
      );
    },
    scheduled(...args: Parameters<T['scheduled']>) {
      const config = getSentryConfig(args[1]);
      if (!config) return worker.scheduled(args[0], args[1], args[2]);
      return workerSentryContext.run(workerContextFor(args[1], config), () =>
        withRequestScope(() => instrumented.scheduled(args[0], args[1], args[2]))
      );
    },
  };
}

const GLOBAL_SENTRY_CLIENT_KEY = '__SENTRY_CLOUDFLARE_CLIENT__';

function ensureDurableObjectSentryClient(env: Env): void {
  // Both the isolate-wide client and the AsyncLocalStorage strategy must be
  // created once. Replacing the strategy on a cold Durable Object start would
  // drop the scope of every other call in flight in this isolate.
  if (!getAsyncContextStrategy(getMainCarrier()).withActiveSpan) {
    Sentry.setAsyncLocalStorageAsyncContextStrategy();
  }
  const cached = (globalThis as { [GLOBAL_SENTRY_CLIENT_KEY]?: unknown })[GLOBAL_SENTRY_CLIENT_KEY];
  if (cached !== undefined && Sentry.getClient() === cached) return;
  Sentry._INTERNAL_init({ ...durableObjectSentryOptions(env) });
}

function captureDurableObjectException(
  error: unknown,
  context: DurableObjectSentryContext,
  rpcMethod: string | undefined
): void {
  try {
    if (!shouldCaptureCloudAgentException(error, context.component)) return;
    const client = Sentry.getClient();
    if (client === undefined) return;
    Sentry.withScope(scope => {
      // A rejection without a value has no object to key a method on, so keep
      // the method on this error-path scope only; later built-in handler errors
      // must not inherit it.
      if (rpcMethod !== undefined && rpcMethodForError(error) === undefined) {
        scope.setTag('rpcMethod', rpcMethod);
      }
      scope.captureException(error, {
        mechanism: { type: 'auto.faas.cloudflare.durable_object', handled: false },
      });
    });
    context.waitUntil?.(Promise.resolve(client.flush(2000)).catch(() => false));
  } catch {
    // Error reporting must not change the original exception or retry policy.
  }
}

const preparedDurableObjectPrototypes = new WeakSet<object>();
const instrumentedDurableObjectContexts = new WeakSet<object>();

function instrumentDurableObjectContext(ctx: DurableObjectState): void {
  if (instrumentedDurableObjectContexts.has(ctx)) return;
  instrumentedDurableObjectContexts.add(ctx);
  if (typeof ctx.waitUntil === 'function') {
    const callWaitUntil = ctx.waitUntil.bind(ctx);
    try {
      Object.defineProperty(ctx, 'waitUntil', {
        configurable: true,
        writable: true,
        value(promise: Promise<unknown>) {
          const nativePromise = prepareDurableObjectWaitUntilPromise(
            promise,
            captureDurableObjectException
          );
          return callWaitUntil(nativePromise as Promise<unknown>);
        },
      });
    } catch {
      // A non-writable context method leaves waitUntil promises unmarked.
    }
  }
  if (typeof ctx.blockConcurrencyWhile === 'function') {
    const callBlockConcurrencyWhile = ctx.blockConcurrencyWhile.bind(ctx);
    try {
      Object.defineProperty(ctx, 'blockConcurrencyWhile', {
        configurable: true,
        writable: true,
        value<T>(callback: () => Promise<T>): Promise<T> {
          return callBlockConcurrencyWhile(() => {
            const nativePromise = prepareDurableObjectWaitUntilPromise(
              callback(),
              captureDurableObjectException
            );
            return nativePromise as Promise<T>;
          });
        },
      });
    } catch {
      // A non-writable context method leaves blockConcurrencyWhile promises unmarked.
    }
  }
}

function prepareDurableObjectPrototype(prototype: object): void {
  if (preparedDurableObjectPrototypes.has(prototype)) return;
  preparedDurableObjectPrototypes.add(prototype);
  // Read the retryable declarations before wrapping replaces the functions.
  const retryableNames = retryableMethodNames(prototype);
  const wrappedByName = wrapDurableObjectPrototype(prototype, captureDurableObjectException);
  if (wrappedByName === undefined) return;
  for (const methodName of retryableNames) {
    const method = wrappedByName.get(methodName);
    if (isRetryableFunction(method)) markRetryable(method);
  }
}

export function instrumentCloudAgentDurableObject<
  T extends DurableObject<Env> & SentryIdentitySource,
  C extends new (ctx: DurableObjectState, env: Env) => T,
>(DurableObjectClass: C, component: string): C {
  const instrumentedRef: { current: C } = { current: DurableObjectClass };
  instrumentedRef.current = new Proxy(DurableObjectClass, {
    construct(target, args, newTarget) {
      const [ctx, env] = args as [DurableObjectState, Env];
      const config = getSentryConfig(env);
      if (!config) return Reflect.construct(target, args, newTarget) as T;
      ensureDurableObjectSentryClient(env);
      instrumentDurableObjectContext(ctx);
      const name = ctx.id.name;
      const identity =
        component === 'session' || component === 'legacy-session'
          ? { sessionId: name === undefined ? undefined : sessionIdFromDoName(name) }
          : component === 'sandbox-control' || component === 'sandbox-container'
            ? { sandboxId: name }
            : {};
      const prototype = (newTarget as { prototype: object }).prototype;
      prepareDurableObjectPrototype(prototype);
      const instanceRef: { current?: T } = {};
      const sentryContext: DurableObjectSentryContext = {
        component,
        identity,
        readIdentity: () => instanceRef.current?.[readSentryIdentity]?.(),
        release: env.CF_VERSION_METADATA?.id,
        environment: config.environment,
        waitUntil: promise => {
          try {
            ctx.waitUntil(promise);
          } catch {
            // A context without waitUntil still reports the captured error.
          }
        },
      };
      const created = runInDurableObjectSentryContext(sentryContext, () => {
        try {
          return Reflect.construct(target, [ctx, env], newTarget) as T;
        } catch (error) {
          captureDurableObjectException(error, sentryContext, undefined);
          throw error;
        }
      });
      instanceRef.current = created;
      registerDurableObjectSentryContext(created, sentryContext);
      wrapDurableObjectBuiltInHandlers(created, captureDurableObjectException);
      if (newTarget !== (instrumentedRef.current as unknown)) {
        // A subclass constructor runs after this trap returns, so its field
        // initializers can replace own built-in handlers after the first pass.
        // Wrap again once the outermost constructor has finished.
        queueMicrotask(() => {
          wrapDurableObjectBuiltInHandlers(created, captureDurableObjectException);
        });
      }
      return created;
    },
  });
  return instrumentedRef.current;
}
