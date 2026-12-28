import { DurableObject } from 'cloudflare:workers';
import { getClient } from '@sentry/cloudflare';
import { TRPCError, type TRPC_ERROR_CODE_KEY } from '@trpc/server';
import type { FeedReaderBinding } from '@kilocode/uts-contracts';
import type { RecordCheckResult } from '@kilocode/verify';
import { createUtsUserGate } from '@kilocode/worker-uts-auth';
import { containerLimitError } from '../../../src/container-limit-test-helpers.js';
import { SandboxContainers } from '../../../src/sandbox-containers/SandboxContainers.js';
import { instrumentCloudAgentDurableObject } from '../../../src/sentry.js';
import {
  checkUtsSocketRevocation,
  type UtsSocketRecord,
  type UtsSocketRevocationOutcome,
} from '../../../src/uts-socket-revocation.js';
import { markRetryable } from '../../../src/utils/retryable-registry.js';
import type { Env } from '../../../src/types.js';

/** The outage probe feed the integration suite binds beside the production `UTS_FEED` name. */
export type UtsFeedProbeEnv = {
  UTS_FEED?: FeedReaderBinding;
  UTS_FEED_DOWN?: FeedReaderBinding;
};

/** A user and session the fixture feed revokes nothing about. */
export const UTS_FEED_PROBE_RECORD: UtsSocketRecord = {
  sub: 'user-1',
  sid: '11111111-1111-4111-8111-111111111111',
  issuedAt: Math.floor(Date.now() / 1000),
};

// The gate the socket recheck's feed read runs through: the same audience and route shape the
// production module builds, so a check here exercises the same verifier path.
const probeGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: {
    read: { scope: 'cloud-agent-next:sessions.read', requiresSession: true, org: 'forbidden' },
  },
});

/** The probe's feed binding, passed through to the Durable Object unchanged. */
function probeFeed(env: Env): FeedReaderBinding {
  const feed = (env as Env & UtsFeedProbeEnv).UTS_FEED;
  if (feed === undefined) throw new Error('the UTS feed probe binding is missing');
  return feed;
}

export class SentryDurableObjectProbe extends DurableObject<Env> {
  static {
    // oxlint-disable-next-line typescript/unbound-method -- The runtime marks the original prototype function.
    markRetryable(this.prototype.markedRead);
  }

  #name: string | undefined;
  #constructorCtx: DurableObjectState;
  #constructorEnv: Env;
  #constructorClient = getClient();
  #releaseFailure?: () => void;
  #releaseBackgroundWork?: () => void;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#name = ctx.id.name;
    this.#constructorCtx = ctx;
    this.#constructorEnv = env;
    void ctx.blockConcurrencyWhile(async () => {
      await ctx.storage.put('constructed', true);
    });
  }

  async snapshot() {
    await this.ctx.storage.put('rpc-value', 42);
    return {
      name: this.#name,
      constructed: await this.ctx.storage.get<boolean>('constructed'),
      value: await this.ctx.storage.get<number>('rpc-value'),
      ctxUnwrapped: this.ctx === this.#constructorCtx,
      storageUnwrapped: this.ctx.storage === this.#constructorCtx.storage,
      envUnwrapped: this.env === this.#constructorEnv,
      hasSentryClient: getClient() !== undefined,
      sentryClientUnchanged: getClient() === this.#constructorClient,
    };
  }

  /** One feed RPC the way the verifier calls it, through this instrumented `env`. */
  async feedBootstrap(): Promise<unknown> {
    return await probeFeed(this.env).bootstrap({ incompleteSigners: true });
  }

  /** The production socket recheck against this probe's feed. */
  async utsSocketRevocation(): Promise<UtsSocketRevocationOutcome> {
    return await checkUtsSocketRevocation(
      { ENVIRONMENT: 'development', UTS_FEED: probeFeed(this.env) },
      promise => this.ctx.waitUntil(promise),
      UTS_FEED_PROBE_RECORD
    );
  }

  /** The widget-grant read the plain forwarder carries, through this instrumented `env`. */
  async feedWidgetRevocations(sids: readonly string[]): Promise<unknown> {
    return await probeFeed(this.env).widgetRevocations?.(sids);
  }

  /** One session record check, the read the socket recheck runs before its gate decides. */
  async utsSessionCheck(refresh: boolean): Promise<RecordCheckResult> {
    return await probeGate.checkSession(
      UTS_FEED_PROBE_RECORD,
      { environment: 'development', feed: probeFeed(this.env) },
      { waitUntil: promise => this.ctx.waitUntil(promise), ...(refresh ? { feed: 'refresh' } : {}) }
    );
  }

  roundTrip(value: number): number {
    return value;
  }

  markedRead(value: number): number {
    return value;
  }

  rpcSyncFailure(): void {
    throw new RangeError('private-sync-rpc-failure');
  }

  async rpcFailure(code?: TRPC_ERROR_CODE_KEY): Promise<void> {
    await this.ctx.storage.get('constructed');
    if (code) throw new TRPCError({ code, message: 'private-trpc-failure' });
    throw new TypeError('private-async-rpc-failure');
  }

  rpcRejectsUndefined(): Promise<void> {
    return Promise.reject();
  }

  async heldFailure(kind: 'type' | 'range' | 'syntax'): Promise<void> {
    await new Promise<void>(resolve => {
      this.#releaseFailure = resolve;
    });
    this.#releaseFailure = undefined;
    if (kind === 'type') throw new TypeError('private-concurrent-session-failure');
    if (kind === 'range') throw new RangeError('private-concurrent-sandbox-failure');
    throw new SyntaxError('private-concurrent-other-session-failure');
  }

  /** Fails while work it handed to waitUntil, like a status subscription, is still running. */
  async failWithBackgroundWork(): Promise<void> {
    this.ctx.waitUntil(
      new Promise<void>(resolve => {
        this.#releaseBackgroundWork = resolve;
      })
    );
    throw new TypeError('private-background-work-failure');
  }

  releaseBackgroundWork(): void {
    this.#releaseBackgroundWork?.();
  }

  hasHeldFailure(): boolean {
    return this.#releaseFailure !== undefined;
  }

  releaseFailure(): void {
    this.#releaseFailure?.();
  }

  async scheduleAlarm(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.put('alarm-ran', true);
    throw new Error('private-alarm-failure');
  }

  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === '/helper-failure') await this.helperFailure();
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** A method the fetch handler awaits, like a storage or allocation check. */
  async helperFailure(): Promise<void> {
    await this.ctx.storage.get('constructed');
    throw new Error('private-fetch-helper-failure');
  }

  #sharedArrivals: Array<() => void> = [];
  #sharedRejection?: Promise<never>;

  async sharedFirst(): Promise<never> {
    return this.sharedRejection();
  }

  async sharedSecond(): Promise<never> {
    return this.sharedRejection();
  }

  /** One rejected promise both methods await, like a shared adoption promise. */
  private async sharedRejection(): Promise<never> {
    await new Promise<void>(resolve => {
      this.#sharedArrivals.push(resolve);
      if (this.#sharedArrivals.length === 2) {
        for (const release of this.#sharedArrivals) release();
      }
    });
    this.#sharedRejection ??= Promise.reject(new TypeError('private-shared-rejection'));
    return this.#sharedRejection;
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    if (message === 'ping') {
      socket.send('pong');
      return;
    }
    throw new SyntaxError('private-websocket-failure');
  }
}

const telemetryEnv = {
  CLOUD_AGENT_SENTRY_DSN: 'https://public@o1.ingest.sentry.io/42',
  CLOUD_AGENT_SENTRY_ENVIRONMENT: 'test',
  CF_VERSION_METADATA: { id: 'sentry-worker-test-version' },
};

/** The two Sentry vars a probe Durable Object needs to be instrumented, without a release id. */
export const SENTRY_PROBE_CREDENTIALS = {
  CLOUD_AGENT_SENTRY_DSN: telemetryEnv.CLOUD_AGENT_SENTRY_DSN,
  CLOUD_AGENT_SENTRY_ENVIRONMENT: telemetryEnv.CLOUD_AGENT_SENTRY_ENVIRONMENT,
};

function telemetryProbe(component: string) {
  const InstrumentedProbe = instrumentCloudAgentDurableObject(SentryDurableObjectProbe, component);
  return class extends InstrumentedProbe {
    constructor(ctx: DurableObjectState, env: Env) {
      super(ctx, { ...env, ...telemetryEnv });
    }
  };
}

export const SentrySessionProbe = telemetryProbe('session');
export const SentryLegacySessionProbe = telemetryProbe('legacy-session');
export const SentrySandboxControlProbe = telemetryProbe('sandbox-control');
export const SentrySandboxContainerProbe = telemetryProbe('sandbox-container');

/**
 * The proving probe whose protected `UTS_FEED` is the outage reader. The binding reaches the
 * Durable Object unchanged, so an outage answer stays distinguishable from an auth failure.
 */
export class SentryDownFeedProbe extends telemetryProbe('session') {
  constructor(ctx: DurableObjectState, env: Env) {
    const feed = (env as Env & UtsFeedProbeEnv).UTS_FEED_DOWN;
    if (feed === undefined) throw new Error('the UTS feed down probe binding is missing');
    super(ctx, { ...env, UTS_FEED: feed });
  }
}

export class SentryBillingAdmissionContainer extends instrumentCloudAgentDurableObject(
  SandboxContainers,
  'sandbox-container'
) {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, {
      ...env,
      ...telemetryEnv,
      CLOUD_AGENT_CONTAINER_CONCURRENCY_DISABLED: 'false',
      CONTAINER_USAGE_METER: {
        async recordStart() {
          return {
            success: false,
            error: {
              code: 'container_limit_reached',
              message: containerLimitError('user', 3).message,
            },
          };
        },
        async recordHeartbeat() {
          throw new Error('Unexpected meter heartbeat');
        },
        async recordStop() {
          throw new Error('Unexpected meter stop');
        },
        async getBillingMode() {
          return 'paid';
        },
        async getBillingPolicy() {
          return { policy: 'charged', admitted: true };
        },
      },
    });
  }
}

export class SentryDisabledProbe extends instrumentCloudAgentDurableObject(
  SentryDurableObjectProbe,
  'session'
) {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, { ...env, CLOUD_AGENT_SENTRY_DSN: undefined });
  }
}
