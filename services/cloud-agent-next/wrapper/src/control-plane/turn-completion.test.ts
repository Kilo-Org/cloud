import { describe, expect, it } from 'bun:test';
import {
  BACKGROUND_ACTIVITY_INVENTORY_LIMIT,
  type BackgroundActivityInventory,
  type BackgroundJob,
} from '../../../src/shared/background-activity.js';
import type { ControlDiagnosticReporter } from '../../../src/shared/control-diagnostics.js';
import { createControlDiagnostics } from '../control/diagnostics.js';
import { DrainSessionError } from '../kilo-api.js';
import type { Harness } from './harness.js';
import type { PendingPrompt, TurnKiloRuntime } from './turn.js';
import { createTurnCompletion, QUIET_DRAIN_INVENTORY_TIMEOUT_MS } from './turn-completion.js';

const QUIET_DRAIN_MS = 20 * 60_000;
const INVENTORY_PREFIX = 'turn: quiet drain background inventory ';

async function settle() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function inventory(
  overrides: Partial<BackgroundActivityInventory> = {}
): BackgroundActivityInventory {
  return {
    sessionID: 'ses_test',
    jobs: [],
    sessions: [{ id: 'ses_test' }],
    waits: [],
    ...overrides,
  };
}

function fixture(
  drain: NonNullable<Harness['drainSession']>,
  readInventory: (signal: AbortSignal) => Promise<BackgroundActivityInventory> = async () =>
    inventory(),
  options: { reads?: boolean; diagnostic?: ControlDiagnosticReporter } = {}
) {
  const timers: Array<{ ms: number; handler(): void; cancelled: boolean }> = [];
  const outcomes: Array<{ status: string; reason?: string }> = [];
  const diagnostics: string[] = [];
  const structured: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const warnings: string[] = [];
  const interrupts: Array<{ client: Harness; nativeRuntimeId: string }> = [];
  const inventoryReads: AbortSignal[] = [];
  const processStops: string[] = [];
  const events: string[] = [];
  let active = true;
  let finalizations = 0;
  let executions: number[] | undefined = [];
  let attemptId: string | undefined = '11111111-1111-4111-8111-111111111111';
  const tokens: string[] = [];
  const prompts = [
    { dispatched: true, payload: { messageId: 'm1' } },
  ] as unknown as PendingPrompt[];
  const client = {
    async drainSession(input: Parameters<NonNullable<Harness['drainSession']>>[0]) {
      tokens.push(input.token ?? '');
      const result = await drain(input);
      if (result)
        completion.observe({
          type: 'session.drained',
          runtimeKey: '/workspace/test',
          nativeRuntimeId: 'runtime',
          directory: '/workspace/test',
          properties: { sessionID: 'ses_test', token: input.token },
        });
      return result;
    },
    ...(options.reads === false
      ? {}
      : {
          reads: {
            async getBackgroundActivity(
              _sessionId: string,
              _directory: string,
              signal: AbortSignal
            ) {
              events.push('read');
              inventoryReads.push(signal);
              return readInventory(signal);
            },
          },
        }),
    worktree: {
      async stopSessionProcesses(_directory: string, sessionId: string) {
        processStops.push(sessionId);
      },
    },
  } as unknown as Harness;
  const runtime = {
    client,
    nativeRuntimeId: 'runtime',
    isRestarting: () => false,
    isUnavailable: () => false,
    isRetiredClient: () => false,
    liveTreeExecutions: () => executions,
    sessionState: () => undefined,
  } as unknown as TurnKiloRuntime;
  const completion = createTurnCompletion({
    route: {
      sessionId: 'workspace_test',
      kiloSessionId: 'ses_test',
      directory: '/workspace/test',
      runtimeKey: '/workspace/test',
    },
    prompts: () => prompts,
    submission: () => Promise.resolve(),
    publication: () => undefined,
    runtime: () => runtime,
    isActive: () => active,
    scheduler: {
      setTimeout(handler, ms) {
        const timer = { handler, ms, cancelled: false };
        timers.push(timer);
        return timer as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout(handle) {
        (handle as unknown as { cancelled: boolean }).cancelled = true;
      },
      setInterval,
      clearInterval,
    },
    quietDrainMs: QUIET_DRAIN_MS,
    attemptId: () => attemptId,
    reserveDelivery() {},
    submitPublication: async () => {},
    interruptAndFinalize(client, nativeRuntimeId) {
      events.push('interrupt');
      interrupts.push({ client, nativeRuntimeId });
    },
    autoCommit: async () => {},
    condense: async () => {},
    observeBranch: async () => undefined,
    observedBranch() {},
    finalizing() {
      finalizations++;
    },
    log: message => diagnostics.push(message),
    diagnostic(event, fields) {
      structured.push({ event, fields });
      options.diagnostic?.(event, fields);
    },
    warn: message => warnings.push(message),
    outcome(status, reason) {
      events.push('outcome');
      outcomes.push({ status, ...(reason ? { reason } : {}) });
      active = false;
    },
    nativeFailure(error) {
      throw error;
    },
  });
  return {
    completion,
    client,
    interrupts,
    outcomes,
    diagnostics,
    structured,
    warnings,
    tokens,
    inventoryReads,
    processStops,
    events,
    finalizations: () => finalizations,
    setExecutions(value: number[] | undefined) {
      executions = value;
    },
    setAttemptId(value: string | undefined) {
      attemptId = value;
    },
    fire(ms: number) {
      const timer = timers.find(timer => timer.ms === ms && !timer.cancelled);
      if (!timer) throw new Error(`Missing ${ms}ms timer`);
      timer.cancelled = true;
      timer.handler();
    },
    inventoryLine() {
      const line = diagnostics.find(message => message.startsWith(INVENTORY_PREFIX));
      if (line === undefined) throw new Error('Missing quiet drain inventory diagnostic');
      return JSON.parse(line.slice(INVENTORY_PREFIX.length)) as Record<string, unknown>;
    },
  };
}

function socketFailure() {
  return new DrainSessionError('transient', 'Kilo v2 drain request failed', {
    cause: Object.assign(new TypeError('socket connection closed'), { code: 'ECONNRESET' }),
  });
}

describe('completed assistant turn drain', () => {
  it('interrupts the native client on quiet expiry without retrying the drain', async () => {
    const h = fixture(() => new Promise(() => undefined));
    h.completion.request('runtime');
    await settle();
    h.fire(QUIET_DRAIN_MS);
    await settle();
    expect(h.interrupts).toEqual([{ client: h.client, nativeRuntimeId: 'runtime' }]);
    expect(h.outcomes).toEqual([{ status: 'failed', reason: 'completion_quiet_drain' }]);
    expect(h.tokens).toHaveLength(1);
    expect(h.finalizations()).toBe(0);
    h.completion.dispose();
  });

  it('logs the bounded background inventory when the quiet drain expires with active work', async () => {
    const shell: BackgroundJob = {
      kind: 'shell',
      id: 'job_shell',
      sessionID: 'ses_test',
      status: 'running',
      title: 'private title',
      command: 'private command',
      shellID: 'shell_1',
      time: { started: 1 },
    };
    const subagent: BackgroundJob = {
      kind: 'subagent',
      id: 'job_subagent',
      sessionID: 'ses_test',
      status: 'running',
      agent: 'code',
      description: 'private description',
      childSessionID: 'ses_child',
      time: { started: 2 },
    };
    const h = fixture(
      () => new Promise(() => undefined),
      async () =>
        inventory({
          jobs: [shell, subagent],
          sessions: [{ id: 'ses_test' }, { id: 'ses_child', parentID: 'ses_test' }],
          waits: [{ sessionID: 'ses_child', kind: 'question' }],
        })
    );
    h.completion.request('runtime');
    await settle();
    h.fire(QUIET_DRAIN_MS);
    await settle();
    expect(h.inventoryLine()).toMatchObject({
      sessionId: 'workspace_test',
      kiloSessionId: 'ses_test',
      messageId: 'm1',
      attemptId: '11111111-1111-4111-8111-111111111111',
      status: 'ok',
      observation: 'best_effort',
      runningJobs: 2,
      shellJobs: 1,
      subagentJobs: 1,
      sessionsInTree: 2,
      waits: 1,
      atLimit: false,
    });
    const line = h.diagnostics.find(message => message.startsWith(INVENTORY_PREFIX));
    expect(line).not.toContain('private command');
    expect(line).not.toContain('private title');
    expect(line).not.toContain('private description');
    // The uploaded record carries the same bounded fields and nothing else.
    expect(h.structured).toEqual([
      {
        event: 'session.execution',
        fields: {
          phase: 'background_inventory',
          sessionId: 'workspace_test',
          kiloSessionId: 'ses_test',
          messageId: 'm1',
          attemptId: '11111111-1111-4111-8111-111111111111',
          status: 'ok',
          observation: 'best_effort',
          runningJobs: 2,
          shellJobs: 1,
          subagentJobs: 1,
          sessionsInTree: 2,
          waits: 1,
          atLimit: false,
        },
      },
    ]);
    expect(h.events).toEqual(['read', 'interrupt', 'outcome']);
    expect(h.interrupts).toEqual([{ client: h.client, nativeRuntimeId: 'runtime' }]);
    expect(h.processStops).toEqual([]);
    expect(h.outcomes).toEqual([{ status: 'failed', reason: 'completion_quiet_drain' }]);
    h.completion.dispose();
  });

  it('uploads the inventory as one control-log batch record', async () => {
    const shell: BackgroundJob = {
      kind: 'shell',
      id: 'job_shell',
      sessionID: 'ses_test',
      status: 'running',
      title: 'private title',
      command: 'private command',
      shellID: 'shell_1',
      time: { started: 1 },
    };
    const bodies: string[] = [];
    const diagnostics = createControlDiagnostics({
      uploadUrl: 'https://control.example/sandbox-logs/a/b/c',
      uploadGrant: 'grant',
      fetch: (_url, init) => {
        bodies.push(typeof init.body === 'string' ? init.body : '');
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
    const h = fixture(
      () => new Promise(() => undefined),
      async () => inventory({ jobs: [shell] }),
      { diagnostic: diagnostics.onDiagnostic }
    );
    h.completion.request('runtime');
    await settle();
    h.fire(QUIET_DRAIN_MS);
    await settle();
    await diagnostics.flush();
    expect(bodies).toHaveLength(1);
    const batch = JSON.parse(bodies[0] ?? '{}') as {
      records: Array<{ event: string; fields: Record<string, unknown> }>;
    };
    expect(batch.records).toHaveLength(1);
    expect(batch.records[0]?.event).toBe('session.execution');
    expect(batch.records[0]?.fields).toEqual({
      phase: 'background_inventory',
      sessionId: 'workspace_test',
      kiloSessionId: 'ses_test',
      messageId: 'm1',
      attemptId: '11111111-1111-4111-8111-111111111111',
      status: 'ok',
      observation: 'best_effort',
      runningJobs: 1,
      shellJobs: 1,
      subagentJobs: 0,
      sessionsInTree: 1,
      waits: 0,
      atLimit: false,
    });
    const body = bodies[0] ?? '';
    expect(body).not.toContain('private title');
    expect(body).not.toContain('private command');
    h.completion.dispose();
  });

  it('emits an unavailable inventory record without a background reader', async () => {
    const h = fixture(() => new Promise(() => undefined), undefined, { reads: false });
    h.completion.request('runtime');
    await settle();
    h.fire(QUIET_DRAIN_MS);
    await settle();
    expect(h.structured).toEqual([
      {
        event: 'session.execution',
        fields: {
          phase: 'background_inventory',
          sessionId: 'workspace_test',
          kiloSessionId: 'ses_test',
          messageId: 'm1',
          attemptId: '11111111-1111-4111-8111-111111111111',
          status: 'unavailable',
        },
      },
    ]);
    expect(h.outcomes).toEqual([{ status: 'failed', reason: 'completion_quiet_drain' }]);
    h.completion.dispose();
  });

  it('emits an error inventory record without exception text', async () => {
    const sensitive = 'Unexpected token at position 3: "private prompt text"';
    const h = fixture(
      () => new Promise(() => undefined),
      async () => {
        throw new Error(sensitive);
      }
    );
    h.completion.request('runtime');
    await settle();
    h.fire(QUIET_DRAIN_MS);
    await settle();
    expect(h.structured).toEqual([
      {
        event: 'session.execution',
        fields: {
          phase: 'background_inventory',
          sessionId: 'workspace_test',
          kiloSessionId: 'ses_test',
          messageId: 'm1',
          attemptId: '11111111-1111-4111-8111-111111111111',
          status: 'error',
          errorKind: 'rejected',
        },
      },
    ]);
    expect(JSON.stringify(h.structured)).not.toContain('Unexpected token');
    expect(JSON.stringify(h.structured)).not.toContain('private prompt text');
    h.completion.dispose();
  });

  it('emits a timeout inventory record when the read exceeds its bound', async () => {
    const h = fixture(
      () => new Promise(() => undefined),
      async () => new Promise<BackgroundActivityInventory>(() => undefined)
    );
    h.completion.request('runtime');
    await settle();
    h.fire(QUIET_DRAIN_MS);
    await settle();
    h.fire(QUIET_DRAIN_INVENTORY_TIMEOUT_MS);
    await settle();
    expect(h.structured).toEqual([
      {
        event: 'session.execution',
        fields: {
          phase: 'background_inventory',
          sessionId: 'workspace_test',
          kiloSessionId: 'ses_test',
          messageId: 'm1',
          attemptId: '11111111-1111-4111-8111-111111111111',
          status: 'timeout',
        },
      },
    ]);
    h.completion.dispose();
  });

  it('reads the attempt id when the observation line is written', async () => {
    const gate = Promise.withResolvers<BackgroundActivityInventory>();
    const h = fixture(
      () => new Promise(() => undefined),
      () => gate.promise
    );
    h.completion.request('runtime');
    await settle();
    h.fire(QUIET_DRAIN_MS);
    await settle();
    expect(h.diagnostics.some(message => message.startsWith(INVENTORY_PREFIX))).toBe(false);
    // A same-binding re-registration can replace the attempt while the turn lives.
    h.setAttemptId('22222222-2222-4222-8222-222222222222');
    gate.resolve(inventory());
    await settle();
    expect(h.inventoryLine()).toMatchObject({ attemptId: '22222222-2222-4222-8222-222222222222' });
    h.completion.dispose();
  });

  it('logs zero background counts when the quiet drain expires with no work', async () => {
    const h = fixture(() => new Promise(() => undefined));
    h.completion.request('runtime');
    await settle();
    h.fire(QUIET_DRAIN_MS);
    await settle();
    expect(h.inventoryLine()).toMatchObject({
      status: 'ok',
      observation: 'best_effort',
      runningJobs: 0,
      shellJobs: 0,
      subagentJobs: 0,
      sessionsInTree: 1,
      waits: 0,
      atLimit: false,
    });
    expect(h.interrupts).toHaveLength(1);
    expect(h.outcomes).toEqual([{ status: 'failed', reason: 'completion_quiet_drain' }]);
    h.completion.dispose();
  });

  it('does not read or log the inventory when the drain completes normally', async () => {
    const h = fixture(async () => true);
    h.completion.request('runtime');
    await settle();
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    expect(h.inventoryReads).toHaveLength(0);
    expect(
      h.diagnostics.some(message => message.includes('quiet drain background inventory'))
    ).toBe(false);
    h.completion.dispose();
  });

  it('fails open without copying exception text when the inventory read rejects', async () => {
    const sensitive = 'Unexpected token in JSON at position 3: "user-1 secret prompt text"';
    const h = fixture(
      () => new Promise(() => undefined),
      async () => {
        throw new Error(sensitive);
      }
    );
    h.completion.request('runtime');
    await settle();
    h.fire(QUIET_DRAIN_MS);
    await settle();
    const line = h.inventoryLine();
    expect(line).toMatchObject({ status: 'error', errorKind: 'rejected' });
    const text = JSON.stringify(line);
    expect(text).not.toContain('Unexpected token');
    expect(text).not.toContain('secret prompt text');
    expect(text).not.toContain('user-1');
    expect(h.interrupts).toHaveLength(1);
    expect(h.outcomes).toEqual([{ status: 'failed', reason: 'completion_quiet_drain' }]);
    h.completion.dispose();
  });

  it('settles before a pending observation resolves and labels a capped inventory', async () => {
    const h = fixture(
      () => new Promise(() => undefined),
      async () =>
        new Promise<BackgroundActivityInventory>(resolve => {
          // Resolve only after the settlement assertions below.
          setTimeout(
            () =>
              resolve(
                inventory({
                  sessions: Array.from(
                    { length: BACKGROUND_ACTIVITY_INVENTORY_LIMIT },
                    (_, index) => ({ id: `ses_child_${index}` })
                  ),
                })
              ),
            0
          );
        })
    );
    h.completion.request('runtime');
    await settle();
    h.fire(QUIET_DRAIN_MS);
    await settle();
    expect(h.interrupts).toHaveLength(1);
    expect(h.outcomes).toEqual([{ status: 'failed', reason: 'completion_quiet_drain' }]);
    expect(h.diagnostics.some(message => message.startsWith(INVENTORY_PREFIX))).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    await settle();
    expect(h.inventoryLine()).toMatchObject({
      status: 'ok',
      observation: 'best_effort',
      sessionsInTree: BACKGROUND_ACTIVITY_INVENTORY_LIMIT,
      atLimit: true,
    });
    h.completion.dispose();
  });

  it('fails open when the inventory read exceeds its bound', async () => {
    const h = fixture(
      () => new Promise(() => undefined),
      async () => new Promise<BackgroundActivityInventory>(() => undefined)
    );
    h.completion.request('runtime');
    await settle();
    h.fire(QUIET_DRAIN_MS);
    await settle();
    expect(h.interrupts).toHaveLength(1);
    expect(h.outcomes).toEqual([{ status: 'failed', reason: 'completion_quiet_drain' }]);
    expect(h.diagnostics.some(message => message.startsWith(INVENTORY_PREFIX))).toBe(false);
    h.fire(QUIET_DRAIN_INVENTORY_TIMEOUT_MS);
    await settle();
    expect(h.inventoryLine()).toMatchObject({ status: 'timeout' });
    expect(h.inventoryReads[0].aborted).toBe(true);
    expect(h.interrupts).toHaveLength(1);
    expect(h.outcomes).toEqual([{ status: 'failed', reason: 'completion_quiet_drain' }]);
    h.completion.dispose();
  });

  it('diagnoses a transient socket failure and completes only after a fresh paired retry', async () => {
    let attempts = 0;
    const h = fixture(async () => {
      if (++attempts === 1) throw socketFailure();
      return true;
    });
    h.completion.request('runtime');
    await settle();
    expect(h.outcomes).toEqual([]);
    expect(h.finalizations()).toBe(0);
    expect(h.diagnostics).toHaveLength(1);
    expect(h.diagnostics[0]).toContain('ECONNRESET');
    expect(h.diagnostics[0]).toContain('socket connection closed');
    expect(h.diagnostics[0]).toContain('"attempt":1');
    expect(h.diagnostics[0]).toContain('"elapsedMs":');
    h.fire(1_000);
    await settle();
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    expect(h.finalizations()).toBe(1);
    expect(new Set(h.tokens).size).toBe(2);
    expect(h.warnings).toEqual([]);
    h.completion.dispose();
  });

  it('never labels an answered turn no_outcome after exhausting socket retries', async () => {
    const h = fixture(async () => {
      throw socketFailure();
    });
    h.completion.request('runtime');
    await settle();
    h.fire(1_000);
    await settle();
    expect(h.outcomes).toEqual([]);
    h.fire(2_000);
    await settle();
    expect(h.outcomes).toEqual([{ status: 'failed', reason: 'completion_unconfirmed' }]);
    expect(h.outcomes.some(outcome => outcome.reason === 'no_outcome')).toBe(false);
    expect(h.diagnostics).toHaveLength(3);
    for (const [index, line] of h.diagnostics.entries()) {
      expect(line).toContain(`"attempt":${index + 1}`);
      expect(line).toContain('"elapsedMs":');
      expect(line).toContain('ECONNRESET');
      expect(line).toContain('socket connection closed');
    }
    expect(h.finalizations()).toBe(0);
    expect(h.tokens).toHaveLength(3);
    expect(h.warnings).toHaveLength(1);
    expect(h.interrupts).toEqual([]);
    h.completion.dispose();
  });

  it('does not relabel an observed completed reply no_outcome when a child ends during a feed gap', async () => {
    const h = fixture(() => new Promise(() => {}));
    h.setExecutions([1]);
    h.completion.request('runtime');
    await settle();
    h.completion.onFeedInterrupted('runtime');
    h.setExecutions([]);
    h.completion.refresh();
    await settle();
    expect(h.outcomes).toEqual([{ status: 'failed', reason: 'completion_unconfirmed' }]);
    expect(h.warnings[0]).toContain('completion history is incomplete');
    h.completion.dispose();
  });
});
