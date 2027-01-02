import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './helpers/fake-credentials.js';
import { env, evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import type { CloudAgentQueueReport } from '@kilocode/worker-utils/cloud-agent-queue-report';
import { CloudAgentQueueReportSchema } from '@kilocode/worker-utils/cloud-agent-queue-report';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallbackJob } from '../../src/callbacks/types.js';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { CALLBACK_QUEUE_SEND_TIMEOUT_MS } from '../../src/control-plane/session/callbacks.js';
import { controlPlaneMessages } from '../../src/control-plane/session/sqlite-schema.js';
import { logger } from '../../src/logger.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { parsePendingRunReport } from '../../src/sandbox-session/report-outbox.js';
import { createMessageId } from '../../src/session/message-id.js';
import { CLOUD_AGENT_COMPUTE_ACCOUNT_LIMIT_CODE_ENV } from '../../src/telemetry/control-plane-failure.js';
import type {
  ControlPlaneEvent,
  ControlPlanePromptPayload,
} from '../../src/shared/control-plane-protocol.js';
import { CONTROL_PLANE_TIMERS } from '../../src/shared/control-plane-timers.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import { waitFor } from './wait-for.js';

type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

const NATIVE_KILO_TOKEN = FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN;
const QUEUED_BACKSTOP_MS = CONTROL_PLANE_TIMERS.session.queuedBackstopMs;

function newSessionId(): string {
  return `workspace_${crypto.randomUUID()}`;
}
function kiloSessionId(): string {
  return `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
}

function metadata(input: { sessionId: string; kiloSessionId: string; sandboxId: string }) {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: input.sessionId,
      userId: 'user_123',
      orgId: 'org_123',
      createdOnPlatform: 'cloud-agent-web',
    },
    auth: { kiloSessionId: input.kiloSessionId, kilocodeToken: NATIVE_KILO_TOKEN },
    agent: { mode: 'code', model: 'test/model' },
    repository: { type: 'github', repo: 'acme/widgets', upstreamBranch: 'main' },
    workspace: {
      branchName: 'kilo/test-branch',
      sandboxId: input.sandboxId,
      sandboxProvider: 'cloudflare-containers',
    },
    callback: { target: { url: 'https://callback.test/hook' } },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

function promptPayload(messageId: string, prompt = 'hello'): ControlPlanePromptPayload {
  return {
    messageId,
    turn: { type: 'prompt', prompt },
    agent: { mode: 'code', model: 'test/model' },
  };
}

/** A command turn may carry no model, so the message has no admitted model. */
function commandPayload(messageId: string): ControlPlanePromptPayload {
  return {
    messageId,
    turn: { type: 'command', command: 'review', arguments: '' },
    agent: { mode: 'code' },
  };
}

type Captured = {
  reports: CloudAgentQueueReport[];
  callbacks: CallbackJob[];
};

/** Overrides the two outbound queues with in-memory captures the DO reads lazily. */
async function installCapturedQueues(stub: DurableObjectStub<SandboxSessionV2>): Promise<Captured> {
  const captured: Captured = { reports: [], callbacks: [] };
  await runInDurableObject(stub, instance => {
    instance.env.CLOUD_AGENT_REPORT_QUEUE = {
      send: async (report: CloudAgentQueueReport) => {
        captured.reports.push(report);
      },
      sendBatch: async (messages: Iterable<{ body: CloudAgentQueueReport }>) => {
        for (const message of messages) captured.reports.push(message.body);
      },
    } as never;
    instance.env.CALLBACK_QUEUE = {
      send: async (job: CallbackJob) => {
        captured.callbacks.push(job);
      },
    } as never;
  });
  return captured;
}

async function installPeer(
  stub: DurableObjectStub<SandboxSessionV2>,
  peer: FakeSandboxPeer
): Promise<void> {
  await runInDurableObject(stub, instance => {
    instance.sandboxPeerFor = () => peer;
  });
}

async function messageStatus(
  stub: DurableObjectStub<SandboxSessionV2>,
  messageId: string
): Promise<string | null> {
  const result = await stub.getMessageResult(messageId);
  return result.type === 'found' ? result.result.status : null;
}

/** Drives the alarm, which repairs both outboxes; makes queue capture deterministic. */
async function flush(stub: DurableObjectStub<SandboxSessionV2>): Promise<void> {
  await runInDurableObject(stub, instance => instance.alarm());
}

/** Injects custom queue behaviour (for failure/retry tests) the DO reads lazily. */
async function installQueues(
  stub: DurableObjectStub<SandboxSessionV2>,
  sendReport: (report: CloudAgentQueueReport) => Promise<void>,
  sendCallback: (job: CallbackJob) => Promise<void>
): Promise<void> {
  await runInDurableObject(stub, instance => {
    instance.env.CLOUD_AGENT_REPORT_QUEUE = {
      send: sendReport,
      sendBatch: async (messages: Iterable<{ body: CloudAgentQueueReport }>) => {
        for (const message of messages) await sendReport(message.body);
      },
    } as never;
    instance.env.CALLBACK_QUEUE = { send: sendCallback } as never;
  });
}

async function readAlarm(stub: DurableObjectStub<SandboxSessionV2>): Promise<number | null> {
  return await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
}

async function setup(callbackUrl = 'https://callback.test/hook'): Promise<{
  sessionId: string;
  kiloSessionId: string;
  stub: DurableObjectStub<SandboxSessionV2>;
  peer: FakeSandboxPeer;
}> {
  const sessionId = newSessionId();
  const sessionKiloSessionId = kiloSessionId();
  const sandboxId = `ses-${crypto.randomUUID().replaceAll('-', '')}`;
  const stub = sessions.getByName(sessionId);
  const sessionMetadata = metadata({ sessionId, kiloSessionId: sessionKiloSessionId, sandboxId });
  sessionMetadata.callback = { target: { url: callbackUrl } };
  await stub.registerSessionFromMetadata({
    metadata: sessionMetadata,
    sandboxSelection: { provider: 'cloudflare-containers' },
  });
  const peer = new FakeSandboxPeer();
  peer.prepareView = peer.view('ready');
  await installPeer(stub, peer);
  return { sessionId, kiloSessionId: sessionKiloSessionId, stub, peer };
}

afterEach(async () => {
  await reset();
});

describe('session alarm fault isolation', () => {
  it('still arms the alarm after an earlier obligation throws', async () => {
    const { stub } = await setup();
    let failureObserved = false;
    let armedAfterFailure = 0;
    await runInDurableObject(stub, instance => {
      const internals = instance as unknown as {
        repairOutboxes(): Promise<void>;
        armAlarm(): Promise<void>;
      };
      internals.repairOutboxes = async () => {
        failureObserved = true;
        throw new Error('report queue unavailable');
      };
      internals.armAlarm = async () => {
        if (failureObserved) armedAfterFailure += 1;
      };
    });

    await expect(runInDurableObject(stub, instance => instance.alarm())).resolves.toBeUndefined();
    // Later obligations may re-arm as well; the finally re-arm must be one of them.
    expect(armedAfterFailure).toBeGreaterThanOrEqual(1);
  });
});

describe('SandboxSessionV2 reports and callbacks', () => {
  it.each(['terminal_only', 'persisted', 'replacement', 'initial'] as const)(
    'captures attempted preparation runtime before dispatch: %s',
    async source => {
      const { stub, peer } = await setup();
      const captured = await installCapturedQueues(stub);
      const container = {
        provider: 'cloudflare' as const,
        sandboxId: 'sandbox-1',
        allocationId: 'allocation-1',
        instanceId: 'allocation-1',
        startSource: 'image' as const,
      };
      peer.prepareView =
        source === 'initial'
          ? {
              state: 'failed',
              attemptId: peer.attemptId,
              reason: 'workspace_setup_failed',
              container,
            }
          : {
              state: 'preparing',
              attemptId: peer.attemptId,
              ...(source === 'terminal_only' ? {} : { container }),
            };
      await stub.send(promptPayload('m1'));
      if (source !== 'initial') {
        expect(await messageStatus(stub, 'm1')).toBe('queued');
        const failed = {
          state: 'failed' as const,
          attemptId: peer.attemptId,
          reason: 'workspace_setup_failed' as const,
          ...(source === 'persisted'
            ? {}
            : {
                container:
                  source === 'replacement'
                    ? { ...container, allocationId: 'unrelated', instanceId: 'unrelated' }
                    : container,
              }),
        };
        peer.prepareView = failed;
        await stub.onRoute(failed);
      }
      expect(peer.deliverCalls).toHaveLength(0);
      peer.statusError = new Error('report consumption must not look up runtime');
      await flush(stub);
      expect(captured.reports).toHaveLength(1);
      expect(captured.reports[0]?.run).toMatchObject({
        status: 'failed',
        failureStage: 'pre_dispatch',
        container,
      });
      expect(captured.reports[0]?.run.dispatchAcceptedAt).toBeUndefined();
    }
  );

  it('keeps the specific sentence on the public callback and the real subtype in the report', async () => {
    const { stub, peer } = await setup();
    const captured = await installCapturedQueues(stub);
    peer.prepareView = { state: 'preparing', attemptId: peer.attemptId };
    await stub.send(promptPayload('m1'));

    const failed = {
      state: 'failed' as const,
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed' as const,
      subtype: 'commit_read_timeout' as const,
    };
    peer.prepareView = failed;
    await stub.onRoute(failed);
    await flush(stub);

    // The internal queue report keeps the real subtype and its diagnostic.
    expect(captured.reports).toHaveLength(1);
    expect(captured.reports[0]?.run).toMatchObject({
      status: 'failed',
      failureCode: 'workspace_setup_failed',
      workspaceFailureSubtype: 'commit_read_timeout',
      diagnostic: { errorMessageRedacted: 'Reading the repository commit timed out' },
    });
    // The public callback keeps the legacy subtype but names the exact cause, so
    // an arbitrary receiver is not dropped by a strict reader.
    expect(captured.callbacks).toHaveLength(1);
    expect(captured.callbacks[0]?.payload).toMatchObject({
      status: 'failed',
      errorMessage: 'Reading the repository commit timed out',
      failure: {
        stage: 'pre_dispatch',
        code: 'workspace_setup_failed',
        subtype: 'workspace_setup_unknown',
        message: 'Reading the repository commit timed out',
      },
    });
  });

  it('retains and repairs a commit-read report while the launch gate is absent', async () => {
    const { stub, peer } = await setup();
    const reports: CloudAgentQueueReport[] = [];
    let attempts = 0;
    await installQueues(
      stub,
      async report => {
        attempts += 1;
        if (attempts === 1) throw new Error('report queue down');
        reports.push(report);
      },
      async () => {}
    );
    peer.prepareView = { state: 'preparing', attemptId: peer.attemptId };
    await stub.send(promptPayload('m1'));
    const failed = {
      state: 'failed' as const,
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed' as const,
      subtype: 'commit_read_timeout' as const,
    };
    peer.prepareView = failed;
    await stub.onRoute(failed);
    await flush(stub);

    // The first send failed: nothing was delivered and the outbox keeps the
    // report with its retry alarm armed.
    expect(reports).toHaveLength(0);
    expect(await readAlarm(stub)).not.toBeNull();

    await runInDurableObject(stub, async (_instance, state) => {
      for (const [key, value] of state.storage.kv.list({ prefix: 'report_outbox:' })) {
        const entry = value as { report: CloudAgentQueueReport; attempts: number; dueAt: number };
        state.storage.kv.put(key, { ...entry, dueAt: Date.now() - 1 });
      }
    });
    await flush(stub);

    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(reports).toHaveLength(1);
    const repaired = reports[0];
    expect(repaired?.run.workspaceFailureSubtype).toBe('commit_read_timeout');
    // The repaired report still parses with the compatible updated reader.
    expect(CloudAgentQueueReportSchema.safeParse(repaired).success).toBe(true);
  });

  it('captures a lost preparing route without attributing queued work to the replacement', async () => {
    const { stub, peer } = await setup();
    const captured = await installCapturedQueues(stub);
    const container = {
      provider: 'cloudflare' as const,
      sandboxId: 'sandbox-1',
      allocationId: 'allocation-1',
      instanceId: 'allocation-1',
    };
    const attemptId = peer.attemptId;
    peer.prepareView = { state: 'preparing', attemptId, container };
    await stub.send(promptPayload('m1'));
    peer.attemptId = crypto.randomUUID();
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
      container: { ...container, allocationId: 'unrelated', instanceId: 'unrelated' },
    };
    await stub.onRoute({ state: 'lost', attemptId, reason: 'sandbox_lost', container });
    await flush(stub);
    expect(peer.deliverCalls).toHaveLength(0);
    expect(captured.reports).toHaveLength(1);
    expect(captured.reports[0]?.run).toMatchObject({ status: 'failed', container });
  });

  it('logs a bounded reason when a preparing route becomes unknown', async () => {
    const { stub, peer } = await setup();
    const attemptId = peer.attemptId;
    peer.prepareView = { state: 'preparing', attemptId };
    await runInDurableObject(stub, async instance => {
      const fields = vi.spyOn(logger, 'withFields');
      try {
        await instance.send(promptPayload('m1'));
        await instance.onRoute({ state: 'unknown' });
        expect(
          fields.mock.calls
            .map(([record]) => record)
            .filter(
              record =>
                record.diagnosticEvent === 'session_startup_finished' &&
                record.attemptId === attemptId
            )
        ).toEqual([
          expect.objectContaining({ outcome: 'failed', reason: 'preparation_incomplete' }),
        ]);
      } finally {
        fields.mockRestore();
      }
    });
  });

  it('logs one startup outcome for an immediate failure without a preparation row', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'byoc_credential_missing',
    };
    await runInDurableObject(stub, async instance => {
      const fields = vi.spyOn(logger, 'withFields');
      try {
        await instance.send(promptPayload('m1'));
        await instance.onRoute(peer.prepareView);
        const startups = fields.mock.calls
          .map(([record]) => record)
          .filter(record => record.diagnosticEvent === 'session_startup_finished');
        expect(startups).toEqual([
          expect.objectContaining({
            sessionId,
            attemptId: peer.attemptId,
            outcome: 'failed',
            reason: 'byoc_credential_missing',
            durationMs: expect.any(Number),
          }),
        ]);
        expect(startups[0]).not.toHaveProperty('preparationMs');
      } finally {
        fields.mockRestore();
      }
    });
    expect(await messageStatus(stub, 'm1')).toBe('failed');
  });

  it('captures a new immediate preparation failure after a previously failed attempt', async () => {
    const { stub, peer } = await setup();
    const captured = await installCapturedQueues(stub);
    const container = {
      provider: 'cloudflare' as const,
      sandboxId: 'sandbox-1',
      allocationId: 'allocation-1',
    };
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
      container,
    };
    await stub.send(promptPayload('m1'));
    const replacement = { ...container, allocationId: 'allocation-2' };
    peer.attemptId = crypto.randomUUID();
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
      container: replacement,
    };
    await stub.send(promptPayload('m2'));
    await flush(stub);
    expect(captured.reports.find(report => report.run.messageId === 'm1')?.run.container).toEqual(
      container
    );
    expect(captured.reports.find(report => report.run.messageId === 'm2')?.run.container).toEqual(
      replacement
    );
  });

  it('preserves accepted runtime while a queued message fails on its preparation runtime', async () => {
    const { stub, peer } = await setup();
    const captured = await installCapturedQueues(stub);
    const original = {
      provider: 'cloudflare' as const,
      sandboxId: 'sandbox-1',
      allocationId: 'allocation-1',
      instanceId: 'allocation-1',
    };
    peer.prepareView = { state: 'ready', attemptId: peer.attemptId, container: original };
    await stub.send(promptPayload('accepted'));
    const preparing = { ...original, allocationId: 'allocation-2', instanceId: 'allocation-2' };
    peer.prepareView = { state: 'preparing', attemptId: peer.attemptId, container: preparing };
    await stub.onRoute(peer.prepareView);
    await stub.send(promptPayload('queued'));
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
      container: preparing,
    };
    await stub.onRoute(peer.prepareView);
    await flush(stub);
    expect(
      captured.reports.find(report => report.run.messageId === 'accepted')?.run.container
    ).toEqual(original);
    expect(
      captured.reports.find(report => report.run.messageId === 'queued')?.run.container
    ).toEqual(preparing);
  });

  it('persists runtime before dispatch and retains it through route replacement and eviction', async () => {
    const { sessionId, stub, peer } = await setup();
    let captured = await installCapturedQueues(stub);
    const original = {
      provider: 'cloudflare-containers' as const,
      sandboxId: 'sandbox-1',
      allocationId: 'allocation-1',
      instanceId: 'physical-session-1',
      snapshotId: 'snapshot-1',
      runtimeBuildId: 'build-1',
      startSource: 'snapshot' as const,
    };
    peer.prepareView = { state: 'ready', attemptId: peer.attemptId, container: original };
    const deliver = peer.deliver.bind(peer);
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      peer.deliver = async payload => {
        const stored = await db.select().from(controlPlaneMessages);
        expect(stored.map(row => JSON.parse(row.container ?? 'null'))).toEqual([original]);
        expect(payload.allocationId).toBe(original.allocationId);
        return deliver(payload);
      };
    });
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));

    const replacement = {
      ...original,
      allocationId: 'allocation-2',
      instanceId: 'physical-session-2',
    };
    await stub.onRoute({ state: 'ready', attemptId: peer.attemptId, container: replacement });
    await evictAllDurableObjects();
    captured = await installCapturedQueues(stub);
    peer.deliver = deliver;
    peer.prepareView = { state: 'ready', attemptId: peer.attemptId, container: replacement };
    await installPeer(stub, peer);
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));
    peer.statusError = new Error('reports must not query current runtime');
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm2' });
    await flush(stub);
    expect(captured.reports.find(report => report.run.messageId === 'm1')?.run.container).toEqual(
      original
    );
    expect(captured.reports.find(report => report.run.messageId === 'm2')?.run.container).toEqual(
      replacement
    );
  });

  it('replaces queued metadata on a not_ready retry and freezes it after acceptance', async () => {
    const { sessionId, stub, peer } = await setup();
    const captured = await installCapturedQueues(stub);
    const original = {
      provider: 'cloudflare' as const,
      sandboxId: 'sandbox-1',
      allocationId: 'allocation-1',
      instanceId: 'allocation-1',
      startSource: 'image' as const,
    };
    const replacement = { ...original, allocationId: 'allocation-2', instanceId: 'allocation-2' };
    peer.prepareViews = [
      { state: 'ready', attemptId: peer.attemptId, container: original },
      { state: 'ready', attemptId: peer.attemptId, container: replacement },
    ];
    peer.prepareView = { state: 'ready', attemptId: peer.attemptId, container: replacement };
    peer.deliverResults = ['not_ready', 'sent'];
    const deliver = peer.deliver.bind(peer);
    peer.deliver = async payload => {
      const result = await deliver(payload);
      if (result === 'not_ready') peer.attemptId = crypto.randomUUID();
      return result;
    };
    await stub.send(promptPayload('m1'));
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const [row] = await db.select().from(controlPlaneMessages);
      expect(JSON.parse(row?.container ?? 'null')).toEqual(original);
    });

    await runInDurableObject(stub, async (instance, state) => {
      const dueAt = Date.now() - 1;
      const recovery = { dueAt, since: dueAt - 15_000 };
      await state.storage.put('control_plane_transport_recovery_at', recovery);
      Object.assign(instance, { transportRecovery: recovery });
      await instance.alarm();
    });
    expect(await messageStatus(stub, 'm1')).toBe('running');
    expect(peer.deliverCalls.map(call => call.allocationId)).toEqual([
      original.allocationId,
      replacement.allocationId,
    ]);
    await stub.onRoute({ state: 'ready', attemptId: peer.attemptId, container: original });
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' });
    await flush(stub);
    expect(captured.reports).toHaveLength(1);
    expect(captured.reports[0]?.run.container).toEqual(replacement);
  });

  it('retains a captured queued container when a retry route has no runtime metadata', async () => {
    const { sessionId, stub, peer } = await setup();
    const captured = await installCapturedQueues(stub);
    const original = {
      provider: 'cloudflare' as const,
      sandboxId: 'sandbox-1',
      allocationId: 'allocation-1',
      instanceId: 'allocation-1',
      startSource: 'image' as const,
    };
    peer.prepareViews = [
      { state: 'ready', attemptId: peer.attemptId, container: original },
      { state: 'ready', attemptId: peer.attemptId },
    ];
    peer.prepareView = { state: 'ready', attemptId: peer.attemptId };
    peer.deliverResults = ['not_ready', 'sent'];
    const deliver = peer.deliver.bind(peer);
    peer.deliver = async payload => {
      const result = await deliver(payload);
      if (result === 'not_ready') peer.attemptId = crypto.randomUUID();
      return result;
    };
    await stub.send(promptPayload('m1'));
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const [row] = await db.select().from(controlPlaneMessages);
      expect(JSON.parse(row?.container ?? 'null')).toEqual(original);
    });

    await runInDurableObject(stub, async (instance, state) => {
      const dueAt = Date.now() - 1;
      const recovery = { dueAt, since: dueAt - 15_000 };
      await state.storage.put('control_plane_transport_recovery_at', recovery);
      Object.assign(instance, { transportRecovery: recovery });
      await instance.alarm();
    });
    expect(await messageStatus(stub, 'm1')).toBe('running');
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' });
    await flush(stub);
    expect(captured.reports).toHaveLength(1);
    expect(captured.reports[0]?.run.container).toEqual(original);
  });

  it('uses the original runtime when reallocation terminalizes accepted work', async () => {
    const { stub, peer } = await setup();
    const captured = await installCapturedQueues(stub);
    const original = {
      provider: 'cloudflare' as const,
      sandboxId: 'sandbox-1',
      allocationId: 'allocation-1',
      instanceId: 'allocation-1',
      startSource: 'image' as const,
    };
    peer.prepareView = { state: 'ready', attemptId: peer.attemptId, container: original };
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    peer.attemptId = crypto.randomUUID();
    peer.prepareView = {
      state: 'preparing',
      attemptId: peer.attemptId,
      container: { ...original, allocationId: 'allocation-2', instanceId: 'allocation-2' },
    };
    peer.deliverResult = 'not_ready';
    await stub.send(promptPayload('m2'));
    await flush(stub);
    expect(captured.reports).toHaveLength(1);
    expect(captured.reports[0]?.run).toMatchObject({ status: 'failed', container: original });
  });

  it('settles an evicted legacy message with null runtime metadata without a live lookup', async () => {
    const { sessionId, stub, peer } = await setup();
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const [row] = await db.select().from(controlPlaneMessages);
      expect(row?.container).toBeNull();
    });
    await evictAllDurableObjects();
    const captured = await installCapturedQueues(stub);
    peer.statusError = new Error('legacy report must not query runtime');
    await installPeer(stub, peer);
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' });
    await flush(stub);
    expect(captured.reports).toHaveLength(1);
    expect(captured.reports[0]?.run).not.toHaveProperty('container');
  });

  it('ignores a malformed stored container instead of failing initialization', async () => {
    const { stub } = await setup();
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      await db
        .update(controlPlaneMessages)
        .set({ container: '{ not json' })
        .where(eq(controlPlaneMessages.message_id, 'm1'));
    });
    await evictAllDurableObjects();
    expect(await messageStatus(stub, 'm1')).toBe('running');
  });

  it('persists parent delivery identity and deduplicates its admitted parent turn', async () => {
    const { sessionId, stub } = await setup('workspace:new-chat');
    const captured = await installCapturedQueues(stub);
    await stub.send(promptPayload('child-task'));
    await waitFor(async () => expect(await messageStatus(stub, 'child-task')).toBe('running'));
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'child-task' });
    await flush(stub);
    expect(captured.callbacks).toHaveLength(1);
    const callback = captured.callbacks[0];
    expect(callback.parentSession).toMatchObject({
      userId: 'user_123',
      messageId: expect.stringMatching(/^msg_/),
    });
    if (!callback.parentSession) throw new Error('Missing parent delivery identity');
    const { stub: parent } = await setup();
    await installCapturedQueues(parent);
    const intent = promptPayload(callback.parentSession.messageId, 'Child task completed');
    await parent.send(intent);
    await parent.send(intent);
    const rows = await runInDurableObject(parent, (_instance, state) =>
      drizzle(state.storage).select().from(controlPlaneMessages).all()
    );
    expect(rows.filter(row => row.message_id === callback.parentSession?.messageId)).toHaveLength(
      1
    );
  });
  it('writes one report per terminal message and one batch callback under the session id', async () => {
    const { sessionId, kiloSessionId, stub } = await setup();
    const captured = await installCapturedQueues(stub);

    await stub.send(promptPayload('m1'));
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));
    await stub.onEvents({
      events: [
        ...['m1', 'm2'].map((id, index) => ({
          type: 'message.updated',
          properties: {
            info: { id, sessionID: kiloSessionId, role: 'user', time: { created: index + 1 } },
          },
        })),
        {
          type: 'message.updated',
          properties: {
            info: {
              id: 'msg_assistant',
              sessionID: kiloSessionId,
              role: 'assistant',
              parentID: 'm2',
              time: { created: 3 },
            },
          },
        },
        {
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'prt_answer',
              messageID: 'msg_assistant',
              sessionID: kiloSessionId,
              type: 'text',
              text: 'Answer for m2',
            },
          },
        },
      ],
    });

    await stub.onOutcome({
      sessionId,
      status: 'completed',
      lastMessageId: 'm2',
      gateResult: 'fail',
    });
    await flush(stub);

    expect(captured.reports.map(report => report.run.messageId).sort()).toEqual(['m1', 'm2']);
    expect(captured.reports.every(report => report.session.cloudAgentSessionId === sessionId)).toBe(
      true
    );
    expect(captured.reports.map(report => report.run.status)).toEqual(['completed', 'completed']);
    expect(captured.reports[0]?.session).toMatchObject({
      cloudAgentSessionId: sessionId,
      kiloSessionId: expect.any(String),
      initialMessageId: 'm1',
      reportingCreatedAt: expect.any(String),
    });

    expect(captured.callbacks).toHaveLength(1);
    expect(captured.callbacks[0]?.payload).toMatchObject({
      sessionId,
      cloudAgentSessionId: sessionId,
      status: 'completed',
      messageId: 'm2',
      gateResult: 'fail',
      lastAssistantMessageText: 'Answer for m2',
    });
    await evictAllDurableObjects();
    const earlierResult = await stub.getMessageResult('m1');
    expect(earlierResult).toMatchObject({ type: 'found', result: { status: 'completed' } });
    expect(earlierResult).not.toHaveProperty('result.assistant');
    expect(await stub.getMessageResult('m2')).toMatchObject({
      type: 'found',
      result: {
        status: 'completed',
        assistant: { messageId: 'msg_assistant', text: 'Answer for m2' },
        branch: 'kilo/test-branch',
      },
    });
  });

  it('writes failed reports and matches polling failures to the batch callback', async () => {
    const { stub, peer } = await setup();
    const captured = await installCapturedQueues(stub);

    await stub.send(promptPayload('m1'));
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    await stub.onRoute({
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
      subtype: 'git_rate_limited',
    });
    await flush(stub);

    expect(captured.reports).toHaveLength(2);
    for (const report of captured.reports) {
      expect(report.run.status).toBe('failed');
      expect(report.run.failureStage).toBe('pre_dispatch');
      expect(report.run.failureCode).toBe('workspace_setup_failed');
      expect(report.run.workspaceFailureSubtype).toBe('git_rate_limited');
      expect(report.run.diagnostic).toBeDefined();
    }
    expect(captured.callbacks).toHaveLength(1);
    const callback = captured.callbacks[0]?.payload;
    const failure = {
      stage: 'pre_dispatch',
      code: 'workspace_setup_failed',
      subtype: 'git_rate_limited',
    };
    expect(callback).toMatchObject({
      messageId: 'm2',
      status: 'failed',
      failure,
      clientError: { code: 'WORKSPACE_SETUP_FAILED', retryable: true },
    });
    const result = await stub.getMessageResult('m2');
    expect(result).toMatchObject({ type: 'found', result: { messageId: 'm2', status: 'failed' } });
    expect(result).toHaveProperty('result.failure', {
      ...callback?.failure,
      retryable: callback?.clientError?.retryable,
    });
    expect(await stub.getMessageResult('m1')).toMatchObject({
      type: 'found',
      result: { messageId: 'm1', status: 'failed', failure },
    });
  });

  it('matches the polling failure to the callback for a BYOK assistant rate limit', async () => {
    const { sessionId, stub } = await setup();
    const captured = await installCapturedQueues(stub);

    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await stub.onOutcome({
      sessionId,
      status: 'failed',
      reason: 'Assistant request was rate limited',
      assistantReason: 'rate_limited',
      providerOwnership: 'byok',
      lastMessageId: 'm1',
    });
    await flush(stub);

    expect(captured.callbacks).toHaveLength(1);
    const callback = captured.callbacks[0]?.payload;
    expect(callback).toMatchObject({
      messageId: 'm1',
      status: 'failed',
      failure: {
        stage: 'agent_activity',
        code: 'assistant_error',
        assistantReason: 'rate_limited',
        providerOwnership: 'byok',
      },
      clientError: { retryable: expect.any(Boolean) },
    });
    const result = await stub.getMessageResult('m1');
    expect(result).toMatchObject({ type: 'found', result: { messageId: 'm1', status: 'failed' } });
    expect(result).toHaveProperty('result.failure', {
      ...callback?.failure,
      retryable: callback?.clientError?.retryable,
    });
  });

  it('reports managed ownership for an assistant rate limit on an admitted model', async () => {
    const { sessionId, stub } = await setup();
    const captured = await installCapturedQueues(stub);

    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await stub.onOutcome({
      sessionId,
      status: 'failed',
      reason: 'Assistant request was rate limited',
      assistantReason: 'rate_limited',
      // The wrapper classifies no BYOK marker as unknown; the admitted model
      // decides that the throttled key is Kilo-managed.
      providerOwnership: 'unknown',
      lastMessageId: 'm1',
    });
    await flush(stub);

    expect(captured.callbacks).toHaveLength(1);
    const callback = captured.callbacks[0]?.payload;
    expect(callback).toMatchObject({
      messageId: 'm1',
      status: 'failed',
      failure: {
        stage: 'agent_activity',
        code: 'assistant_error',
        assistantReason: 'rate_limited',
        providerOwnership: 'managed',
      },
    });
    const result = await stub.getMessageResult('m1');
    expect(result).toHaveProperty('result.failure', {
      ...callback?.failure,
      retryable: callback?.clientError?.retryable,
    });
  });

  it('leaves assistant rate-limit ownership unqualified without an admitted model', async () => {
    const { sessionId, stub } = await setup();
    const captured = await installCapturedQueues(stub);

    await stub.send(commandPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await stub.onOutcome({
      sessionId,
      status: 'failed',
      reason: 'Assistant request was rate limited',
      assistantReason: 'rate_limited',
      providerOwnership: 'unknown',
      lastMessageId: 'm1',
    });
    await flush(stub);

    expect(captured.callbacks).toHaveLength(1);
    expect(captured.callbacks[0]?.payload).toMatchObject({
      messageId: 'm1',
      status: 'failed',
      failure: {
        code: 'assistant_error',
        assistantReason: 'rate_limited',
        providerOwnership: 'unknown',
      },
    });
  });

  it('writes interrupted reports and one callback for a Stop batch', async () => {
    const { stub } = await setup();
    const captured = await installCapturedQueues(stub);

    await stub.send(promptPayload('m1'));
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    await stub.stop();
    await flush(stub);

    expect(captured.reports).toHaveLength(2);
    for (const report of captured.reports) {
      expect(report.run.status).toBe('interrupted');
      expect(report.run.failureStage).toBe('interruption');
      expect(report.run.failureCode).toBe('user_interrupt');
    }
    expect(captured.callbacks).toHaveLength(1);
    expect(captured.callbacks[0]?.payload.status).toBe('interrupted');
    expect(captured.callbacks[0]?.payload.clientError).toMatchObject({
      code: 'USER_INTERRUPT',
      retryable: false,
    });
  });

  it('keeps the legacy quota classification until the compute account limit code gate is enabled', async () => {
    const { stub, peer } = await setup();
    const captured = await installCapturedQueues(stub);
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'byoc_aws_quota_exceeded',
    };

    await stub.send(promptPayload('m1'));
    await stub.onRoute(peer.prepareView);
    await flush(stub);

    const report = captured.reports.find(candidate => candidate.run.messageId === 'm1');
    expect(report?.run).toMatchObject({
      status: 'failed',
      failureStage: 'pre_dispatch',
      failureCode: 'container_limit_reached',
      failureResponsibility: 'user',
      failureReason: 'container_limit_reached',
      diagnostic: {
        errorMessageRedacted:
          'Concurrent container limit reached. Stop an existing container before starting another.',
      },
    });
    expect(captured.callbacks[0]?.payload).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('AWS account reached an EC2 quota limit'),
      failure: {
        stage: 'pre_dispatch',
        code: 'container_limit_reached',
      },
    });
  });

  it('persists and replays the enabled compute account limit code through the report outbox', async () => {
    const { stub, peer } = await setup();
    const reports: CloudAgentQueueReport[] = [];
    const callbacks: CallbackJob[] = [];
    let attempts = 0;
    await runInDurableObject(stub, instance => {
      instance.env[CLOUD_AGENT_COMPUTE_ACCOUNT_LIMIT_CODE_ENV] = '1';
    });
    await installQueues(
      stub,
      async report => {
        attempts += 1;
        if (attempts === 1) throw new Error('report queue down');
        reports.push(report);
      },
      async job => {
        callbacks.push(job);
      }
    );
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'byoc_aws_quota_exceeded',
    };

    await stub.send(promptPayload('m1'));
    await stub.onRoute(peer.prepareView);
    await flush(stub);

    expect(reports).toHaveLength(0);
    const entries = await runInDurableObject(stub, (_instance, state) =>
      Array.from(state.storage.kv.list({ prefix: 'report_outbox:' }))
    );
    expect(entries).toHaveLength(1);
    const pending = parsePendingRunReport(entries[0]?.[1]);
    expect(pending?.report.run).toMatchObject({
      messageId: 'm1',
      failureCode: 'compute_account_limit_reached',
      failureResponsibility: 'user',
      failureReason: 'compute_account_limit_reached',
      diagnostic: { errorMessageRedacted: 'Compute account limit reached' },
    });
    expect(CloudAgentQueueReportSchema.safeParse(pending?.report).success).toBe(true);

    const callback = callbacks[0]?.payload;
    expect(callback).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('AWS account reached an EC2 quota limit'),
      failure: {
        stage: 'pre_dispatch',
        code: 'compute_account_limit_reached',
        message: expect.stringContaining('compute account reached its quota limit'),
      },
      clientError: {
        code: 'COMPUTE_ACCOUNT_LIMIT_REACHED',
        retryable: false,
      },
    });
    const result = await stub.getMessageResult('m1');
    expect(result).toMatchObject({
      type: 'found',
      result: {
        status: 'failed',
        failure: {
          stage: 'pre_dispatch',
          code: 'container_limit_reached',
          message: expect.stringContaining('compute account reached its quota limit'),
          retryable: false,
        },
      },
    });

    await runInDurableObject(stub, async (_instance, state) => {
      for (const [key, value] of state.storage.kv.list({ prefix: 'report_outbox:' })) {
        const entry = value as { report: CloudAgentQueueReport; attempts: number; dueAt: number };
        state.storage.kv.put(key, { ...entry, dueAt: Date.now() - 1 });
      }
    });
    await flush(stub);

    expect(reports).toHaveLength(1);
    expect(reports[0]?.run).toMatchObject({
      messageId: 'm1',
      failureCode: 'compute_account_limit_reached',
      failureReason: 'compute_account_limit_reached',
    });
  });

  it('writes a backstop report for a new-plane reason', async () => {
    const { stub, peer } = await setup();
    const captured = await installCapturedQueues(stub);

    // Keep the message queued so the queued backstop (`preparation_timeout`) fires.
    const container = {
      provider: 'cloudflare' as const,
      sandboxId: 'sandbox-1',
      allocationId: 'allocation-1',
    };
    peer.prepareView = { state: 'preparing', attemptId: peer.attemptId, container };
    await stub.send(promptPayload('m1'));
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      await db
        .update(controlPlaneMessages)
        .set({ created_at: Date.now() - QUEUED_BACKSTOP_MS - 1 })
        .where(eq(controlPlaneMessages.message_id, 'm1'));
    });

    await flush(stub);
    expect(await messageStatus(stub, 'm1')).toBe('failed');
    const report = captured.reports.find(candidate => candidate.run.messageId === 'm1');
    expect(report?.run.status).toBe('failed');
    expect(report?.run.failureStage).toBe('pre_dispatch');
    expect(report?.run.failureCode).toBe('wrapper_start_failed');
    expect(report?.run.container).toEqual(container);
    expect(captured.callbacks).toHaveLength(1);
    expect(captured.callbacks[0]?.payload.status).toBe('failed');
  });

  it('does not double-write on a repeat outcome', async () => {
    const { sessionId, stub } = await setup();
    const captured = await installCapturedQueues(stub);

    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));

    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' });
    await flush(stub);
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' });
    await flush(stub);

    expect(captured.reports).toHaveLength(1);
    expect(captured.callbacks).toHaveLength(1);
  });

  it('does not fail the turn when a report cannot be recorded', async () => {
    const { sessionId, stub } = await setup();
    await runInDurableObject(stub, instance => {
      const holder = instance as unknown as {
        reportOutbox: { record(report: CloudAgentQueueReport): void; repair(): Promise<void> };
      };
      holder.reportOutbox = {
        ...holder.reportOutbox,
        record() {
          throw new Error('report record exploded');
        },
      };
      instance.env.CLOUD_AGENT_REPORT_QUEUE = { send: async () => {} } as never;
    });

    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await expect(
      stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' })
    ).resolves.toBeUndefined();
    expect(await messageStatus(stub, 'm1')).toBe('completed');
  });

  it('keeps the retry alarm armed when the report queue rejects a send, and retries', async () => {
    const { sessionId, stub } = await setup();
    const reports: CloudAgentQueueReport[] = [];
    let attempts = 0;
    await installQueues(
      stub,
      async report => {
        attempts += 1;
        if (attempts === 1) throw new Error('report queue down');
        reports.push(report);
      },
      async () => {}
    );

    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await expect(
      stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' })
    ).resolves.toBeUndefined();
    await flush(stub);

    expect(await messageStatus(stub, 'm1')).toBe('completed');
    // Nothing is open, yet the failed report keeps a retry alarm armed.
    expect(await readAlarm(stub)).not.toBeNull();

    // Make the retry due and let the armed alarm deliver it.
    await runInDurableObject(stub, async (_instance, state) => {
      for (const [key, value] of state.storage.kv.list({ prefix: 'report_outbox:' })) {
        const entry = value as { report: CloudAgentQueueReport; attempts: number; dueAt: number };
        state.storage.kv.put(key, { ...entry, dueAt: Date.now() - 1 });
      }
    });
    await flush(stub);

    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(reports).toHaveLength(1);
  });

  it('keeps the retry alarm armed when the callback queue rejects a send, and retries', async () => {
    const { sessionId, stub } = await setup();
    const callbacks: CallbackJob[] = [];
    let attempts = 0;
    await installQueues(
      stub,
      async () => {},
      async job => {
        attempts += 1;
        if (attempts === 1) throw new Error('callback queue down');
        callbacks.push(job);
      }
    );

    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' });
    await flush(stub);

    // The callback obligation is the only thing keeping the session non-idle.
    expect(await readAlarm(stub)).not.toBeNull();

    await runInDurableObject(stub, async (_instance, state) => {
      for (const [key, value] of state.storage.kv.list({ prefix: 'callback_outbox:' })) {
        const entry = value as { job: CallbackJob; attempts: number; dueAt: number };
        state.storage.kv.put(key, { ...entry, dueAt: Date.now() - 1 });
      }
    });
    await flush(stub);

    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(callbacks).toHaveLength(1);
  });

  it('releases the alarm and a queued RPC after a stalled callback send (callback-queue-timeout)', async () => {
    const { sessionId, stub } = await setup();
    const callbacks: CallbackJob[] = [];
    let callbackCalls = 0;
    let stallSends = true;
    let stalled = Promise.withResolvers<never>();
    let sendStarted = Promise.withResolvers<void>();
    let alarmSettled = false;
    await installQueues(
      stub,
      async () => {},
      async job => {
        callbackCalls += 1;
        if (stallSends) {
          sendStarted.resolve();
          await stalled.promise;
        }
        callbacks.push(job);
      }
    );

    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));

    // Settle under fake timers so the immediate delivery attempt times out
    // within controlled time and leaves a retry entry in the outbox.
    await runInDurableObject(stub, async instance => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      try {
        const outcome = instance.onOutcome({
          sessionId,
          status: 'completed',
          lastMessageId: 'm1',
        });
        await sendStarted.promise;
        await vi.advanceTimersByTimeAsync(CALLBACK_QUEUE_SEND_TIMEOUT_MS);
        await outcome;
      } finally {
        vi.useRealTimers();
      }
    });
    expect(callbackCalls).toBe(1);

    // Make the retry due and arm the next send to stall inside the alarm.
    stalled = Promise.withResolvers<never>();
    sendStarted = Promise.withResolvers<void>();
    await runInDurableObject(stub, async (_instance, state) => {
      for (const [key, value] of state.storage.kv.list({ prefix: 'callback_outbox:' })) {
        const entry = value as { job: CallbackJob; attempts: number; dueAt: number };
        state.storage.kv.put(key, { ...entry, dueAt: Date.now() - 1 });
      }
    });

    await runInDurableObject(stub, async instance => {
      const realSetTimeout = setTimeout;
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      try {
        const alarm = instance.alarm().then(() => {
          alarmSettled = true;
        });
        await sendStarted.promise;
        let queuedSettled = false;
        const queued = instance.cancelQueuedMessage('m1').then(result => {
          queuedSettled = true;
          return result;
        });
        await new Promise(resolve => realSetTimeout(resolve, 10));
        expect(queuedSettled).toBe(false);
        expect(alarmSettled).toBe(false);
        await vi.advanceTimersByTimeAsync(CALLBACK_QUEUE_SEND_TIMEOUT_MS);
        await alarm;
        await expect(queued).resolves.toEqual({ dropped: false });
        await expect(instance.getMessageResult('m1')).resolves.toMatchObject({
          type: 'found',
          result: { status: 'completed' },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    expect(alarmSettled).toBe(true);
    expect(callbackCalls).toBe(2);
    expect(await readAlarm(stub)).not.toBeNull();

    stallSends = false;
    await runInDurableObject(stub, async (_instance, state) => {
      for (const [key, value] of state.storage.kv.list({ prefix: 'callback_outbox:' })) {
        const entry = value as { job: CallbackJob; attempts: number; dueAt: number };
        state.storage.kv.put(key, { ...entry, dueAt: Date.now() - 1 });
      }
    });
    await flush(stub);

    expect(callbackCalls).toBe(3);
    expect(callbacks).toHaveLength(1);
    expect(
      await runInDurableObject(stub, async (_instance, state) => {
        let count = 0;
        for (const _entry of state.storage.kv.list({ prefix: 'callback_outbox:' })) count += 1;
        return count;
      })
    ).toBe(0);
  });

  it('matches each completed turn to its callback after a mid-turn synthetic message and a follow-up', async () => {
    const { sessionId, kiloSessionId, stub } = await setup();
    const captured = await installCapturedQueues(stub);
    const promptId = createMessageId();
    const source = {
      version: 'v2',
      session: {
        id: kiloSessionId,
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const conversationMessage = (
      message: Record<string, unknown>,
      parentID?: string
    ): ControlPlaneEvent => ({
      type: 'conversation.message.updated',
      properties: {
        sessionID: kiloSessionId,
        source,
        message,
        ...(parentID === undefined ? {} : { parentID }),
      },
    });
    const assistant = (id: string, text: string, parentID: string, created = 2) =>
      conversationMessage(
        {
          id,
          type: 'assistant',
          time: { created, completed: created + 1 },
          content: [{ type: 'text', text }],
        },
        parentID
      );

    await stub.send(promptPayload(promptId));
    await waitFor(async () => expect(await messageStatus(stub, promptId)).toBe('running'));
    await stub.onEvents({
      events: [
        conversationMessage({ id: promptId, type: 'user', time: { created: 1 }, text: 'hello' }),
        assistant('msg_assistant_early', 'Start Docker in the background.', promptId),
        conversationMessage({
          id: 'msg_synthetic',
          type: 'synthetic',
          time: { created: 2 },
          text: 'Background task finished.',
        }),
        assistant('msg_assistant_final', 'Final answer', 'msg_synthetic'),
      ],
    });
    await stub.onOutcome({
      sessionId,
      status: 'completed',
      lastMessageId: promptId,
      gateResult: 'pass',
    });
    await flush(stub);

    expect(captured.callbacks).toHaveLength(1);
    const firstCallback = captured.callbacks[0]?.payload;
    expect(firstCallback).toMatchObject({
      messageId: promptId,
      status: 'completed',
      lastAssistantMessageText: 'Final answer',
      lastSeenBranch: 'kilo/test-branch',
      gateResult: 'pass',
    });
    const firstResult = await stub.getMessageResult(promptId);
    expect(firstResult).toMatchObject({
      type: 'found',
      result: {
        messageId: promptId,
        status: 'completed',
        assistant: {
          messageId: 'msg_assistant_final',
          text: firstCallback?.lastAssistantMessageText,
        },
        branch: firstCallback?.lastSeenBranch,
        gateResult: firstCallback?.gateResult,
      },
    });

    const followUpId = createMessageId();
    await stub.send(promptPayload(followUpId, 'follow-up'));
    await waitFor(async () => expect(await messageStatus(stub, followUpId)).toBe('running'));
    await stub.onEvents({
      events: [
        conversationMessage({
          id: followUpId,
          type: 'user',
          time: { created: 4 },
          text: 'follow-up',
        }),
        assistant('msg_assistant_follow_up', 'Follow-up answer', followUpId, 5),
      ],
    });
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: followUpId });
    await flush(stub);

    expect(captured.callbacks).toHaveLength(2);
    const followUpCallback = captured.callbacks[1]?.payload;
    expect(followUpCallback).toMatchObject({
      messageId: followUpId,
      status: 'completed',
      lastAssistantMessageText: 'Follow-up answer',
      lastSeenBranch: 'kilo/test-branch',
    });
    const followUpResult = await stub.getMessageResult(followUpId);
    expect(followUpResult).toMatchObject({
      type: 'found',
      result: {
        messageId: followUpId,
        status: 'completed',
        assistant: {
          messageId: 'msg_assistant_follow_up',
          text: followUpCallback?.lastAssistantMessageText,
        },
        branch: followUpCallback?.lastSeenBranch,
      },
    });
    expect(followUpResult).not.toHaveProperty('result.gateResult');
    expect(await stub.getMessageResult(promptId)).toEqual(firstResult);
  });

  it('attributes initial and follow-up turns to the runtime harness the connected wrapper reported', async () => {
    const { sessionId, stub, peer } = await setup();
    const captured = await installCapturedQueues(stub);
    const preparing = {
      provider: 'cloudflare-containers' as const,
      sandboxId: 'sandbox-1',
      allocationId: 'allocation-1',
      instanceId: 'allocation-1',
    };
    const connected = { ...preparing, runtimeHarness: 'kilo2' as const };
    peer.prepareView = { state: 'preparing', attemptId: peer.attemptId, container: preparing };
    const committed = await runInDurableObject(stub, async instance => {
      const withFields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
      const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
      const running = (messageId: string) =>
        waitFor(async () => {
          const result = await instance.getMessageResult(messageId);
          expect(result.type === 'found' ? result.result.status : null).toBe('running');
        });
      try {
        await instance.send(promptPayload('initial'));
        peer.prepareView = { state: 'ready', attemptId: peer.attemptId, container: connected };
        await instance.onRoute(peer.prepareView);
        await running('initial');
        await instance.onOutcome({ sessionId, status: 'completed', lastMessageId: 'initial' });
        await instance.send(promptPayload('follow-up'));
        await running('follow-up');
        await instance.onOutcome({ sessionId, status: 'completed', lastMessageId: 'follow-up' });
        await instance.alarm();
        return withFields.mock.calls.map(call => call[0] as Record<string, unknown>);
      } finally {
        withFields.mockRestore();
        info.mockRestore();
        warn.mockRestore();
        error.mockRestore();
      }
    });

    for (const messageId of ['initial', 'follow-up']) {
      expect(
        captured.reports.find(report => report.run.messageId === messageId)?.run
      ).toMatchObject({ status: 'completed', container: connected });
      expect(committed).toContainEqual(
        expect.objectContaining({
          diagnosticEvent: 'session_message_committed',
          messageId,
          toState: 'completed',
          runtimeHarness: 'kilo2',
        })
      );
    }
    expect(
      committed.filter(fields => fields.diagnosticEvent === 'session_startup_finished')
    ).toEqual([
      expect.objectContaining({
        sessionId,
        attemptId: peer.attemptId,
        allocationId: connected.allocationId,
        provider: connected.provider,
        outcome: 'ready',
        durationMs: expect.any(Number),
        preparationMs: expect.any(Number),
      }),
    ]);
  });

  it('emits the session_message_committed diagnostic for accepted and terminal transitions', async () => {
    const { sessionId, stub } = await setup();
    await installCapturedQueues(stub);
    // Spy inside the DO context (the proven pattern) so both the accepted and
    // terminal transitions are observed.
    const committed = await runInDurableObject(stub, async instance => {
      const withFields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
      const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
      try {
        await instance.send(promptPayload('m1'));
        await waitFor(async () => {
          const result = await instance.getMessageResult('m1');
          expect(result.type === 'found' ? result.result.status : null).toBe('running');
        });
        await instance.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' });
        await instance.alarm();
        return withFields.mock.calls
          .map(call => call[0] as Record<string, unknown>)
          .filter(fields => fields.diagnosticEvent === 'session_message_committed');
      } finally {
        withFields.mockRestore();
        info.mockRestore();
        warn.mockRestore();
        error.mockRestore();
      }
    });

    expect(committed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId,
          source: 'coordinator',
          messageId: 'm1',
          fromState: 'queued',
          toState: 'accepted',
          lifecycleEventInserted: false,
        }),
        expect.objectContaining({
          sessionId,
          source: 'wrapper_outcome',
          messageId: 'm1',
          fromState: 'accepted',
          toState: 'completed',
          lifecycleEventInserted: true,
          terminalAt: expect.any(Number),
        }),
      ])
    );
  });

  it('reports sandbox_stopped and execution_limit as interrupted instead of dropping them', async () => {
    const stopped = await setup();
    const capturedStopped = await installCapturedQueues(stopped.stub);
    await stopped.stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stopped.stub, 'm1')).toBe('running'));
    await stopped.stub.onRoute({
      state: 'lost',
      attemptId: stopped.peer.attemptId,
      reason: 'sandbox_stopped',
    });
    await flush(stopped.stub);

    expect(await messageStatus(stopped.stub, 'm1')).toBe('failed');
    expect(capturedStopped.reports).toHaveLength(1);
    expect(capturedStopped.reports[0]?.run.status).toBe('interrupted');
    expect(capturedStopped.reports[0]?.run.failureStage).toBe('interruption');
    expect(capturedStopped.reports[0]?.run.failureCode).toBe('system_interrupt');

    const limited = await setup();
    const capturedLimited = await installCapturedQueues(limited.stub);
    await limited.stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(limited.stub, 'm1')).toBe('running'));
    const committed = await runInDurableObject(limited.stub, async instance => {
      const withFields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
      const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
      try {
        await instance.onOutcome({
          sessionId: limited.sessionId,
          status: 'failed',
          reason: 'execution_limit',
          lastMessageId: 'm1',
        });
        await instance.alarm();
        return withFields.mock.calls
          .map(call => call[0] as Record<string, unknown>)
          .filter(fields => fields.diagnosticEvent === 'session_message_committed');
      } finally {
        withFields.mockRestore();
        info.mockRestore();
        warn.mockRestore();
        error.mockRestore();
      }
    });
    await flush(limited.stub);

    expect(await messageStatus(limited.stub, 'm1')).toBe('failed');
    expect(capturedLimited.reports).toHaveLength(1);
    expect(capturedLimited.reports[0]?.run.status).toBe('interrupted');
    expect(capturedLimited.reports[0]?.run.failureStage).toBe('interruption');
    expect(capturedLimited.reports[0]?.run.failureCode).toBe('system_interrupt');
    expect(committed).toContainEqual(
      expect.objectContaining({
        messageId: 'm1',
        toState: 'failed',
        cause: 'execution_limit',
      })
    );
  });
});
