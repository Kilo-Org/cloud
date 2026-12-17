import { describe, expect, it } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chmodSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PINNED_CLIS } from '../../../scripts/runtime-cli-artifact.js';
import { CONTROL_PLANE_TIMERS } from '../../../src/shared/control-plane-timers.js';
import {
  CONTROL_PLANE_REVIEW_PUBLICATION_RESULT_EVENT,
  type ControlPlaneWrapperFrame,
} from '../../../src/shared/control-plane-protocol.js';
import { buildGitHubReviewPublishConfigContent } from '../github-review-publish-config.js';
import { createMessageId } from '../../../src/shared/message-id.js';
import { createKiloRuntime } from './kilo-runtime.js';
import { createTurnManager } from './turn.js';
import { runtimeKey } from './prepare.js';

const binary = process.env.KILO2_BINARY;
const suite = binary ? describe : describe.skip;

const TARGET = {
  repo: 'acme/widgets',
  pullRequestNumber: 42,
  appType: 'standard',
  botUserId: '9001',
} as const;

const MODEL = {
  id: 'fake-deterministic',
  name: 'Fixture model',
  context_length: 128000,
  max_completion_tokens: 4096,
  isFree: true,
  pricing: { prompt: '0', completion: '0' },
  opencode: { ai_sdk_provider: 'openai-compatible' },
};

async function buildPublishBinary(): Promise<string> {
  const entry = fileURLToPath(new URL('../github-review-publish-mcp.ts', import.meta.url));
  const outdir = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo2-review-publish-'));
  const build = await Bun.build({
    entrypoints: [entry],
    outdir,
    naming: 'github-review-publish-mcp',
    target: 'bun',
    minify: true,
  });
  const output = build.outputs[0]?.path;
  if (!build.success || !output) throw new Error('review publish MCP build failed');
  chmodSync(output, 0o755);
  return output;
}

function catalogFixture(
  options: { failAlways?: boolean; review?: boolean; invalidModels?: boolean } = {}
) {
  const seen: string[] = [];
  let modelFetches = 0;
  let chatRequests = 0;
  let commentPosts = 0;
  let createdComment: string | null = null;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      seen.push(`${request.method} ${url.pathname}`);
      if (url.pathname === '/v1/models' || url.pathname.endsWith('/models')) {
        modelFetches += 1;
        if (options.invalidModels) return Response.json({ data: {} });
        if (options.failAlways || modelFetches === 1) {
          return Response.json(
            { error: { message: 'temporary catalog failure' } },
            { status: 500 }
          );
        }
        return Response.json({ data: [MODEL] });
      }
      if (url.pathname === '/api/profile') {
        return Response.json({
          user: {
            id: 'user-1',
            email: 'user-1@example.com',
            name: 'Fixture User',
            image: 'https://example.com/avatar.png',
          },
          hasPersonalAccount: true,
        });
      }
      if (url.pathname === '/api/defaults') return Response.json({});
      if (url.pathname.endsWith('/chat/completions')) {
        chatRequests += 1;
        const chunk = (delta: unknown, finish: string | null) =>
          `data: ${JSON.stringify({
            id: 'fixture',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'fake-deterministic',
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        if (options.review === false) {
          return new Response(
            chunk({ role: 'assistant', content: 'Task completed.' }, null) +
              chunk({}, 'stop') +
              'data: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } }
          );
        }
        if (chatRequests === 1) {
          const delta = {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_publish_1',
                type: 'function',
                function: {
                  name: 'code_review_publish_review_summary',
                  arguments: JSON.stringify({ body: 'Review summary from fixture.' }),
                },
              },
            ],
          };
          return new Response(chunk(delta, null) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n', {
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        return new Response(
          chunk({ role: 'assistant', content: 'Review summary published.' }, null) +
            chunk({}, 'stop') +
            'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } }
        );
      }
      if (request.method === 'GET' && url.pathname.endsWith('/issues/42/comments')) {
        return Response.json([]);
      }
      if (request.method === 'POST' && url.pathname.endsWith('/issues/42/comments')) {
        commentPosts += 1;
        const body = (await request.json()) as { body: string };
        createdComment = body.body;
        return Response.json({
          id: 77,
          body: createdComment,
          user: { id: 9001 },
          html_url: 'https://example.com/77',
        });
      }
      if (request.method === 'GET' && url.pathname.endsWith('/issues/comments/77')) {
        return Response.json({
          id: 77,
          body: createdComment,
          user: { id: 9001 },
          html_url: 'https://example.com/77',
        });
      }
      return Response.json({}, { status: 200 });
    },
  });
  return {
    url: server.url.origin,
    seen,
    modelFetches: () => modelFetches,
    chatRequests: () => chatRequests,
    commentPosts: () => commentPosts,
    comments: () => createdComment,
    stop: () => server.stop(true),
  };
}

async function waitForTransientCatalog(
  harness: {
    checkModelCatalog?: (input: {
      sessionId: string;
      directory: string;
      model: string;
      signal?: AbortSignal;
    }) => Promise<{ state: string }>;
  },
  spec: { kiloSessionId: string; directory: string }
) {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const check = await harness.checkModelCatalog?.({
      sessionId: spec.kiloSessionId,
      directory: spec.directory,
      model: 'fake-deterministic',
    });
    if (check?.state === 'transient_failure') return;
    if (Date.now() >= deadline)
      throw new Error(`catalog did not settle as transient: ${check?.state ?? 'unavailable'}`);
    await Bun.sleep(250);
  }
}

suite('real Kilo v2 review catalog recovery', () => {
  it('restarts once on a transient catalog failure and publishes the same review', async () => {
    if (!binary || process.env.KILO_RUNTIME_HARNESS !== 'kilo2')
      throw new Error('KILO2_BINARY and KILO_RUNTIME_HARNESS=kilo2 are required');
    const version = Bun.spawnSync([binary, '--version']);
    expect(version.stdout.toString().trim()).toBe(PINNED_CLIS.kilo2.reportedVersion);
    const fixture = catalogFixture();
    const publishBinary = await buildPublishBinary();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo2-catalog-recovery-'));
    const directory = path.join(root, 'workspace');
    await fs.mkdir(directory);
    const baseConfig = {
      autoupdate: false,
      snapshot: false,
      permission: { '*': 'allow' },
      provider: {
        kilo: {
          options: {
            apiKey: 'local-test',
            kilocodeToken: 'local-test',
            baseURL: `${fixture.url}/api/openrouter`,
          },
        },
      },
      model: 'kilo/fake-deterministic',
      agents: { title: { disabled: true } },
    };
    const configContent = buildGitHubReviewPublishConfigContent({
      configContentJson: JSON.stringify(baseConfig),
      binaryPath: publishBinary,
    });
    if (configContent === null) throw new Error('fixture config failed');
    const env = {
      PATH: `${path.dirname(binary)}:${process.env.PATH ?? ''}`,
      HOME: root,
      XDG_DATA_HOME: path.join(root, 'data'),
      XDG_CONFIG_HOME: path.join(root, 'config'),
      XDG_CACHE_HOME: path.join(root, 'cache'),
      XDG_STATE_HOME: path.join(root, 'state'),
      KILO_API_KEY: 'local-test',
      KILO_AUTH_CONTENT: JSON.stringify({ kilo: { type: 'api', key: 'local-test' } }),
      KILO_API_URL: fixture.url,
      KILO_AI_GATEWAY_URL: `${fixture.url}/v1`,
      KILO_CONFIG_CONTENT: configContent,
      KILO_DISABLE_FFF: '1',
      KILO_GITHUB_REVIEW_TARGET: JSON.stringify(TARGET),
      GH_TOKEN: 'ghs_fixture',
      KILO_GITHUB_REVIEW_API_BASE: fixture.url,
    };
    const frames: ControlPlaneWrapperFrame[] = [];
    const diagnostics: Array<{ event: string; fields: Record<string, unknown> }> = [];
    let restarts = 0;
    const spec = {
      sessionId: `workspace_${'r'.repeat(10)}`,
      kiloSessionId: `ses_${'c'.repeat(26)}`,
      directory,
      createdOnPlatform: 'code-review',
      githubReviewTarget: TARGET,
      attemptId: 'catalog-recovery',
    };
    const runtime = createKiloRuntime({
      directory,
      env,
      timers: CONTROL_PLANE_TIMERS,
      pidfileDirectory: path.join(root, 'pids'),
      log: message => {
        if (process.env.KILO2_TEST_LOG) console.error(message);
      },
      onNativeDiagnostic: (event, fields) => diagnostics.push({ event, fields }),
      onEvent: event => manager.observeKiloEvent(event),
      onHarnessActivity: event => manager.observeActivity(event),
      onActivityChange: () => manager.refreshActivity(runtimeKey(spec)),
      onFeedInterrupted: id => manager.onFeedInterrupted(id, runtimeKey(spec)),
      onRestart: info => {
        if (info.reason === 'catalog') restarts += 1;
        manager.onRuntimeRestart({ ...info, key: runtimeKey(spec) });
      },
      onDeadline: (identity, reason, retry, stopped) =>
        manager.onNativeDeadline(identity, reason, retry, runtimeKey(spec), stopped),
    });
    const manager = createTurnManager({
      timers: CONTROL_PLANE_TIMERS,
      runtimes: { get: key => (key === runtimeKey(spec) ? runtime : undefined) },
      emit: frame => frames.push(frame),
      log: message => {
        if (process.env.KILO2_TEST_LOG) console.error(message);
      },
      onDiagnostic: (event, fields) => diagnostics.push({ event, fields }),
    });
    const outcomes = () =>
      frames.flatMap(frame => (frame.type === 'session.outcome' ? [frame] : []));
    const publicationResults = () =>
      frames.flatMap(frame =>
        frame.type === 'session.events'
          ? frame.events
              .filter(event => event.type === CONTROL_PLANE_REVIEW_PUBLICATION_RESULT_EVENT)
              .map(event => event.properties)
          : []
      );
    try {
      const harness = await runtime.ensure();
      await harness.open({
        sessionId: spec.kiloSessionId,
        directory,
        env,
        restoreFiles: false,
        onRestore() {},
      });
      manager.registerRoute(spec);
      await waitForTransientCatalog(harness, spec);
      manager.submit(spec.sessionId, {
        messageId: createMessageId(),
        turn: { type: 'prompt', prompt: 'Review the pull request.' },
        agent: { mode: 'code', model: 'fake-deterministic' },
      });
      const deadline = Date.now() + 120_000;
      while (outcomes().length === 0) {
        if (Date.now() > deadline) {
          throw new Error(
            `review did not settle: outcomes=${JSON.stringify(outcomes())} seen=${JSON.stringify(
              fixture.seen
            )}`
          );
        }
        await Bun.sleep(50);
      }
      expect(restarts).toBe(1);
      expect(diagnostics).toContainEqual({
        event: 'wrapper.lifecycle',
        fields: { phase: 'kilo_restarting', kiloRestartReason: 'catalog' },
      });
      expect(diagnostics).toContainEqual({
        event: 'wrapper.lifecycle',
        fields: { phase: 'kilo_restarted', kiloRestartReason: 'catalog' },
      });
      expect(diagnostics).toContainEqual({
        event: 'wrapper.lifecycle',
        fields: {
          phase: 'catalog_recovery',
          catalogFailureKind: 'http',
          catalogFailureStatus: 500,
          catalogRecoveryOutcome: 'recovered',
          sessionId: spec.sessionId,
          kiloSessionId: spec.kiloSessionId,
        },
      });
      expect(fixture.modelFetches()).toBe(2);
      expect(fixture.chatRequests()).toBe(2);
      expect(fixture.commentPosts()).toBe(1);
      expect(fixture.comments()).toContain('Review summary from fixture.');
      expect(publicationResults()).toEqual([
        expect.objectContaining({ signal: 'verified', recovery: 'sealed' }),
      ]);
      expect(outcomes()).toMatchObject([
        { status: 'completed', lastMessageId: expect.any(String) },
      ]);
      expect(outcomes()).toHaveLength(1);
      if (process.env.KILO2_TEST_LOG) {
        console.error(
          'catalog_recovery_real case=transient outcome=completed publication=verified commentPosts=1 restarts=1 catalogFetches=2 chatRequests=2'
        );
      }
    } finally {
      await runtime.shutdown();
      await fixture.stop();
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(path.dirname(publishBinary), { recursive: true, force: true });
    }
  }, 180_000);

  it('keeps a persistent catalog failure to one restart and one native failure', async () => {
    if (!binary || process.env.KILO_RUNTIME_HARNESS !== 'kilo2')
      throw new Error('KILO2_BINARY and KILO_RUNTIME_HARNESS=kilo2 are required');
    const fixture = catalogFixture({ failAlways: true });
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo2-catalog-persistent-'));
    const directory = path.join(root, 'workspace');
    await fs.mkdir(directory);
    const env = {
      PATH: `${path.dirname(binary)}:${process.env.PATH ?? ''}`,
      HOME: root,
      XDG_DATA_HOME: path.join(root, 'data'),
      XDG_CONFIG_HOME: path.join(root, 'config'),
      XDG_CACHE_HOME: path.join(root, 'cache'),
      XDG_STATE_HOME: path.join(root, 'state'),
      KILO_API_KEY: 'local-test',
      KILO_AUTH_CONTENT: JSON.stringify({ kilo: { type: 'api', key: 'local-test' } }),
      KILO_API_URL: fixture.url,
      KILO_AI_GATEWAY_URL: `${fixture.url}/v1`,
      KILO_CONFIG_CONTENT: JSON.stringify({
        autoupdate: false,
        snapshot: false,
        permission: { '*': 'allow' },
        provider: {
          kilo: {
            options: {
              apiKey: 'local-test',
              kilocodeToken: 'local-test',
              baseURL: `${fixture.url}/api/openrouter`,
            },
          },
        },
        model: 'kilo/fake-deterministic',
        agents: { title: { disabled: true } },
      }),
      KILO_DISABLE_FFF: '1',
    };
    const frames: ControlPlaneWrapperFrame[] = [];
    const diagnostics: Array<{ event: string; fields: Record<string, unknown> }> = [];
    let restarts = 0;
    const spec = {
      sessionId: `workspace_${'p'.repeat(10)}`,
      kiloSessionId: `ses_${'d'.repeat(26)}`,
      directory,
      createdOnPlatform: 'code-review',
      attemptId: 'catalog-persistent',
    };
    const runtime = createKiloRuntime({
      directory,
      env,
      timers: CONTROL_PLANE_TIMERS,
      pidfileDirectory: path.join(root, 'pids'),
      log: message => {
        if (process.env.KILO2_TEST_LOG) console.error(message);
      },
      onEvent: event => manager.observeKiloEvent(event),
      onHarnessActivity: event => manager.observeActivity(event),
      onActivityChange: () => manager.refreshActivity(runtimeKey(spec)),
      onFeedInterrupted: id => manager.onFeedInterrupted(id, runtimeKey(spec)),
      onRestart: info => {
        if (info.reason === 'catalog') restarts += 1;
        manager.onRuntimeRestart({ ...info, key: runtimeKey(spec) });
      },
    });
    const manager = createTurnManager({
      timers: CONTROL_PLANE_TIMERS,
      runtimes: { get: key => (key === runtimeKey(spec) ? runtime : undefined) },
      emit: frame => frames.push(frame),
      onDiagnostic: (event, fields) => diagnostics.push({ event, fields }),
    });
    const outcomes = () =>
      frames.flatMap(frame => (frame.type === 'session.outcome' ? [frame] : []));
    try {
      const harness = await runtime.ensure();
      await harness.open({
        sessionId: spec.kiloSessionId,
        directory,
        env,
        restoreFiles: false,
        onRestore() {},
      });
      manager.registerRoute(spec);
      await waitForTransientCatalog(harness, spec);
      manager.submit(spec.sessionId, {
        messageId: createMessageId(),
        turn: { type: 'prompt', prompt: 'Review the pull request.' },
        agent: { mode: 'code', model: 'fake-deterministic' },
      });
      const deadline = Date.now() + 120_000;
      while (outcomes().length === 0) {
        if (Date.now() > deadline) {
          throw new Error(`persistent failure did not settle: ${JSON.stringify(outcomes())}`);
        }
        await Bun.sleep(50);
      }
      expect(restarts).toBe(1);
      expect(fixture.modelFetches()).toBeGreaterThanOrEqual(2);
      expect(outcomes()).toMatchObject([
        {
          status: 'failed',
          assistantReason: 'model_catalog_unavailable',
          reason: expect.stringContaining('model catalog'),
        },
      ]);
      expect(outcomes()).toHaveLength(1);
      expect(fixture.chatRequests()).toBe(0);
      expect(diagnostics).toContainEqual({
        event: 'wrapper.lifecycle',
        fields: {
          phase: 'catalog_recovery',
          catalogFailureKind: 'http',
          catalogFailureStatus: 500,
          catalogRecoveryOutcome: 'unresolved',
          sessionId: spec.sessionId,
          kiloSessionId: spec.kiloSessionId,
        },
      });
      if (process.env.KILO2_TEST_LOG) {
        console.error(
          `catalog_recovery_real case=persistent outcome=failed reason=model_catalog_unavailable restarts=1 catalogFetches=${fixture.modelFetches()} chatRequests=0`
        );
      }
    } finally {
      await runtime.shutdown();
      await fixture.stop();
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});

suite('real Kilo v2 ordinary session catalog recovery', () => {
  async function startOrdinarySession(
    fixture: ReturnType<typeof catalogFixture>,
    suffix: string,
    warmCatalog = true
  ) {
    if (!binary || process.env.KILO_RUNTIME_HARNESS !== 'kilo2')
      throw new Error('KILO2_BINARY and KILO_RUNTIME_HARNESS=kilo2 are required');
    const fixtureUrl = fixture.url;
    let root: string | undefined;
    let runtime: ReturnType<typeof createKiloRuntime> | undefined;
    try {
      const sessionRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), `kilo2-catalog-ordinary-${suffix}-`)
      );
      root = sessionRoot;
      const directory = path.join(sessionRoot, 'workspace');
      await fs.mkdir(directory);
      const env = {
        PATH: `${path.dirname(binary)}:${process.env.PATH ?? ''}`,
        HOME: sessionRoot,
        XDG_DATA_HOME: path.join(sessionRoot, 'data'),
        XDG_CONFIG_HOME: path.join(sessionRoot, 'config'),
        XDG_CACHE_HOME: path.join(sessionRoot, 'cache'),
        XDG_STATE_HOME: path.join(sessionRoot, 'state'),
        KILO_API_KEY: 'local-test',
        KILO_AUTH_CONTENT: JSON.stringify({ kilo: { type: 'api', key: 'local-test' } }),
        KILO_API_URL: fixtureUrl,
        KILO_AI_GATEWAY_URL: `${fixtureUrl}/v1`,
        KILO_CONFIG_CONTENT: JSON.stringify({
          autoupdate: false,
          snapshot: false,
          permission: { '*': 'allow' },
          provider: {
            kilo: {
              options: {
                apiKey: 'local-test',
                kilocodeToken: 'local-test',
                baseURL: `${fixtureUrl}/api/openrouter`,
              },
            },
          },
          model: 'kilo/fake-deterministic',
          agents: { title: { disabled: true } },
        }),
        KILO_DISABLE_FFF: '1',
      };
      const frames: ControlPlaneWrapperFrame[] = [];
      const diagnostics: Array<{ event: string; fields: Record<string, unknown> }> = [];
      let restarts = 0;
      const spec = {
        sessionId: `workspace_${'o'.repeat(27)}`,
        kiloSessionId: `ses_${'e'.repeat(26)}`,
        directory,
        createdOnPlatform: 'cloud-agent-web',
        attemptId: `catalog-${suffix}`,
      };
      const createdRuntime = createKiloRuntime({
        directory,
        env,
        timers: CONTROL_PLANE_TIMERS,
        pidfileDirectory: path.join(sessionRoot, 'pids'),
        log: message => {
          if (process.env.KILO2_TEST_LOG) console.error(message);
        },
        onEvent: event => manager.observeKiloEvent(event),
        onHarnessActivity: event => manager.observeActivity(event),
        onActivityChange: () => manager.refreshActivity(runtimeKey(spec)),
        onFeedInterrupted: id => manager.onFeedInterrupted(id, runtimeKey(spec)),
        onRestart: info => {
          if (info.reason === 'catalog') restarts += 1;
          manager.onRuntimeRestart({ ...info, key: runtimeKey(spec) });
        },
      });
      runtime = createdRuntime;
      const manager = createTurnManager({
        timers: CONTROL_PLANE_TIMERS,
        runtimes: { get: key => (key === runtimeKey(spec) ? createdRuntime : undefined) },
        emit: frame => frames.push(frame),
        log: message => {
          if (process.env.KILO2_TEST_LOG) console.error(message);
        },
        onDiagnostic: (event, fields) => diagnostics.push({ event, fields }),
      });
      const outcomes = () =>
        frames.flatMap(frame => (frame.type === 'session.outcome' ? [frame] : []));
      const harness = await createdRuntime.ensure();
      await harness.open({
        sessionId: spec.kiloSessionId,
        directory,
        env,
        restoreFiles: false,
        onRestore() {},
      });
      manager.registerRoute(spec);
      if (warmCatalog) await waitForTransientCatalog(harness, spec);
      manager.submit(spec.sessionId, {
        messageId: createMessageId(),
        turn: { type: 'prompt', prompt: 'Run the requested task.' },
        agent: { mode: 'code', model: 'fake-deterministic' },
        initialPrompt: true,
      });
      async function waitForOutcome(timeoutMs: number) {
        const deadline = Date.now() + timeoutMs;
        while (outcomes().length === 0) {
          if (Date.now() > deadline) throw new Error('ordinary session did not settle');
          await Bun.sleep(50);
        }
      }
      async function cleanup() {
        try {
          await createdRuntime.shutdown();
        } finally {
          await fs.rm(sessionRoot, { recursive: true, force: true });
        }
      }
      return { spec, outcomes, diagnostics, restarts: () => restarts, waitForOutcome, cleanup };
    } catch (error) {
      if (runtime !== undefined) await runtime.shutdown().catch(() => undefined);
      if (root !== undefined) await fs.rm(root, { recursive: true, force: true });
      throw error;
    }
  }

  it('restarts once on a transient catalog failure and completes the same turn', async () => {
    let fixture: ReturnType<typeof catalogFixture> | undefined;
    let session: Awaited<ReturnType<typeof startOrdinarySession>> | undefined;
    try {
      fixture = catalogFixture({ review: false });
      session = await startOrdinarySession(fixture, 'transient');
      await session.waitForOutcome(120_000);
      expect(session.restarts()).toBe(1);
      expect(session.diagnostics).toContainEqual({
        event: 'wrapper.lifecycle',
        fields: {
          phase: 'catalog_recovery',
          catalogFailureKind: 'http',
          catalogFailureStatus: 500,
          catalogRecoveryOutcome: 'recovered',
          sessionId: session.spec.sessionId,
          kiloSessionId: session.spec.kiloSessionId,
        },
      });
      expect(fixture.modelFetches()).toBe(2);
      expect(fixture.chatRequests()).toBe(1);
      expect(session.outcomes()).toMatchObject([
        { status: 'completed', lastMessageId: expect.any(String) },
      ]);
      expect(session.outcomes()).toHaveLength(1);
      if (process.env.KILO2_TEST_LOG) {
        console.error(
          'catalog_ordinary_real case=transient outcome=completed restarts=1 catalogFetches=2 chatRequests=1'
        );
      }
    } finally {
      try {
        await session?.cleanup();
      } finally {
        await fixture?.stop();
      }
    }
  }, 180_000);

  it('keeps a persistent catalog failure to one restart and one native failure', async () => {
    let fixture: ReturnType<typeof catalogFixture> | undefined;
    let session: Awaited<ReturnType<typeof startOrdinarySession>> | undefined;
    try {
      fixture = catalogFixture({ failAlways: true, review: false });
      session = await startOrdinarySession(fixture, 'persistent');
      await session.waitForOutcome(120_000);
      expect(session.restarts()).toBe(1);
      expect(fixture.modelFetches()).toBeGreaterThanOrEqual(2);
      expect(session.outcomes()).toMatchObject([
        {
          status: 'failed',
          assistantReason: 'model_catalog_unavailable',
          reason: expect.stringContaining('model catalog'),
        },
      ]);
      expect(session.outcomes()).toHaveLength(1);
      expect(fixture.chatRequests()).toBe(0);
      expect(session.diagnostics).toContainEqual({
        event: 'wrapper.lifecycle',
        fields: {
          phase: 'catalog_recovery',
          catalogFailureKind: 'http',
          catalogFailureStatus: 500,
          catalogRecoveryOutcome: 'unresolved',
          sessionId: session.spec.sessionId,
          kiloSessionId: session.spec.kiloSessionId,
        },
      });
      if (process.env.KILO2_TEST_LOG) {
        console.error(
          'catalog_ordinary_real case=persistent outcome=failed reason=model_catalog_unavailable restarts=1 chatRequests=0'
        );
      }
    } finally {
      try {
        await session?.cleanup();
      } finally {
        await fixture?.stop();
      }
    }
  }, 180_000);

  it('keeps an ordinary schema catalog failure on the existing path without restarting', async () => {
    let fixture: ReturnType<typeof catalogFixture> | undefined;
    let session: Awaited<ReturnType<typeof startOrdinarySession>> | undefined;
    try {
      fixture = catalogFixture({ invalidModels: true, review: false });
      session = await startOrdinarySession(fixture, 'schema', false);
      await session.waitForOutcome(120_000);
      expect(session.restarts()).toBe(0);
      expect(fixture.chatRequests()).toBe(0);
      expect(session.outcomes()).toMatchObject([
        {
          status: 'failed',
          assistantReason: 'model_catalog_unavailable',
          reason: expect.stringContaining('model catalog'),
        },
      ]);
      expect(session.outcomes()).toHaveLength(1);
      expect(
        session.diagnostics.filter(diagnostic => diagnostic.fields.phase === 'catalog_recovery')
      ).toEqual([]);
      if (process.env.KILO2_TEST_LOG) {
        console.error(
          'catalog_ordinary_real case=schema outcome=failed reason=model_catalog_unavailable restarts=0 chatRequests=0'
        );
      }
    } finally {
      try {
        await session?.cleanup();
      } finally {
        await fixture?.stop();
      }
    }
  }, 180_000);
});
