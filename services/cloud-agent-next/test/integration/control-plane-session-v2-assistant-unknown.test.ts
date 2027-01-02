import { env, evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloudAgentQueueReport } from '@kilocode/worker-utils/cloud-agent-queue-report';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { controlPlaneMessages } from '../../src/control-plane/session/sqlite-schema.js';
import { classifyAssistantFailure } from '../../src/shared/assistant-failure.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import type { CallbackJob } from '../../src/callbacks/types.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './helpers/fake-credentials.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import { setEnv } from './helpers/sandbox-control.js';
import { waitFor } from './wait-for.js';

const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;

const USER_ID = 'user_assistant_unknown';
const LOG_TAG = 'cloud_agent_assistant_unknown_subtype';
const M1 = `msg_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
const M2 = `msg_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;

type DiagnosticRecord = {
  logTag?: string;
  subtype?: string;
  role?: string;
  origin?: string;
  providerOwnership?: string;
  affectedTurns?: number;
  sessionId?: string;
  messageId?: string;
  tags?: unknown;
};

type Captured = { reports: CloudAgentQueueReport[]; callbacks: CallbackJob[] };

function prompt(messageId: string) {
  return {
    messageId,
    turn: { type: 'prompt' as const, prompt: messageId },
    agent: { mode: 'code', model: 'test/model' },
  };
}

function diagnosticRecords(logs: ReturnType<typeof vi.spyOn>): DiagnosticRecord[] {
  return logs.mock.calls.flatMap(([line]) => {
    if (typeof line !== 'string') return [];
    try {
      const parsed = JSON.parse(line) as DiagnosticRecord;
      return parsed.logTag === LOG_TAG ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

async function installCapturedQueues(stub: DurableObjectStub<SandboxSessionV2>): Promise<Captured> {
  const captured: Captured = { reports: [], callbacks: [] };
  await runInDurableObject(stub, instance => {
    setEnv(instance, {
      CLOUD_AGENT_REPORT_QUEUE: {
        send: async (report: CloudAgentQueueReport) => {
          captured.reports.push(report);
        },
      },
      CALLBACK_QUEUE: {
        send: async (job: CallbackJob) => {
          captured.callbacks.push(job);
        },
      },
    });
  });
  return captured;
}

async function flush(stub: DurableObjectStub<SandboxSessionV2>): Promise<void> {
  await runInDurableObject(stub, instance => instance.alarm());
}

async function setup(options: { createdOnPlatform?: string; initialMessageId?: string } = {}) {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const stub = sessions.getByName(sessionId);
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const registered = await stub.registerSessionFromMetadata({
    metadata: parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: {
        sessionId,
        userId: USER_ID,
        createdOnPlatform: options.createdOnPlatform ?? 'cloud-agent-web',
      },
      auth: { kiloSessionId, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
      agent: { mode: 'code', model: 'test/model' },
      ...(options.initialMessageId === undefined
        ? {}
        : { initialMessage: { id: options.initialMessageId } }),
      workspace: {
        sandboxId: await generateSandboxId(sessionId),
        sandboxProvider: 'cloudflare-containers',
        branchName: 'kilo/test',
      },
      lifecycle: { version: 1, timestamp: 1 },
    }),
    sandboxSelection: { provider: 'cloudflare-containers' },
  });
  expect(registered).toEqual({ success: true });
  const peer = new FakeSandboxPeer();
  peer.prepareView = peer.view('ready');
  peer.deliverResult = 'sent';
  await runInDurableObject(stub, instance => {
    instance.sandboxPeerFor = () => peer;
  });
  return { sessionId, stub, peer };
}

afterEach(async () => {
  await reset();
});

describe('assistant-unknown settlement diagnostic', () => {
  it('records the native subtype, cohort, ownership and count for an unknown failure', async () => {
    using logs = vi.spyOn(console, 'log');
    const { sessionId, stub } = await setup({ initialMessageId: M1 });
    const captured = await installCapturedQueues(stub);
    await stub.send(prompt(M1));

    await stub.onOutcome(
      {
        sessionId,
        status: 'failed',
        reason: 'Assistant request failed',
        assistantReason: 'unknown',
        lastMessageId: M1,
      },
      { assistantUnknownSubtype: 'provider.future-error' }
    );

    await waitFor(() => expect(diagnosticRecords(logs)).toHaveLength(1));
    expect(diagnosticRecords(logs)[0]).toMatchObject({
      subtype: 'provider.future-error',
      role: 'initial',
      origin: 'other',
      providerOwnership: 'managed',
      affectedTurns: 1,
    });
    expect(diagnosticRecords(logs)[0]).not.toHaveProperty('sessionId');
    expect(diagnosticRecords(logs)[0]).not.toHaveProperty('messageId');
    expect(diagnosticRecords(logs)[0]).not.toHaveProperty('tags');

    expect(await stub.getMessageResult(M1)).toMatchObject({
      type: 'found',
      result: { status: 'failed', failure: { code: 'assistant_error' } },
    });

    await flush(stub);
    expect(captured.reports).toHaveLength(1);
    expect(captured.reports[0]?.run).toMatchObject({
      status: 'failed',
      failureStage: 'agent_activity',
      failureCode: 'assistant_error',
      failureResponsibility: 'unknown',
      failureReason: 'assistant_unknown',
    });
  }, 20_000);

  it('settles without the second diagnostic argument and emits no record', async () => {
    using logs = vi.spyOn(console, 'log');
    const { sessionId, stub } = await setup({ initialMessageId: M1 });
    await stub.send(prompt(M1));

    await stub.onOutcome({
      sessionId,
      status: 'failed',
      reason: 'Assistant request failed',
      assistantReason: 'unknown',
      lastMessageId: M1,
    });

    expect(await stub.getMessageResult(M1)).toMatchObject({
      type: 'found',
      result: { status: 'failed' },
    });
    expect(diagnosticRecords(logs)).toHaveLength(0);
  }, 20_000);

  it('falls back to the report anchor for the initial role', async () => {
    using logs = vi.spyOn(console, 'log');
    // A hosted workspace sibling queues its first prompt without metadata.initialMessage.
    const { sessionId, stub } = await setup();
    await stub.send(prompt(M1));

    await stub.onOutcome(
      {
        sessionId,
        status: 'failed',
        reason: 'Assistant request failed',
        assistantReason: 'unknown',
        lastMessageId: M1,
      },
      { assistantUnknownSubtype: 'aborted' }
    );

    await waitFor(() => expect(diagnosticRecords(logs)).toHaveLength(1));
    expect(diagnosticRecords(logs)[0]).toMatchObject({
      subtype: 'aborted',
      role: 'initial',
      affectedTurns: 1,
    });
  }, 20_000);

  it('records the code-review origin and a follow-up role', async () => {
    using logs = vi.spyOn(console, 'log');
    const { sessionId, stub } = await setup({
      createdOnPlatform: 'code-review',
      initialMessageId: M1,
    });
    await stub.send(prompt(M1));
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: M1 });
    await stub.send(prompt(M2));

    await stub.onOutcome(
      {
        sessionId,
        status: 'failed',
        reason: 'Assistant request failed',
        assistantReason: 'unknown',
        lastMessageId: M2,
      },
      { assistantUnknownSubtype: 'tool.execution' }
    );

    await waitFor(() => expect(diagnosticRecords(logs)).toHaveLength(1));
    expect(diagnosticRecords(logs)[0]).toMatchObject({
      subtype: 'tool.execution',
      role: 'follow_up',
      origin: 'code-review',
      affectedTurns: 1,
    });
  }, 20_000);

  it('records once when the same outcome repeats', async () => {
    using logs = vi.spyOn(console, 'log');
    const { sessionId, stub } = await setup({ initialMessageId: M1 });
    const captured = await installCapturedQueues(stub);
    await stub.send(prompt(M1));
    const outcome = {
      sessionId,
      status: 'failed' as const,
      reason: 'Assistant request failed',
      assistantReason: 'unknown' as const,
      lastMessageId: M1,
    };
    const diagnostic = { assistantUnknownSubtype: 'provider.no-route' as const };

    await stub.onOutcome(outcome, diagnostic);
    await waitFor(() => expect(diagnosticRecords(logs)).toHaveLength(1));
    await stub.onOutcome(outcome, diagnostic);

    expect(diagnosticRecords(logs)).toHaveLength(1);
    await flush(stub);
    expect(captured.reports).toHaveLength(1);
  }, 20_000);

  it('counts every accepted turn an outcome settles', async () => {
    using logs = vi.spyOn(console, 'log');
    const { sessionId, stub, peer } = await setup({ initialMessageId: M1 });
    await runInDurableObject(stub, async (_instance, state) => {
      const now = Date.now();
      drizzle(state.storage)
        .insert(controlPlaneMessages)
        .values(
          [M1, M2].map((messageId, index) => ({
            message_id: messageId,
            intent: JSON.stringify(prompt(messageId)),
            state: 'accepted' as const,
            created_at: now + index,
            accepted_at: now + index,
            settled_at: null,
            reason: null,
          }))
        )
        .run();
    });
    await evictAllDurableObjects();
    await runInDurableObject(stub, instance => {
      instance.sandboxPeerFor = () => peer;
    });

    await stub.onOutcome(
      {
        sessionId,
        status: 'failed',
        reason: 'Assistant request failed',
        assistantReason: 'unknown',
        lastMessageId: M2,
      },
      { assistantUnknownSubtype: 'compaction.failed' }
    );

    await waitFor(() => expect(diagnosticRecords(logs)).toHaveLength(1));
    expect(diagnosticRecords(logs)[0]).toMatchObject({
      subtype: 'compaction.failed',
      role: 'mixed',
      affectedTurns: 2,
    });
  }, 20_000);

  it('does not record a subtype for a failure the classifier already names', async () => {
    using logs = vi.spyOn(console, 'log');
    const { sessionId, stub } = await setup({ initialMessageId: M1 });
    await stub.send(prompt(M1));

    await stub.onOutcome(
      {
        sessionId,
        status: 'failed',
        reason: 'Assistant request was rate limited',
        assistantReason: 'rate_limited',
        lastMessageId: M1,
      },
      { assistantUnknownSubtype: 'provider.future-error' }
    );

    expect(await stub.getMessageResult(M1)).toMatchObject({
      type: 'found',
      result: { status: 'failed' },
    });
    expect(diagnosticRecords(logs)).toHaveLength(0);
  }, 20_000);

  it('settles a malformed provider stream with provider attribution and no subtype record', async () => {
    using logs = vi.spyOn(console, 'log');
    const { sessionId, stub } = await setup({
      createdOnPlatform: 'code-review',
      initialMessageId: M1,
    });
    const captured = await installCapturedQueues(stub);
    await stub.send(prompt(M1));

    // The observed runtime sentence, classified by the same shared function the
    // wrapper's turn error path calls.
    const failure = classifyAssistantFailure('Invalid kilo/openai-responses stream event');
    expect(failure.reason).toBe('provider_unavailable');

    await stub.onOutcome({
      sessionId,
      status: 'failed',
      reason: failure.safeMessage,
      assistantReason: failure.reason,
      providerOwnership: failure.providerOwnership,
      lastMessageId: M1,
    });

    const result = await stub.getMessageResult(M1);
    expect(result).toMatchObject({
      type: 'found',
      result: {
        status: 'failed',
        failure: {
          code: 'assistant_error',
          assistantReason: 'provider_unavailable',
          providerOwnership: 'managed',
        },
      },
    });
    const stored = await runInDurableObject(stub, (_instance, state) =>
      drizzle(state.storage)
        .select({ reason: controlPlaneMessages.reason })
        .from(controlPlaneMessages)
        .where(eq(controlPlaneMessages.message_id, M1))
        .get()
    );
    expect(stored?.reason).toBe('Assistant service is unavailable');
    expect(diagnosticRecords(logs)).toHaveLength(0);

    await flush(stub);
    expect(captured.reports).toHaveLength(1);
    expect(captured.reports[0]?.run).toMatchObject({
      status: 'failed',
      failureStage: 'agent_activity',
      failureCode: 'assistant_error',
      failureResponsibility: 'provider',
      failureReason: 'managed_provider_unavailable',
      diagnostic: { errorMessageRedacted: 'Assistant service is unavailable' },
    });
  }, 20_000);
});
