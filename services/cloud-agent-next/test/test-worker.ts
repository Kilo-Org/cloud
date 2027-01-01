/**
 * Test worker entry point.
 *
 * This is a separate worker entry for integration tests that excludes
 * the Sandbox DO (which requires @cloudflare/containers at runtime).
 *
 * The tests expose only the Durable Objects needed for runtime coverage.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { CloudAgentQueueReport } from '@kilocode/worker-utils/cloud-agent-queue-report';
import { UserKiloFacade as RealUserKiloFacade } from '../src/kilo-facade/user-kilo-facade.js';
import {
  KILO_FACADE_AUTH_TOKEN_HEADER,
  KILO_FACADE_GLOBAL_FEED_PATH,
  KILO_FACADE_USER_ID_HEADER,
} from '../src/kilo-facade/user-kilo-facade.js';
import type { SendCloudAgentSessionNotificationParams } from '../src/notifications-binding.js';
import { createTestSessionIngestDouble } from './integration/helpers/session-ingest-double.js';
import { SENTRY_PROBE_CREDENTIALS } from './integration/helpers/sentry-durable-object.js';
import { instrumentCloudAgentDurableObject } from '../src/sentry.js';
import {
  createTestSessionSyncDouble,
  createTestStsDouble,
} from './integration/helpers/session-sync-double.js';
import { isSandboxControlId } from '../src/sandbox-control/stub';
import {
  admitSandboxTerminalUpgrade,
  admitSandboxWrapperUpgrade,
} from '../src/sandbox-control/socket-admission.js';
import { SANDBOX_TERMINAL_PATH_PREFIX } from '../src/shared/sandbox-terminal-protocol.js';
import { admitPreviewTunnelUpgrade } from '../src/preview-tunnel/tunnel-admission.js';
import { PREVIEW_TUNNEL_PATH_PREFIX } from '../src/shared/preview-tunnel-protocol.js';
import { SandboxControlV2 } from '../src/control-plane/sandbox/sandbox-do';
import { SandboxSessionV2 } from '../src/control-plane/session/session-do';
import { getSandboxSessionStub } from '../src/sandbox-session/session-stub';
import { SESSION_ID_RE } from '../src/shared/protocol.js';
import { terminalPtyIdSchema } from '../src/shared/sandbox-control-protocol.js';
import {
  findPullRequestFile,
  listPullRequestFiles,
  resetHostedWorkspacePullRequestCachesForTest,
  type PullRequestTarget,
} from '../src/router/handlers/hosted-workspace-pull-request.js';
import type { Env } from '../src/types';
import {
  invalidateRuntimeReleaseCache,
  loadRuntimeRelease,
  type RuntimeArtifactReader,
} from '../src/sandbox-control/runtime-release-loader.js';

type RecordedPushCall = SendCloudAgentSessionNotificationParams;

const recordedNotificationCalls: RecordedPushCall[] = [];
let remainingNotificationDispatchFailures = 0;

type ProbeBucket = NonNullable<Env['RUNTIME_RELEASE_BUCKET']>;

const probeBucketContext = new AsyncLocalStorage<ProbeBucket>();

type RuntimeReleaseProbe = {
  requests: number;
  gets: number;
  heads: number;
  hold: boolean;
  gate: Promise<void>;
  releaseGate: () => void;
  reader: RuntimeArtifactReader;
};

function createRuntimeReleaseProbe(): RuntimeReleaseProbe {
  let releaseGate = () => {};
  const gate = new Promise<void>(resolve => {
    releaseGate = resolve;
  });
  const probe: RuntimeReleaseProbe = {
    requests: 0,
    gets: 0,
    heads: 0,
    hold: true,
    gate,
    releaseGate,
    reader: {
      async get(key) {
        const bucket = probeBucketContext.getStore();
        if (!bucket) throw new Error('Missing runtime release bucket');
        probe.gets += 1;
        if (probe.hold) await probe.gate;
        return bucket.get(key);
      },
      async head(key) {
        const bucket = probeBucketContext.getStore();
        if (!bucket) throw new Error('Missing runtime release bucket');
        probe.heads += 1;
        return bucket.head(key);
      },
    },
  };
  return probe;
}

let runtimeReleaseProbe = createRuntimeReleaseProbe();

// The Workers-runtime suite binds no `SESSION_INGEST` service and no Postgres,
// so replace the binding with a storage-backed double. Integration tests seed it
// through `runInDurableObject` on this same Durable Object. `SESSION_SYNC` and
// `STS` are replaced the same way so `/kilo/session` reads its tenant from a
// Session Sync double instead of taking a production fallback.
export class UserKiloFacade extends RealUserKiloFacade {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, {
      ...env,
      SESSION_INGEST: createTestSessionIngestDouble(ctx.storage),
      SESSION_SYNC: createTestSessionSyncDouble(ctx.storage),
      STS: createTestStsDouble(),
    });
  }
}

// The test Worker binds the production `SANDBOX_CONTROL`/`SANDBOX_SESSION`
// names to the control-plane V2 classes, matching production after the C1c flip.
export { SandboxControlV2 };

/**
 * The Session DO publishes to `SESSION_INGEST`; the workers suite binds no such
 * service, so give it the same storage-backed double the facade uses. Without
 * this, live-state publication paths are unreachable in integration tests.
 */
export class SandboxSessionV2TestDouble extends SandboxSessionV2 {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, { ...env, SESSION_INGEST: createTestSessionIngestDouble(ctx.storage) });
  }
}
export { SandboxSessionV2TestDouble as SandboxSessionV2 };
export { CloudAgentWorkspaceDO } from '../src/control-plane/workspace/workspace-do.js';
export { EnvironmentBuild } from '../src/environment-build/environment-build-do.js';
export { StreamTicketNonceDO } from '../src/persistence/StreamTicketNonceDO.js';
export { SandboxContainers } from '../src/sandbox-containers/SandboxContainers.js';
export { PreviewPortTestDO } from './integration/helpers/preview-port-test-do.js';
export { LegacyOutcomeSessionProbe } from './integration/helpers/legacy-outcome-session-probe.js';
export {
  SentryBillingAdmissionContainer,
  SentrySessionProbe,
  SentryLegacySessionProbe,
  SentrySandboxControlProbe,
  SentrySandboxContainerProbe,
  SentryDisabledProbe,
  SentryDownFeedProbe,
} from './integration/helpers/sentry-durable-object.js';
export { PreviewTunnel } from '../src/preview-tunnel/preview-tunnel-do.js';
export { AwsStackProxy } from '../src/aws-stack-proxy/aws-stack-proxy-do.js';
export { VercelSnapshotBuild } from '../src/legacy-runtime-tombstones.js';

const STREAM_PROBE_TELEMETRY = {
  ...SENTRY_PROBE_CREDENTIALS,
  // The UTS socket recheck reads its environment from `ENVIRONMENT`, and only the two UTS
  // environments resolve a feed gate. A dev deployment is what these probes model.
  ENVIRONMENT: 'development',
};

class SessionStreamProbeBase extends SandboxSessionV2 {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, { ...env, SESSION_INGEST: createTestSessionIngestDouble(ctx.storage) });
  }
}

const InstrumentedSessionStreamProbe = instrumentCloudAgentDurableObject(
  SessionStreamProbeBase,
  'session'
);

/**
 * The Session Durable Object with production Sentry instrumentation, so the stream tests exercise
 * the instrumented `env` a deployed session reads its feed binding from.
 */
export class SentrySessionStreamProbe extends InstrumentedSessionStreamProbe {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, { ...env, ...STREAM_PROBE_TELEMETRY });
  }
}

/** The same Durable Object over the outage probe feed, for the unavailable recheck. */
export class SentrySessionStreamDownProbe extends InstrumentedSessionStreamProbe {
  constructor(ctx: DurableObjectState, env: Env) {
    const feed = (env as Env & { UTS_FEED_DOWN?: Env['UTS_FEED'] }).UTS_FEED_DOWN;
    if (feed === undefined) throw new Error('the UTS feed down probe binding is missing');
    super(ctx, { ...env, ...STREAM_PROBE_TELEMETRY, UTS_FEED: feed });
  }
}

export {
  FeedReadsDownProbe,
  FeedReadsProbe,
  ProductionFeedReader,
  ProductionFeedReaderDown,
  SignerKeysProbe,
} from './integration/helpers/uts-feed-reader-probes.js';

type TestEnv = {
  CLOUD_AGENT_REPORT_QUEUE: Queue<CloudAgentQueueReport>;
  USER_KILO_FACADE: DurableObjectNamespace<UserKiloFacade>;
  SANDBOX_CONTROL: Env['SANDBOX_CONTROL'];
  SANDBOX_SESSION: Env['SANDBOX_SESSION'];
  NEXTAUTH_SECRET: Env['NEXTAUTH_SECRET'];
  PREVIEW_TUNNEL: Env['PREVIEW_TUNNEL'];
  RUNTIME_RELEASE_BUCKET: Env['RUNTIME_RELEASE_BUCKET'];
};

function routeToUserKiloFacade(request: Request, env: TestEnv, userId: string): Promise<Response> {
  const facade = env.USER_KILO_FACADE.get(env.USER_KILO_FACADE.idFromName(userId));
  const headers = new Headers(request.headers);
  headers.set(KILO_FACADE_USER_ID_HEADER, userId);
  headers.set(KILO_FACADE_AUTH_TOKEN_HEADER, 'test-token');
  return facade.fetch(new Request(request, { headers }));
}

function createTerminalUpgradeRequest(
  request: Request,
  role: 'browser' | 'wrapper',
  ptyId: string
): Request {
  const url = new URL(request.url);
  url.pathname = `/terminal/${role}`;
  url.search = '';
  url.searchParams.set('ptyId', ptyId);
  const headers = new Headers({ Upgrade: 'websocket' });
  if (role === 'wrapper') {
    const authorization = request.headers.get('Authorization');
    if (authorization !== null) headers.set('Authorization', authorization);
  }
  return new Request(url, { method: 'GET', headers });
}

function isTerminalRouteIdentity(ownerId: string, sessionId: string, ptyId: string): boolean {
  return (
    ownerId.length > 0 &&
    sessionId.startsWith('workspace_') &&
    SESSION_ID_RE.test(sessionId) &&
    terminalPtyIdSchema.safeParse(ptyId).success
  );
}

type HostedPullRequestScanPage = {
  files: unknown[];
  link?: string | null;
};

type HostedPullRequestScanScenario = {
  pages: Record<string, HostedPullRequestScanPage>;
  failPages: number[];
  gate: boolean;
  released: boolean;
  calls: number[];
  active: number;
};

let hostedPullRequestScanScenario: HostedPullRequestScanScenario | undefined;

export default {
  async fetch(request: Request, env: TestEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/sandbox-control/')) {
      const sandboxId = decodeURIComponent(url.pathname.slice('/sandbox-control/'.length));
      return admitSandboxWrapperUpgrade(request, env, sandboxId);
    }

    if (url.pathname.startsWith(SANDBOX_TERMINAL_PATH_PREFIX)) {
      const [sandboxId = '', terminalId = ''] = url.pathname
        .slice(SANDBOX_TERMINAL_PATH_PREFIX.length)
        .split('/')
        .map(decodeURIComponent);
      return admitSandboxTerminalUpgrade(request, env, sandboxId, terminalId);
    }

    if (url.pathname.startsWith(PREVIEW_TUNNEL_PATH_PREFIX)) {
      const sandboxId = decodeURIComponent(url.pathname.slice(PREVIEW_TUNNEL_PATH_PREFIX.length));
      return admitPreviewTunnelUpgrade(request, env, sandboxId);
    }

    if (url.pathname.startsWith('/sandbox-control-v2/')) {
      const upgradeHeader = request.headers.get('Upgrade');
      if (upgradeHeader?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }
      const sandboxId = decodeURIComponent(url.pathname.slice('/sandbox-control-v2/'.length));
      if (!sandboxId || sandboxId.includes('/') || !isSandboxControlId(sandboxId)) {
        return new Response('Invalid sandboxId', { status: 400 });
      }
      return env.SANDBOX_CONTROL.getByName(sandboxId).fetch(request);
    }

    if (url.pathname === '/terminal-test') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }
      const ownerId = url.searchParams.get('ownerId');
      const sessionId = url.searchParams.get('sessionId');
      const ptyId = url.searchParams.get('ptyId');
      if (
        ownerId === null ||
        sessionId === null ||
        ptyId === null ||
        !isTerminalRouteIdentity(ownerId, sessionId, ptyId)
      ) {
        return new Response('Invalid terminal identity', { status: 400 });
      }
      return getSandboxSessionStub(env, ownerId, sessionId).fetch(
        createTerminalUpgradeRequest(request, 'browser', ptyId)
      );
    }

    if (url.pathname.startsWith('/sandbox-terminal/')) {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }
      const segments = url.pathname.split('/');
      if (segments.length !== 5 || !segments[2] || !segments[3] || !segments[4]) {
        return new Response('Invalid terminal identity', { status: 400 });
      }
      let ownerId: string;
      try {
        ownerId = decodeURIComponent(segments[2]);
      } catch {
        return new Response('Invalid terminal identity', { status: 400 });
      }
      const sessionId = segments[3];
      const ptyId = segments[4];
      if (!isTerminalRouteIdentity(ownerId, sessionId, ptyId)) {
        return new Response('Invalid terminal identity', { status: 400 });
      }
      return getSandboxSessionStub(env, ownerId, sessionId).fetch(
        createTerminalUpgradeRequest(request, 'wrapper', ptyId)
      );
    }

    if (url.pathname === '/stream') {
      const upgradeHeader = request.headers.get('Upgrade');
      if (upgradeHeader !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }

      const sessionId = url.searchParams.get('sessionId');
      const userId = url.searchParams.get('userId') ?? 'test_user';

      if (!sessionId) {
        return new Response('Missing sessionId parameter', { status: 400 });
      }

      return getSandboxSessionStub(env, userId, sessionId).fetch(request);
    }

    if (url.pathname === '/stream-v2') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }
      const sessionId = url.searchParams.get('sessionId');
      if (!sessionId) {
        return new Response('Missing sessionId parameter', { status: 400 });
      }
      const streamUrl = new URL(request.url);
      streamUrl.pathname = '/stream';
      return env.SANDBOX_SESSION.getByName(sessionId).fetch(new Request(streamUrl, request));
    }

    if (url.pathname === '/test/hosted-pr-scan/reset' && request.method === 'POST') {
      if (hostedPullRequestScanScenario !== undefined) {
        hostedPullRequestScanScenario.released = true;
      }
      hostedPullRequestScanScenario = undefined;
      resetHostedWorkspacePullRequestCachesForTest();
      return Response.json({ ok: true });
    }

    if (url.pathname === '/test/hosted-pr-scan/config' && request.method === 'POST') {
      const body = await request.json<{
        pages?: Record<string, HostedPullRequestScanPage>;
        failPages?: number[];
        gate?: boolean;
      }>();
      resetHostedWorkspacePullRequestCachesForTest();
      hostedPullRequestScanScenario = {
        pages: body.pages ?? {},
        failPages: body.failPages ?? [],
        gate: body.gate === true,
        released: body.gate !== true,
        calls: [],
        active: 0,
      };
      return Response.json({ ok: true });
    }

    if (url.pathname === '/test/hosted-pr-scan/release' && request.method === 'POST') {
      if (hostedPullRequestScanScenario !== undefined) {
        hostedPullRequestScanScenario.released = true;
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === '/test/hosted-pr-scan/state') {
      const scenario = hostedPullRequestScanScenario;
      return Response.json({
        calls: scenario === undefined ? [] : [...scenario.calls],
        active: scenario?.active ?? 0,
        released: scenario?.released ?? true,
      });
    }

    if (url.pathname === '/test/hosted-pr-scan') {
      const scenario: HostedPullRequestScanScenario = hostedPullRequestScanScenario ?? {
        pages: {},
        failPages: [],
        gate: false,
        released: true,
        calls: [],
        active: 0,
      };
      const githubFetch: PullRequestTarget['githubFetch'] = async input => {
        const requestUrl = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        );
        const page = Number(requestUrl.searchParams.get('page') ?? '1');
        scenario.calls.push(page);
        if (scenario.failPages.includes(page)) {
          return new Response('{}', { status: 500 });
        }
        if (scenario.gate) {
          while (!scenario.released) await new Promise(resolve => setTimeout(resolve, 2));
        }
        const pageSpec = scenario.pages[String(page)] ?? { files: [] };
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (typeof pageSpec.link === 'string') headers.Link = pageSpec.link;
        return new Response(JSON.stringify(pageSpec.files), { status: 200, headers });
      };
      const owner = url.searchParams.get('owner') ?? 'Kilo-Org';
      const repo = url.searchParams.get('repo') ?? 'cloud';
      const target: PullRequestTarget = {
        owner,
        repo,
        repoFullName: `${owner}/${repo}`,
        number: Number(url.searchParams.get('number') ?? '145'),
        token: url.searchParams.get('token') ?? 'installation-token',
        routeKey: url.searchParams.get('routeKey') ?? 'user:usr_owner:direct',
        githubFetch,
      };
      const headSha = url.searchParams.get('headSha') ?? 'b'.repeat(40);
      const mode = url.searchParams.get('mode') ?? 'list';
      scenario.active += 1;
      try {
        if (mode === 'file') {
          const path = url.searchParams.get('path');
          if (path === null) return new Response('Missing path', { status: 400 });
          return Response.json({ match: await findPullRequestFile(target, headSha, path) });
        }
        return Response.json(await listPullRequestFiles(target, headSha));
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : 'scan_failed' },
          { status: 500 }
        );
      } finally {
        scenario.active -= 1;
      }
    }

    if (url.pathname === '/test/notification-jobs/fail-next' && request.method === 'POST') {
      remainingNotificationDispatchFailures += 1;
      return Response.json({ ok: true });
    }

    if (url.pathname === '/test/notification-jobs') {
      if (request.method === 'DELETE') {
        recordedNotificationCalls.length = 0;
        remainingNotificationDispatchFailures = 0;
        return Response.json({ ok: true });
      }
      return Response.json([...recordedNotificationCalls]);
    }

    if (url.pathname.startsWith('/kilo-test/')) {
      const userId = url.searchParams.get('userId') ?? 'test_user';
      const facadeUrl = new URL(request.url);
      facadeUrl.pathname = url.pathname.slice('/kilo-test'.length);
      facadeUrl.searchParams.delete('userId');
      return routeToUserKiloFacade(new Request(facadeUrl, request), env, userId);
    }

    if (url.pathname === '/kilo-scoped-event-test') {
      const userId = url.searchParams.get('userId') ?? 'test_user';
      const kiloSessionId = url.searchParams.get('kiloSessionId');
      if (!kiloSessionId) {
        return new Response('Missing kiloSessionId parameter', { status: 400 });
      }
      const facade = env.USER_KILO_FACADE.get(env.USER_KILO_FACADE.idFromName(userId));
      return facade.openPublicSessionEventStream(kiloSessionId);
    }

    if (url.pathname === '/kilo-global-feed-test') {
      const userId = url.searchParams.get('userId') ?? 'test_user';
      const facadeUrl = new URL(request.url);
      facadeUrl.pathname = KILO_FACADE_GLOBAL_FEED_PATH;
      facadeUrl.searchParams.delete('userId');
      facadeUrl.searchParams.set('userId', userId);
      const facade = env.USER_KILO_FACADE.get(env.USER_KILO_FACADE.idFromName(userId));
      return facade.fetch(new Request(facadeUrl, request));
    }

    if (url.pathname === '/test/runtime-release-cache/reset' && request.method === 'POST') {
      invalidateRuntimeReleaseCache();
      runtimeReleaseProbe = createRuntimeReleaseProbe();
      return Response.json({
        requests: runtimeReleaseProbe.requests,
        gets: runtimeReleaseProbe.gets,
        heads: runtimeReleaseProbe.heads,
      });
    }

    if (url.pathname === '/test/runtime-release-cache/release' && request.method === 'POST') {
      runtimeReleaseProbe.hold = false;
      runtimeReleaseProbe.releaseGate();
      return Response.json({
        requests: runtimeReleaseProbe.requests,
        gets: runtimeReleaseProbe.gets,
        heads: runtimeReleaseProbe.heads,
      });
    }

    if (url.pathname === '/test/runtime-release-cache/stats' && request.method === 'GET') {
      return Response.json({
        requests: runtimeReleaseProbe.requests,
        gets: runtimeReleaseProbe.gets,
        heads: runtimeReleaseProbe.heads,
      });
    }

    if (url.pathname === '/test/runtime-release-cache/load' && request.method === 'POST') {
      const bucket = env.RUNTIME_RELEASE_BUCKET;
      if (!bucket) return Response.json({ ok: false }, { status: 500 });
      let descriptor: unknown;
      try {
        const body = await request.json<{ descriptor?: unknown }>();
        descriptor = body.descriptor;
      } catch {
        return new Response('Invalid JSON', { status: 400 });
      }
      if (typeof descriptor !== 'string') {
        return new Response('Missing descriptor', { status: 400 });
      }
      const probe = runtimeReleaseProbe;
      probe.requests += 1;
      try {
        const release = await probeBucketContext.run(bucket, () =>
          loadRuntimeRelease(descriptor, probe.reader)
        );
        return Response.json({ ok: true, format: release.format });
      } catch {
        return Response.json({ ok: false }, { status: 422 });
      }
    }

    return new Response('Not Found', { status: 404 });
  },
};
