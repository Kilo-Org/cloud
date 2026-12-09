import { env, evictAllDurableObjects, runInDurableObject } from 'cloudflare:test';
import { desc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { controlPlaneMessages, events } from '../../src/control-plane/session/sqlite-schema.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import type { OrganizationVisibilityFacts } from '../../src/telemetry/organization-visibility.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './helpers/fake-credentials.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import { waitFor } from './wait-for.js';

const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;

const USER_ID = 'user_visibility';
/** An invented organization fixture; no value here is a real organization. */
const ORGANIZATION_ID = 'org_invented_visibility_1';
const LOG_TAG = 'cloud_agent_organization_unavailable_cause';

type DiagnosticRecord = {
  logTag?: string;
  cause?: string;
  affectedTurns?: number;
  organizationState?: string;
  directMembership?: boolean;
  trialExpiredForEnforcement?: boolean | null;
  childMembership?: boolean;
  tags?: unknown;
};

function prompt(messageId: string) {
  return {
    messageId,
    turn: { type: 'prompt' as const, prompt: messageId },
    agent: { mode: 'code', model: 'test/model' },
  };
}

async function setup(options: { organizationId?: string } = {}) {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const stub = sessions.getByName(sessionId);
  await runInDurableObject(stub, instance => {
    instance.env.CLOUD_AGENT_REPORT_QUEUE = { send: async () => {} } as never;
    instance.env.CALLBACK_QUEUE = { send: async () => {} } as never;
  });
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const registered = await stub.registerSessionFromMetadata({
    metadata: parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: {
        sessionId,
        userId: USER_ID,
        ...(options.organizationId === undefined ? {} : { orgId: options.organizationId }),
        createdOnPlatform: 'cloud-agent-web',
      },
      auth: { kiloSessionId, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
      agent: { mode: 'code', model: 'test/model' },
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
  await runInDurableObject(stub, instance => {
    instance.sandboxPeerFor = () => peer;
  });
  return { sessionId, stub, peer };
}

async function installVisibilityFacts(
  stub: DurableObjectStub<SandboxSessionV2>,
  read: () => Promise<OrganizationVisibilityFacts>
): Promise<{ calls: number }> {
  const counter = { calls: 0 };
  await runInDurableObject(stub, instance => {
    instance.organizationVisibilityFacts = async () => {
      counter.calls += 1;
      return read();
    };
  });
  return counter;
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

async function latestCloudStatus(stub: DurableObjectStub<SandboxSessionV2>) {
  return runInDurableObject(stub, (_instance, state) => {
    const [row] = drizzle(state.storage)
      .select()
      .from(events)
      .where(eq(events.stream_event_type, 'cloud.status'))
      .orderBy(desc(events.id))
      .limit(1)
      .all();
    return row === undefined
      ? undefined
      : (JSON.parse(row.payload) as { cloudStatus: { type: string; message?: string } })
          .cloudStatus;
  });
}

const trialExpiredFacts: OrganizationVisibilityFacts = {
  organizationState: 'live',
  directMembership: true,
  trialExpiredForEnforcement: true,
  childMembership: false,
};

describe('organization-unavailable settlement diagnostic', () => {
  it('records one cause for a failed turn and does not wait for the profile read', async () => {
    using logs = vi.spyOn(console, 'log');
    const { stub, peer, sessionId } = await setup({ organizationId: ORGANIZATION_ID });
    peer.prepareView = peer.view('ready');
    await stub.send(prompt('m1'));
    // The reader stays pending until the test releases it, so a settlement
    // that waited on PostgreSQL could never reach the assertions below.
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const calls = await installVisibilityFacts(stub, async () => {
      await gate;
      return trialExpiredFacts;
    });
    peer.deliverResult = 'sent';

    await stub.onOutcome({
      sessionId,
      status: 'failed',
      reason: 'assistant failure',
      assistantReason: 'organization_unavailable',
      lastMessageId: 'm1',
    });

    // The settlement finished, the session is ready for the next turn, and the
    // slow profile read has not produced a record yet.
    expect(await latestCloudStatus(stub)).toMatchObject({ type: 'ready' });
    expect(diagnosticRecords(logs)).toHaveLength(0);

    release();
    await waitFor(() => expect(diagnosticRecords(logs)).toHaveLength(1));
    expect(calls.calls).toBe(1);
    expect(diagnosticRecords(logs)[0]).toMatchObject({
      logTag: LOG_TAG,
      cause: 'trial_expired',
      affectedTurns: 1,
      organizationState: 'live',
      directMembership: true,
      trialExpiredForEnforcement: true,
      childMembership: false,
    });
    expect(diagnosticRecords(logs)[0]).not.toHaveProperty('tags');
  }, 20_000);

  it('records check_unavailable for a failed read without failing the turn', async () => {
    using logs = vi.spyOn(console, 'log');
    const { stub, peer, sessionId } = await setup({ organizationId: ORGANIZATION_ID });
    peer.prepareView = peer.view('ready');
    await stub.send(prompt('m1'));
    await installVisibilityFacts(stub, async () => {
      throw new Error('database unavailable');
    });
    peer.deliverResult = 'sent';

    await stub.onOutcome({
      sessionId,
      status: 'failed',
      reason: 'assistant failure',
      assistantReason: 'organization_unavailable',
      lastMessageId: 'm1',
    });

    await waitFor(() => expect(diagnosticRecords(logs)).toHaveLength(1));
    expect(diagnosticRecords(logs)[0]).toMatchObject({
      cause: 'check_unavailable',
      affectedTurns: 1,
    });
    expect(await latestCloudStatus(stub)).toMatchObject({ type: 'ready' });
  }, 20_000);

  it('records check_unavailable rather than dropping a missing identity', async () => {
    using logs = vi.spyOn(console, 'log');
    const { stub, peer, sessionId } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(prompt('m1'));
    const calls = await installVisibilityFacts(stub, async () => trialExpiredFacts);
    peer.deliverResult = 'sent';

    await stub.onOutcome({
      sessionId,
      status: 'failed',
      reason: 'assistant failure',
      assistantReason: 'organization_unavailable',
      lastMessageId: 'm1',
    });

    await waitFor(() => expect(diagnosticRecords(logs)).toHaveLength(1));
    expect(diagnosticRecords(logs)[0]).toMatchObject({
      cause: 'check_unavailable',
      affectedTurns: 1,
    });
    expect(calls.calls).toBe(0);
  }, 20_000);

  it('records once when the same outcome repeats', async () => {
    using logs = vi.spyOn(console, 'log');
    const { stub, peer, sessionId } = await setup({ organizationId: ORGANIZATION_ID });
    peer.prepareView = peer.view('ready');
    await stub.send(prompt('m1'));
    await installVisibilityFacts(stub, async () => trialExpiredFacts);
    peer.deliverResult = 'sent';

    const outcome = {
      sessionId,
      status: 'failed' as const,
      reason: 'assistant failure',
      assistantReason: 'organization_unavailable' as const,
      lastMessageId: 'm1',
    };
    await stub.onOutcome(outcome);
    await waitFor(() => expect(diagnosticRecords(logs)).toHaveLength(1));
    await stub.onOutcome(outcome);

    expect(diagnosticRecords(logs)).toHaveLength(1);
  }, 20_000);

  it('counts every accepted turn an outcome settles', async () => {
    using logs = vi.spyOn(console, 'log');
    const { stub, peer, sessionId } = await setup({ organizationId: ORGANIZATION_ID });
    // Two accepted rows is the batch an outcome settles when the wrapper had
    // several accepted messages. They are stored before the DO loads, so the
    // settlement path sees both.
    await runInDurableObject(stub, async (_instance, state) => {
      const now = Date.now();
      drizzle(state.storage)
        .insert(controlPlaneMessages)
        .values(
          ['m1', 'm2'].map(messageId => ({
            message_id: messageId,
            intent: JSON.stringify(prompt(messageId)),
            state: 'accepted' as const,
            created_at: now,
            accepted_at: now,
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
    await installVisibilityFacts(stub, async () => trialExpiredFacts);

    await stub.onOutcome({
      sessionId,
      status: 'failed',
      reason: 'assistant failure',
      assistantReason: 'organization_unavailable',
      lastMessageId: 'm2',
    });

    await waitFor(() => expect(diagnosticRecords(logs)).toHaveLength(1));
    expect(diagnosticRecords(logs)[0]).toMatchObject({
      cause: 'trial_expired',
      affectedTurns: 2,
    });
  }, 20_000);
});
