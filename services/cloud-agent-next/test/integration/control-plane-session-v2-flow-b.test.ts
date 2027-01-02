import { evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../src/control-plane/session/sqlite-schema.js';
import { readPreparationSteps } from '../../src/session/preparation-history.js';
import { seedRegistration } from './helpers/seed-registration.js';
import { waitFor } from './wait-for.js';
import {
  connectStream,
  drainStream,
  installPeer,
  messageStatus,
  newSessionId,
  preparingRows,
  promptPayload,
  registration,
  sessions,
  setup,
  unique,
  waitForStreamEvent,
} from './control-plane-session-v2.test-helpers.js';

const { getPgDb } = vi.hoisted(() => ({ getPgDb: vi.fn() }));
vi.mock('../../src/db/pg.js', () => ({ getPgDb }));

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe('SandboxSessionV2 message flow (fake sandbox peer)', () => {
  it('persists and replays the snapshot fallback preparation step', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({
      state: 'preparing',
      step: 'snapshot_fallback',
      detail: 'Snapshot startup failed. Retrying without a snapshot.',
      attemptId: peer.attemptId,
    });

    const stream = await connectStream(sessionId);
    const connected = await waitForStreamEvent(stream, 'connected');
    expect(connected.data).toMatchObject({
      cloudStatus: { type: 'preparing', step: 'snapshot_fallback' },
    });
    const replayed = preparingRows(await drainStream(stream));
    expect(
      replayed.find(
        row => row.action === 'step_snapshot' && row.stepSnapshot?.key === 'snapshot_fallback'
      )?.stepSnapshot
    ).toMatchObject({
      key: 'snapshot_fallback',
      status: 'running',
      latestDetail: 'Snapshot startup failed. Retrying without a snapshot.',
    });
    stream.close();
  });

  it('shows live step detail and keeps it across a stepless repeated prepare', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const detail = 'Cloning repository... Receiving objects: 45%';
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });
    await stub.onRoute({ state: 'preparing', step: 'clone', detail, attemptId: peer.attemptId });
    // A second message re-prepares; the Sandbox returns the stepless view.
    await stub.send(promptPayload('m2'));

    const stream = await connectStream(sessionId);
    const connected = await waitForStreamEvent(stream, 'connected');
    expect(connected.data).toMatchObject({ cloudStatus: { type: 'preparing', step: 'cloning' } });
    const steps = preparingRows(await drainStream(stream)).flatMap(row =>
      row.action === 'step_snapshot' && row.stepSnapshot ? [row.stepSnapshot] : []
    );
    expect(steps.map(step => [step.key, step.status, step.latestDetail])).toEqual([
      ['workspace_setup', 'completed', 'Preparing environment'],
      ['cloning', 'running', detail],
    ]);
    stream.close();
  });

  it('does not re-deliver inside the enqueue task when a ready view follows not_ready', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    peer.deliverResult = 'not_ready';
    await stub.send(promptPayload('m1'));

    // A ready view after a failed write is stored, not re-delivered: the call
    // count is bounded and control returns to the caller.
    expect(peer.deliverCalls).toHaveLength(1);
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    await expect(stub.stop()).resolves.toEqual({ interrupted: true });
    expect(peer.abortCalls).toHaveLength(1);
  });

  it('replays the open preparation row after eviction and closes it on ready', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });

    await evictAllDurableObjects();
    const revived = sessions.getByName(sessionId);
    await installPeer(revived, peer);

    // The row survives eviction in the event log and replays to a reconnect.
    const stream = await connectStream(sessionId);
    const connected = await waitForStreamEvent(stream, 'connected');
    expect(connected.data).toMatchObject({ cloudStatus: { type: 'preparing', step: 'cloning' } });
    const replayed = preparingRows(await drainStream(stream));
    expect(
      replayed.some(row => row.action === 'attempt_snapshot' && row.attempt?.status === 'running')
    ).toBe(true);

    // A ready route after eviction still closes the persisted row: the stored
    // previous route named the attempt, not the lost in-memory recorder map.
    peer.prepareView = peer.view('ready');
    await revived.onRoute({ state: 'ready', attemptId: peer.attemptId });
    const closed = preparingRows(await drainStream(stream));
    expect(closed.some(row => row.action === 'attempt_completed')).toBe(true);
    stream.close();
  });

  it('delivers all queued messages in order in one pass and re-prepares on not_ready', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.send(promptPayload('m2'));

    // The route becomes ready but the socket cannot take the write.
    peer.deliverResult = 'not_ready';
    peer.prepareView = peer.view('ready');
    peer.prepare = async input => {
      peer.prepareCalls.push(input);
      return peer.view('reconnecting');
    };
    await stub.onRoute({ state: 'ready', attemptId: peer.attemptId });

    expect(peer.deliverCalls).toHaveLength(1);
    expect(peer.deliverCalls[0]?.messages.map(message => message.messageId)).toEqual(['m1', 'm2']);
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    expect(await messageStatus(stub, 'm2')).toBe('queued');
    expect(peer.prepareCalls.length).toBeGreaterThanOrEqual(1);

    // The socket returns: one more deliver ships both, still in order.
    peer.deliverResult = 'sent';
    await stub.onRoute({ state: 'ready', attemptId: peer.attemptId });
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));
    expect(peer.deliverCalls).toHaveLength(2);
    expect(peer.deliverCalls[1]?.messages.map(message => message.messageId)).toEqual(['m1', 'm2']);
  });

  it('streams preparing rows and cloud.status transitions', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);

    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });
    peer.prepareView = peer.view('ready');
    await stub.onRoute({ state: 'ready', attemptId: peer.attemptId });
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await stub.onEvents({ events: [{ type: 'wrapper_finalizing', properties: {} }] });
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' });

    const messages = await drainStream(stream);
    const preparing = messages.find(
      message =>
        message.streamEventType === 'preparing' &&
        (message.data as { step?: string }).step === 'cloning'
    );
    expect(preparing?.data).toMatchObject({
      version: 2,
      attemptId: peer.attemptId,
      step: 'cloning',
    });
    const statuses = messages
      .filter(message => message.streamEventType === 'cloud.status')
      .map(message => (message.data as { cloudStatus: { type: string } }).cloudStatus.type);
    expect(statuses).toEqual(['preparing', 'preparing', 'ready', 'finalizing', 'ready']);
    // The route attempt's preparation row is finalized, not left running.
    expect(
      messages.some(
        message =>
          message.streamEventType === 'preparing' &&
          (message.data as { action?: string }).action === 'attempt_completed'
      )
    ).toBe(true);
    stream.close();
  });

  it('persists and broadcasts each workspace artifact revision once', async () => {
    const { sessionId, stub } = await setup();
    const stream = await connectStream(sessionId);
    await waitForStreamEvent(stream, 'connected');

    await stub.onWorkspaceArtifactsChanged({ revision: 3 });
    await stub.onWorkspaceArtifactsChanged({ revision: 3 });
    await stub.onWorkspaceArtifactsChanged({ revision: 4 });
    await runInDurableObject(stub, async instance => {
      await expect(instance.onWorkspaceArtifactsChanged({ revision: 0 })).rejects.toThrow();
    });

    const messages = (await drainStream(stream)).filter(
      message => message.streamEventType === 'cloud.workspace.artifacts.changed'
    );
    expect(messages.map(message => message.data)).toEqual([{ revision: 3 }, { revision: 4 }]);

    const rows = await runInDurableObject(stub, (_instance, state) =>
      drizzle(state.storage)
        .select()
        .from(events)
        .where(eq(events.stream_event_type, 'cloud.workspace.artifacts.changed'))
        .all()
    );
    expect(rows.map(row => ({ entityId: row.entity_id, payload: row.payload }))).toEqual([
      { entityId: 'workspace-artifacts/3', payload: '{"revision":3}' },
      { entityId: 'workspace-artifacts/4', payload: '{"revision":4}' },
    ]);
    stream.close();
  });

  it('renders the wrapper setup-command lifecycle as per-command preparing steps', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'setup', attemptId: peer.attemptId });
    await stub.onEvents({
      events: [
        {
          type: 'session.setup.started',
          properties: { command: 1, commandCount: 1, text: 'npm install' },
        },
        { type: 'session.setup.output', properties: { command: 1, output: 'npm install\n' } },
        { type: 'session.setup.finished', properties: { command: 1, exitCode: 0 } },
      ],
    });

    const messages = await drainStream(stream);
    const commandRows = messages
      .filter(message => message.streamEventType === 'preparing')
      .map(
        message =>
          message.data as { action?: string; step?: string; stepId?: string; output?: string }
      )
      .filter(data => data.stepId === 'setup_command:0');
    expect(commandRows.map(data => data.action)).toEqual([
      'step_started',
      'step_output',
      'step_completed',
    ]);
    expect(commandRows[1]).toMatchObject({ step: 'setup_commands', output: 'npm install\n' });
    // The rendered preparing rows replace the raw wrapper events.
    expect(messages.some(message => message.streamEventType === 'kilocode')).toBe(false);
    stream.close();
  });

  it('renders session setup and start phases with their kind and command text', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'setup', attemptId: peer.attemptId });
    await stub.onEvents({
      events: [
        {
          type: 'session.setup.started',
          properties: {
            command: 1,
            commandCount: 1,
            kind: 'session_setup',
            commandText: 'pnpm install',
          },
        },
        {
          type: 'session.setup.finished',
          properties: { command: 1, kind: 'session_setup', exitCode: 0 },
        },
        {
          type: 'session.setup.started',
          properties: {
            command: 1,
            commandCount: 2,
            kind: 'start',
            commandText: 'pnpm dev:start',
          },
        },
        {
          type: 'session.setup.finished',
          properties: {
            command: 1,
            kind: 'start',
            exitCode: 1,
            safeError: 'Start command 1 failed',
          },
        },
      ],
    });

    const messages = await drainStream(stream);
    const rows = preparingRows(messages);
    const setupStart = rows.find(
      row =>
        row.action === 'step_started' &&
        row.step === 'session_setup_commands' &&
        row.stepId?.endsWith('setup_command:0')
    );
    expect(setupStart).toMatchObject({
      step: 'session_setup_commands',
      stepId: 'phase:session_setup_commands:setup_command:0',
      label: 'Session setup command 1 · `pnpm install`',
      command: 'pnpm install',
      commandIndex: 0,
      commandCount: 1,
    });
    const startPhase = rows.find(
      row =>
        row.action === 'step_started' &&
        row.step === 'start_commands' &&
        row.stepId?.startsWith('phase:start_commands')
    );
    expect(startPhase).toMatchObject({ step: 'start_commands' });
    const startCommand = rows.find(
      row => row.step === 'start_commands' && row.stepId?.endsWith('setup_command:0')
    );
    expect(startCommand).toMatchObject({
      action: 'step_started',
      label: 'Start command 1 · `pnpm dev:start`',
      command: 'pnpm dev:start',
    });
    expect(startCommand?.parentStepId).toMatch(/^phase:start_commands/);

    const failed = rows.filter(row => row.action === 'step_failed');
    expect(failed).toEqual([
      expect.objectContaining({
        step: 'start_commands',
        stepId: 'phase:start_commands:setup_command:0',
      }),
    ]);
    expect(messages.some(message => message.streamEventType === 'cloud.command.failed')).toBe(
      false
    );
    stream.close();
  });

  it('records a timed-out start command once when the failure is redelivered', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'setup', attemptId: peer.attemptId });
    const failureEvent = {
      type: 'session.setup.finished',
      properties: {
        command: 2,
        commandCount: 2,
        kind: 'start',
        exitCode: 124,
        terminationReason: 'hard_timeout',
        safeError: 'Start command 2 timed out',
      },
    };
    await stub.onEvents({
      events: [
        {
          type: 'session.setup.started',
          properties: {
            command: 2,
            commandCount: 2,
            kind: 'start',
            commandText: 'pnpm dev:start',
          },
        },
        failureEvent,
        failureEvent,
      ],
    });

    const messages = await drainStream(stream);
    const failed = preparingRows(messages).filter(row => row.action === 'step_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      step: 'start_commands',
      safeError: 'Start command 2 timed out',
    });
    expect(
      preparingRows(messages).find(row => row.action === 'step_started' && row.commandIndex === 1)
    ).toMatchObject({ label: 'Start command 2 · `pnpm dev:start`', command: 'pnpm dev:start' });
    expect(messages.some(message => message.streamEventType === 'cloud.command.failed')).toBe(
      false
    );
    stream.close();
  });

  it.each([
    { kind: 'build', phase: 'setup_commands' },
    { kind: undefined, phase: 'setup_commands' },
  ] as const)('records a $kind command under the $phase phase', async ({ kind, phase }) => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'setup', attemptId: peer.attemptId });
    await stub.onEvents({
      events: [
        {
          type: 'session.setup.started',
          properties: {
            command: 1,
            commandCount: 1,
            ...(kind === undefined ? {} : { kind }),
          },
        },
        {
          type: 'session.setup.finished',
          properties: {
            command: 1,
            exitCode: 1,
            ...(kind === undefined ? {} : { kind }),
          },
        },
      ],
    });
    const messages = await drainStream(stream);
    // The legacy path keeps the old phase key so old wrappers are unchanged.
    const commandRow = preparingRows(messages).find(
      row => row.stepId === 'setup_command:0' && row.action === 'step_started'
    );
    expect(commandRow).toMatchObject({
      step: phase,
      commandIndex: 0,
      commandCount: 1,
    });
    stream.close();
  });

  it.each([
    { exitCode: 0, secondSetupNotification: true },
    { exitCode: 1, secondSetupNotification: true },
    { exitCode: 0, secondSetupNotification: false },
    { exitCode: 1, secondSetupNotification: false },
  ])(
    'keeps repeated setup commands separate after first exit $exitCode with second setup notification $secondSetupNotification in one attempt',
    async ({ exitCode, secondSetupNotification }) => {
      const { sessionId, stub, peer } = await setup();
      const stream = await connectStream(sessionId);
      peer.prepareView = peer.view('preparing');
      await stub.send(promptPayload('m1'));
      await stub.onEvents({
        events: [
          {
            type: 'session.setup.started',
            properties: {
              command: 1,
              commandCount: 1,
              text: 'curl -u user:repeated-setup-secret-canary',
            },
          },
          {
            type: 'session.setup.output',
            properties: { command: 1, output: 'first run output\n' },
          },
          {
            type: 'session.setup.finished',
            properties: {
              command: 1,
              exitCode,
              ...(exitCode === 0 ? {} : { safeError: 'First setup run failed' }),
            },
          },
        ],
      });
      const original = await runInDurableObject(stub, instance =>
        readPreparationSteps(instance['eventQueries'], peer.attemptId).find(
          step => step.kind === 'setup_command'
        )
      );
      expect(original).toMatchObject({
        id: 'setup_command:0',
        parentStepId: 'phase:setup_commands',
        status: exitCode === 0 ? 'completed' : 'failed',
        outputTail: 'first run output\n',
        exitCode,
      });
      for (const step of ['snapshot_fallback', 'sandbox_start'] as const) {
        await stub.onRoute({ state: 'preparing', step, attemptId: peer.attemptId });
      }
      if (secondSetupNotification) {
        await stub.onRoute({ state: 'preparing', step: 'setup', attemptId: peer.attemptId });
      }
      await stub.onEvents({
        events: [
          {
            type: 'session.setup.output',
            properties: { command: 1, output: 'second run output\n' },
          },
          { type: 'session.setup.finished', properties: { command: 1, exitCode: 0 } },
        ],
      });

      const steps = await runInDurableObject(stub, instance =>
        readPreparationSteps(instance['eventQueries'], peer.attemptId)
      );
      const phases = steps.filter(step => step.kind === 'phase' && step.key === 'setup_commands');
      const commands = steps.filter(step => step.kind === 'setup_command');
      expect(phases).toHaveLength(2);
      expect(commands).toHaveLength(2);
      expect(commands[0]).toEqual(original);
      expect(commands[1]).toMatchObject({
        id: `${phases[1]?.id}:setup_command:0`,
        parentStepId: phases[1]?.id,
        commandIndex: 0,
        status: 'completed',
        outputTail: 'second run output\n',
        exitCode: 0,
      });
      expect(commands[0]?.parentStepId).not.toBe(commands[1]?.parentStepId);
      expect(commands[0]?.safeError).toBe(exitCode === 0 ? undefined : 'First setup run failed');
      expect(commands[1]?.safeError).toBeUndefined();
      expect(commands.every(command => command.command === undefined)).toBe(true);
      expect(steps.map(step => step.key)).toEqual([
        'workspace_setup',
        'setup_commands',
        'setup_commands',
        'snapshot_fallback',
        'sandbox_boot',
        'setup_commands',
        'setup_commands',
      ]);
      expect(await messageStatus(stub, 'm1')).toBe('queued');
      await expect(stub.getSession()).resolves.toMatchObject({
        route: {
          state: 'preparing',
          attemptId: peer.attemptId,
          step: secondSetupNotification ? 'setup' : 'sandbox_start',
        },
      });

      const live = await drainStream(stream);
      const commandRows = preparingRows(live).filter(row => row.stepId === commands[1]?.id);
      expect(commandRows.map(row => row.action)).toEqual([
        'step_started',
        'step_output',
        'step_completed',
      ]);
      expect(commandRows[0]).toMatchObject({ parentStepId: phases[1]?.id });
      expect(JSON.stringify(live)).not.toContain('repeated-setup-secret-canary');
      expect(live.some(message => message.streamEventType === 'kilocode')).toBe(false);
      stream.close();

      const replay = await connectStream(sessionId);
      const replayed = await drainStream(replay);
      expect(
        preparingRows(replayed).flatMap(row => (row.stepSnapshot ? [row.stepSnapshot] : []))
      ).toEqual(expect.arrayContaining(commands));
      expect(JSON.stringify(replayed)).not.toContain('repeated-setup-secret-canary');
      replay.close();
    }
  );

  it.each(['preparing', 'unknown'] as const)(
    'never persists or broadcasts setup command text with route %s',
    async routeState => {
      const { sessionId, stub, peer } = await setup();
      const stream = await connectStream(sessionId);
      if (routeState === 'preparing') {
        peer.prepareView = peer.view('preparing');
        await stub.send(promptPayload('m1'));
      }
      await stub.onEvents({
        events: [
          {
            type: 'session.setup.started',
            properties: { command: 1, commandCount: 1, text: 'curl -u user:inline-secret-canary' },
          },
        ],
      });
      const live = await drainStream(stream);
      expect(JSON.stringify(live)).not.toContain('inline-secret-canary');
      expect(live.some(message => message.streamEventType === 'kilocode')).toBe(false);
      stream.close();

      const replay = await connectStream(sessionId);
      expect(JSON.stringify(await drainStream(replay))).not.toContain('inline-secret-canary');
      replay.close();
    }
  );

  it.each([0, 1])(
    'recovers missing setup starts and retains output and exit code %s',
    async exitCode => {
      const { sessionId, stub, peer } = await setup();
      peer.prepareView = peer.view('preparing');
      await stub.send(promptPayload('m1'));
      await stub.onRoute({ state: 'preparing', step: 'setup', attemptId: peer.attemptId });
      const stream = await connectStream(sessionId);
      await drainStream(stream);
      await stub.onEvents({
        events: [
          {
            type: 'session.setup.output',
            properties: { command: 1, output: 'surviving diagnostics\n' },
          },
          { type: 'session.setup.finished', properties: { command: 1, exitCode } },
        ],
      });
      const live = await drainStream(stream);
      expect(preparingRows(live).map(row => row.action)).toEqual([
        'step_started',
        'step_output',
        exitCode === 0 ? 'step_completed' : 'step_failed',
      ]);
      expect(live.some(message => message.streamEventType === 'kilocode')).toBe(false);
      stream.close();

      const replay = await connectStream(sessionId);
      const rows = preparingRows(await drainStream(replay));
      expect(
        rows.find(row => row.stepSnapshot?.id === 'setup_command:0')?.stepSnapshot
      ).toMatchObject({
        status: exitCode === 0 ? 'completed' : 'failed',
        outputTail: 'surviving diagnostics\n',
        exitCode,
      });
      replay.close();
    }
  );

  it('discards setup lifecycle events received after preparation failure', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'preparation_timeout',
    };
    await stub.onRoute({
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'preparation_timeout',
    });
    await expect(stub.getSession()).resolves.toMatchObject({ route: { state: 'failed' } });
    const stream = await connectStream(sessionId);
    await drainStream(stream);
    await stub.onEvents({
      events: [
        { type: 'session.setup.started', properties: { command: 1, commandCount: 1 } },
        { type: 'session.setup.output', properties: { command: 1, output: 'late output' } },
        { type: 'session.setup.finished', properties: { command: 1, exitCode: 0 } },
      ],
    });
    expect(await drainStream(stream)).toEqual([]);
    stream.close();

    const replay = await connectStream(sessionId);
    const rows = preparingRows(await drainStream(replay));
    expect(rows.some(row => row.stepSnapshot?.id === 'setup_command:0')).toBe(false);
    expect(rows.find(row => row.attempt?.id === peer.attemptId)?.attempt).toMatchObject({
      status: 'failed',
    });
    replay.close();
  });

  it.each([
    { type: 'session.setup.finished', properties: { command: 1, exitCode: '1' } },
    { type: 'session.setup.finished', properties: { command: 1 } },
    { type: 'session.setup.finished', properties: { exitCode: 1 } },
    { type: 'session.setup.started', properties: { command: 0, commandCount: 1 } },
    { type: 'session.setup.started', properties: { command: 21, commandCount: 21 } },
    { type: 'session.setup.started', properties: { command: 1.5, commandCount: 2 } },
    { type: 'session.setup.started', properties: { command: 2, commandCount: 1 } },
    { type: 'session.setup.output', properties: { command: 1, output: 123 } },
  ])('discards malformed setup lifecycle event $type with $properties', async event => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onEvents({
      events: [{ type: 'session.setup.started', properties: { command: 1, commandCount: 1 } }],
    });
    const stream = await connectStream(sessionId);
    await drainStream(stream);
    await stub.onEvents({ events: [event] });
    expect(await drainStream(stream)).toEqual([]);
    stream.close();

    const replay = await connectStream(sessionId);
    const rows = preparingRows(await drainStream(replay));
    expect(
      rows.find(row => row.stepSnapshot?.id === 'setup_command:0')?.stepSnapshot
    ).toMatchObject({ status: 'running' });
    replay.close();
  });

  it('derives the connected cloud status from the persisted route view after eviction', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    };
    await stub.onRoute({
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    });

    await evictAllDurableObjects();
    const revived = sessions.getByName(sessionId);
    await expect(revived.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'failed', attemptId: peer.attemptId },
    });

    const stream = await connectStream(sessionId);
    const connected = await waitForStreamEvent(stream, 'connected');
    expect(connected.data).toMatchObject({ cloudStatus: { type: 'error' } });
    stream.close();
  });

  it('shows the specific commit-read sentence on every user-visible copy and keeps the public subtype legacy', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });

    const failed = {
      state: 'failed' as const,
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed' as const,
      subtype: 'commit_read_timeout' as const,
    };
    peer.prepareView = failed;
    await stub.onRoute(failed);

    const messages = await drainStream(stream);
    expect(
      preparingRows(messages).find(
        row => row.action === 'attempt_failed' && row.attemptId === failed.attemptId
      )
    ).toMatchObject({
      triggerMessageId: 'm1',
      safeError: 'Reading the repository commit timed out',
    });
    // The cloud status carries the shared sentence, not the bare code.
    expect(
      messages
        .filter(message => message.streamEventType === 'cloud.status')
        .map(
          message => (message.data as { cloudStatus?: { message?: string } }).cloudStatus?.message
        )
    ).toContain('Reading the repository commit timed out');
    // The terminal stream event carries the sentence while its reason stays the code.
    expect(
      messages.find(message => message.streamEventType === 'cloud.message.failed')?.data
    ).toMatchObject({
      messageId: 'm1',
      reason: 'workspace_setup_failed',
      error: 'Reading the repository commit timed out',
    });
    stream.close();

    // Polling keeps the legacy public subtype with the specific sentence and the
    // unchanged retry classification.
    const result = await stub.getMessageResult('m1');
    expect(result).toMatchObject({
      type: 'found',
      result: {
        status: 'failed',
        failure: {
          stage: 'pre_dispatch',
          code: 'workspace_setup_failed',
          subtype: 'workspace_setup_unknown',
          message: 'Reading the repository commit timed out',
          retryable: true,
        },
      },
    });

    await evictAllDurableObjects();
    const revived = sessions.getByName(sessionId);
    const replayed = await connectStream(sessionId);
    const replayMessages = await drainStream(replayed);
    expect(
      preparingRows(replayMessages).find(
        row => row.action === 'attempt_snapshot' && row.attemptId === failed.attemptId
      )?.attempt
    ).toMatchObject({
      id: failed.attemptId,
      status: 'failed',
      triggerMessageId: 'm1',
      safeError: 'Reading the repository commit timed out',
    });
    expect(
      replayMessages.find(message => message.streamEventType === 'connected')?.data
    ).toMatchObject({
      cloudStatus: {
        type: 'error',
        message: 'Reading the repository commit timed out',
      },
    });
    expect(
      replayMessages.find(message => message.streamEventType === 'cloud.message.failed')?.data
    ).toMatchObject({
      messageId: 'm1',
      reason: 'workspace_setup_failed',
      error: 'Reading the repository commit timed out',
    });
    replayed.close();

    const replayedResult = await revived.getMessageResult('m1');
    expect(replayedResult).toMatchObject({
      type: 'found',
      result: {
        status: 'failed',
        failure: {
          code: 'workspace_setup_failed',
          subtype: 'workspace_setup_unknown',
          message: 'Reading the repository commit timed out',
          retryable: true,
        },
      },
    });
  });

  it('connects idle with readable failure text after Kilo was restarted while busy', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    const rootKiloSessionId = await runInDurableObject(
      stub,
      instance =>
        (instance as unknown as { registration: { spec: { kiloSessionId: string } } }).registration
          .spec.kiloSessionId
    );
    const busy = {
      type: 'session.status',
      properties: { sessionID: rootKiloSessionId, status: { type: 'busy' } },
    };
    await stub.onEvents({ events: [busy] });

    const running = await connectStream(sessionId);
    const runningConnected = await waitForStreamEvent(running, 'connected');
    expect(runningConnected.data).toMatchObject({ sessionStatus: { type: 'busy' } });
    running.close();

    await stub.onOutcome({
      sessionId,
      status: 'failed',
      reason: 'agent_unresponsive',
      lastMessageId: 'm1',
    });
    const stream = await connectStream(sessionId);
    const replayed = await drainStream(stream);
    const connected = replayed.find(message => message.streamEventType === 'connected');
    expect(connected?.data).toMatchObject({ sessionStatus: { type: 'idle' } });
    expect(
      replayed.find(message => message.streamEventType === 'cloud.message.failed')?.data
    ).toMatchObject({
      messageId: 'm1',
      reason: 'agent_unresponsive',
      error: 'Kilo was not responding and was restarted',
    });
    stream.close();

    // Kilo busy again after the settlement is native work without a Cloud message: keep it.
    await stub.onEvents({ events: [busy] });
    const native = await connectStream(sessionId);
    const nativeConnected = await waitForStreamEvent(native, 'connected');
    expect(nativeConnected.data).toMatchObject({ sessionStatus: { type: 'busy' } });
    native.close();
  });

  it('replays the stored command catalog on connect', async () => {
    const { sessionId, stub } = await setup();
    await stub.onEvents({
      events: [
        {
          type: 'commands.available',
          properties: { commands: [{ name: 'acme.fix', description: 'Fix it' }] },
        },
      ],
    });
    const stream = await connectStream(sessionId);
    const catalog = await waitForStreamEvent(stream, 'commands.available');
    const names = (catalog.data as { commands: Array<{ name: string }> }).commands.map(
      command => command.name
    );
    expect(names).toContain('acme.fix');
    stream.close();
  });

  it('publishes a command catalog loaded after the client connects', async () => {
    const { sessionId, stub } = await setup();
    const stream = await connectStream(sessionId);
    await waitForStreamEvent(stream, 'commands.available');
    const commands = [{ name: 'profile-check', description: 'Check the profile' }];
    await stub.onEvents({ events: [{ type: 'commands.available', properties: { commands } }] });
    const updated = await waitForStreamEvent(stream, 'commands.available');
    expect(updated.data).toMatchObject({
      commands: expect.arrayContaining([expect.objectContaining(commands[0])]),
    });
    stream.close();
    await evictAllDurableObjects();
    const reconnected = await connectStream(sessionId);
    expect((await waitForStreamEvent(reconnected, 'commands.available')).data).toMatchObject({
      commands: expect.arrayContaining([expect.objectContaining(commands[0])]),
    });
    reconnected.close();
  });

  it('returns session-not-found for an old-plane instance after the storage cutover', async () => {
    const sessionId = newSessionId();
    const sandboxId = unique('sbx__session_v2');
    let stub = sessions.getByName(sessionId);
    // Register first so the wipe is what removes the session, not the absence
    // of any data.
    await seedRegistration(stub, registration(sandboxId, sessionId));

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.delete('control_plane_generation');
      await state.storage.put('session_metadata', { legacy: true });
    });
    await evictAllDurableObjects();
    stub = sessions.getByName(sessionId);

    await expect(stub.getSession()).resolves.toEqual({ type: 'session-not-found' });
    const leftover = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get('session_metadata')
    );
    expect(leftover).toBeUndefined();
  });
});
