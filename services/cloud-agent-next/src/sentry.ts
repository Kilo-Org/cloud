import { AsyncLocalStorage } from 'node:async_hooks';
import * as Sentry from '@sentry/cloudflare';
import type { ErrorEvent } from '@sentry/core';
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
  currentDurableObjectSentryContext,
  markBuiltInHandlers,
  recordRpcMethodFailures,
  registerDurableObjectSentryContext,
  rpcMethodForError,
  runInDurableObjectSentryContext,
  wrapDurableObjectMethodContext,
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

const instrumentedDurableObjectClasses = new WeakMap<
  object,
  new (ctx: DurableObjectState, env: Env) => unknown
>();
const preparedDurableObjectPrototypes = new WeakSet<object>();
const finishedDurableObjectPrototypes = new WeakSet<object>();
const retryableByDurableObjectPrototype = new WeakMap<object, ReadonlySet<string>>();

function prepareDurableObjectPrototype(prototype: object): void {
  if (preparedDurableObjectPrototypes.has(prototype)) return;
  preparedDurableObjectPrototypes.add(prototype);
  retryableByDurableObjectPrototype.set(prototype, retryableMethodNames(prototype));
  // The SDK wraps the prototype methods itself, so the record of the failed
  // method must sit below that wrapper. Its capture then reads the record.
  recordRpcMethodFailures(prototype);
}

function finishDurableObjectPrototype(prototype: object): void {
  if (finishedDurableObjectPrototypes.has(prototype)) return;
  finishedDurableObjectPrototypes.add(prototype);
  wrapDurableObjectMethodContext(prototype);
  // The SDK replaced the prototype methods during construction, so the runtime
  // dispatches to its wrapper. Re-apply the mark to the function it calls.
  for (const methodName of retryableByDurableObjectPrototype.get(prototype) ?? []) {
    const method: unknown = Reflect.get(prototype, methodName);
    if (isRetryableFunction(method)) markRetryable(method);
  }
}

function instrumentDurableObjectClass<C extends object>(target: C): C {
  const existing = instrumentedDurableObjectClasses.get(target);
  if (existing !== undefined) return existing as unknown as C;
  const instrumented = Sentry.instrumentDurableObjectWithSentry(
    (env: Env) => durableObjectSentryOptions(env),
    target as never
  ) as unknown as new (ctx: DurableObjectState, env: Env) => unknown;
  instrumentedDurableObjectClasses.set(target, instrumented);
  return instrumented as unknown as C;
}

export function instrumentCloudAgentDurableObject<
  T extends DurableObject<Env> & SentryIdentitySource,
  C extends new (ctx: DurableObjectState, env: Env) => T,
>(DurableObjectClass: C, component: string): C {
  return new Proxy(DurableObjectClass, {
    construct(target, args, newTarget) {
      const [ctx, env] = args as [DurableObjectState, Env];
      const config = getSentryConfig(env);
      if (!config) return Reflect.construct(target, args, newTarget) as T;
      const name = ctx.id.name;
      const identity =
        component === 'session' || component === 'legacy-session'
          ? { sessionId: name === undefined ? undefined : sessionIdFromDoName(name) }
          : component === 'sandbox-control' || component === 'sandbox-container'
            ? { sandboxId: name }
            : {};
      const prototype = (newTarget as { prototype: object }).prototype;
      prepareDurableObjectPrototype(prototype);
      const instrumented = instrumentDurableObjectClass(target);
      // The SDK's Durable Object instrumentation also appends a trailing trace-metadata
      // argument to RPC calls the instrumented `env` makes when RPC trace propagation is
      // enabled for that binding. A callee that reads a trailing parameter reads that
      // object as its value; the UTS feed reads it as an STS `auth` token and refuses the
      // read as malformed auth, which closes every open chat stream it rechecks.
      // The feed binding therefore reaches the Durable Object as the deployment bound it.
      const platformEnv: Env =
        env.UTS_FEED === undefined ? env : envWithPlainFeed(env, env.UTS_FEED);
      const instanceRef: { current?: T } = {};
      const sentryContext = {
        component,
        identity,
        readIdentity: () => instanceRef.current?.[readSentryIdentity]?.(),
        release: env.CF_VERSION_METADATA?.id,
        environment: config.environment,
      };
      const created = runInDurableObjectSentryContext(
        sentryContext,
        () => Reflect.construct(instrumented, [ctx, platformEnv], newTarget) as T
      );
      instanceRef.current = created;
      registerDurableObjectSentryContext(created, sentryContext);
      finishDurableObjectPrototype(prototype);
      // A method a built-in handler calls is not an RPC entry point, so the
      // handler's invocation starts below the record.
      markBuiltInHandlers(created);
      return created;
    },
  });
}

/**
 * One plain forwarder per bound feed binding: `feedReaderSources` and every other
 * binding-keyed cache assume a Worker's service binding is stable for the isolate's lifetime,
 * so one binding keeps one forwarder identity here too.
 */
const plainFeeds = new WeakMap<object, NonNullable<Env['UTS_FEED']>>();

type WidgetRevocations = NonNullable<NonNullable<Env['UTS_FEED']>['widgetRevocations']>;

/**
 * Whether the binding exposes its widget-grant read. An RPC binding answers every property access
 * with a stub method, so the contract's optional method reads as present on one and absent on a
 * plain test binding.
 */
function hasWidgetRevocations(feed: NonNullable<Env['UTS_FEED']>): boolean {
  const method: unknown = Reflect.get(feed, 'widgetRevocations');
  return typeof method === 'function';
}

/** The feed binding's forwarder, created once per binding object. */
function plainFeedFor(feed: NonNullable<Env['UTS_FEED']>): NonNullable<Env['UTS_FEED']> {
  const held = plainFeeds.get(feed);
  if (held !== undefined) return held;
  const plain: NonNullable<Env['UTS_FEED']> = {
    head: (...args) => feed.head(...args),
    list: (...args) => feed.list(...args),
    bootstrap: (...args) => feed.bootstrap(...args),
    jwks: (...args) => feed.jwks(...args),
    // An RPC method runs only when it is called on its stub, so this keeps the call on `feed`
    // rather than invoking a function extracted from it.
    ...(hasWidgetRevocations(feed)
      ? {
          widgetRevocations: (...args: Parameters<WidgetRevocations>) =>
            (feed.widgetRevocations as WidgetRevocations)(...args),
        }
      : {}),
  };
  plainFeeds.set(feed, plain);
  return plain;
}

/**
 * The Durable Object's `env` with its UTS feed binding behind a plain forwarder, which the SDK
 * does not recognize as an RPC binding and so does not wrap. Every feed read, including the
 * widget-grant read, reaches the real binding with exactly the arguments the caller supplied,
 * and every other binding keeps its instrumentation.
 */
function envWithPlainFeed(env: Env, feed: NonNullable<Env['UTS_FEED']>): Env {
  const plain = plainFeedFor(feed);
  return new Proxy(env, {
    get(target, property, receiver) {
      if (property === 'UTS_FEED') return plain;
      const value: unknown = Reflect.get(target, property, receiver);
      return value;
    },
  });
}
