import { describe, expect, it } from 'bun:test';
import {
  BACKGROUND_ACTIVITY_INVENTORY_LIMIT,
  type BackgroundActivityInventory,
  type BackgroundJob,
} from '../../../src/shared/background-activity.js';
import type { ControlDiagnosticReporter } from '../../../src/shared/control-diagnostics.js';
import { DEFAULT_CONDENSE_TIMEOUT_MS } from '../condense-on-complete.js';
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
  options: {
    reads?: boolean;
    diagnostic?: ControlDiagnosticReporter;
    prompts?: PendingPrompt[];
    autoCommit?: (
      client: Harness,
      signal: AbortSignal,
      beforeCommit?: (signal: AbortSignal) => Promise<boolean>,
      branchAccepted?: Promise<boolean>
    ) => Promise<void>;
    condense?: (client: Harness, signal: AbortSignal) => Promise<void>;
    observeBranch?: () => Promise<{ branch: string; repoFullName?: string } | undefined>;
    finalizing?: () => void;
    retiredClient?: () => boolean;
  } = {}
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
  const observedBranches: Array<{ branch: string; repoFullName?: string } | undefined> = [];
  let active = true;
  let finalizations = 0;
  let executions: number[] | undefined = [];
  let liveTreeScans = 0;
  let liveTreePresenceChecks = 0;
  let attemptId: string | undefined = '11111111-1111-4111-8111-111111111111';
  const tokens: string[] = [];
  const prompts =
    options.prompts ??
    ([{ dispatched: true, payload: { messageId: 'm1' } }] as unknown as PendingPrompt[]);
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
    isRetiredClient: () => options.retiredClient?.() === true,
    hasLiveTreeExecutions: () => {
      liveTreePresenceChecks += 1;
      return executions === undefined ? undefined : executions.length > 0;
    },
    liveTreeExecutions: () => {
      liveTreeScans += 1;
      return executions;
    },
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
    autoCommit: options.autoCommit ?? (async () => {}),
    condense: options.condense ?? (async () => {}),
    observeBranch: options.observeBranch ?? (async () => undefined),
    observedBranch(branch) {
      observedBranches.push(branch);
    },
    finalizing() {
      finalizations++;
      options.finalizing?.();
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
    observedBranches,
    timers,
    finalizations: () => finalizations,
    liveTreeScans: () => liveTreeScans,
    liveTreePresenceChecks: () => liveTreePresenceChecks,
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

  it('overlaps branch observation with auto-commit preparation and starts condense after acceptance', async () => {
    const branchGate = Promise.withResolvers<void>();
    const commitGate = Promise.withResolvers<void>();
    const condenseGate = Promise.withResolvers<void>();
    const started: string[] = [];
    const h = fixture(async () => true, undefined, {
      prompts: [
        {
          dispatched: true,
          payload: {
            messageId: 'm1',
            finalization: { autoCommit: true, condenseOnComplete: true },
          },
        },
      ] as unknown as PendingPrompt[],
      observeBranch: async () => {
        started.push('branch');
        await branchGate.promise;
        return { branch: 'feature/concurrent' };
      },
      autoCommit: async (_client, signal, beforeCommit) => {
        started.push('prepare');
        if (!(await beforeCommit!(signal))) return;
        started.push('commit');
        await commitGate.promise;
      },
      condense: async () => {
        started.push('condense');
        await condenseGate.promise;
      },
    });
    h.completion.request('runtime');
    await settle();
    expect(started).toEqual(['branch', 'prepare']);
    expect(h.outcomes).toEqual([]);
    branchGate.resolve();
    await settle();
    expect(started).toHaveLength(4);
    expect(started).toContain('commit');
    expect(started).toContain('condense');
    commitGate.resolve();
    await settle();
    expect(h.observedBranches).toEqual([]);
    expect(h.outcomes).toEqual([]);
    condenseGate.resolve();
    await settle();
    expect(h.observedBranches).toEqual([{ branch: 'feature/concurrent' }]);
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    h.completion.dispose();
  });

  it('starts a condense-only turn only after branch observation accepts it', async () => {
    const branchGate = Promise.withResolvers<void>();
    const condenseGate = Promise.withResolvers<void>();
    const started: string[] = [];
    const h = fixture(async () => true, undefined, {
      prompts: [
        {
          dispatched: true,
          payload: { messageId: 'm1', finalization: { condenseOnComplete: true } },
        },
      ] as unknown as PendingPrompt[],
      observeBranch: async () => {
        started.push('branch');
        await branchGate.promise;
        return { branch: 'feature/condense-only' };
      },
      condense: async () => {
        started.push('condense');
        await condenseGate.promise;
      },
    });
    h.completion.request('runtime');
    await settle();
    expect(started).toEqual(['branch']);
    expect(h.timers.filter(timer => timer.ms === DEFAULT_CONDENSE_TIMEOUT_MS)).toEqual([]);
    branchGate.resolve();
    await settle();
    expect(started).toEqual(['branch', 'condense']);
    expect(h.observedBranches).toEqual([]);
    expect(h.outcomes).toEqual([]);
    condenseGate.resolve();
    await settle();
    expect(h.observedBranches).toEqual([{ branch: 'feature/condense-only' }]);
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    h.completion.dispose();
  });

  it('closes condense work and its timeout when condense settles', async () => {
    const branchGate = Promise.withResolvers<void>();
    const condenseGate = Promise.withResolvers<void>();
    let condenseSignal: AbortSignal | undefined;
    const h = fixture(async () => true, undefined, {
      prompts: [
        {
          dispatched: true,
          payload: { messageId: 'm1', finalization: { condenseOnComplete: true } },
        },
      ] as unknown as PendingPrompt[],
      observeBranch: async () => {
        await branchGate.promise;
        return { branch: 'feature/condense-first' };
      },
      condense: async (_client, signal) => {
        condenseSignal = signal;
        await condenseGate.promise;
      },
    });
    h.completion.request('runtime');
    await settle();
    expect(condenseSignal).toBeUndefined();
    expect(h.completion.hasPendingWork()).toBe(false);

    branchGate.resolve();
    await settle();
    expect(condenseSignal).toBeDefined();
    expect(h.completion.hasPendingWork()).toBe(true);
    expect(
      h.timers.filter(timer => timer.ms === DEFAULT_CONDENSE_TIMEOUT_MS && !timer.cancelled)
    ).toHaveLength(1);

    condenseGate.resolve();
    await settle();
    expect(condenseSignal?.aborted).toBe(false);
    expect(h.completion.hasPendingWork()).toBe(false);
    expect(
      h.timers.filter(timer => timer.ms === DEFAULT_CONDENSE_TIMEOUT_MS && !timer.cancelled)
    ).toEqual([]);
    expect(h.warnings).toEqual([]);
    expect(h.observedBranches).toEqual([{ branch: 'feature/condense-first' }]);
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    h.completion.dispose();
  });

  it('discards prepared auto-commit and the stale branch after a follow-up invalidates it', async () => {
    const branchGate = Promise.withResolvers<void>();
    const started: string[] = [];
    const prompts: PendingPrompt[] = [
      {
        dispatched: true,
        payload: { messageId: 'm1', finalization: { autoCommit: true } },
      },
    ] as unknown as PendingPrompt[];
    const h = fixture(async () => true, undefined, {
      prompts,
      observeBranch: async () => {
        await branchGate.promise;
        return { branch: 'feature/stale' };
      },
      autoCommit: async (_client, signal, beforeCommit) => {
        started.push('prepare');
        if (await beforeCommit!(signal)) started.push('commit');
      },
    });
    h.completion.request('runtime');
    await settle();
    expect(started).toEqual(['prepare']);
    h.completion.invalidate();
    prompts.push({ dispatched: true, payload: { messageId: 'm2' } } as unknown as PendingPrompt);
    branchGate.resolve();
    await settle();
    expect(started).toEqual(['prepare']);
    expect(h.observedBranches).toEqual([]);
    expect(h.outcomes).toEqual([]);
    expect(h.warnings).toEqual([]);
    h.completion.dispose();
  });

  it('joins a gated auto-commit preparation before a queued follow-up finalizes after branch rejection', async () => {
    const branchGate = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const prompts: PendingPrompt[] = [
      {
        dispatched: true,
        payload: { messageId: 'm1', finalization: { autoCommit: true } },
      },
    ] as unknown as PendingPrompt[];
    let reads = 0;
    let autoCommits = 0;
    const started: string[] = [];
    const h = fixture(async () => true, undefined, {
      prompts,
      observeBranch: async () => {
        reads += 1;
        if (reads === 1) return branchGate.promise.then(branch => ({ branch }));
        return { branch: 'feature/follow-up' };
      },
      autoCommit: async (_client, signal, beforeCommit) => {
        autoCommits += 1;
        if (autoCommits > 1) {
          await beforeCommit?.(signal);
          return;
        }
        started.push('prepare');
        try {
          await beforeCommit!(signal);
        } catch {
          // Preparation is cancelled when the branch read rejects.
        }
        await release.promise;
        started.push('settled');
      },
    });
    h.completion.request('runtime');
    await settle();
    expect(started).toEqual(['prepare']);

    prompts.push({ dispatched: true, payload: { messageId: 'm2' } } as unknown as PendingPrompt);
    h.completion.request('runtime');
    branchGate.reject(new Error('branch read failed'));
    await settle();
    expect(h.finalizations()).toBe(1);
    expect(started).toEqual(['prepare']);

    release.resolve();
    await settle();
    expect(h.finalizations()).toBe(2);
    expect(started).toEqual(['prepare', 'settled']);
    expect(h.observedBranches).toEqual([{ branch: 'feature/follow-up' }]);
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    h.completion.dispose();
  });

  it('isolates an auto-commit failure from condense and the completed outcome', async () => {
    const condenseGate = Promise.withResolvers<void>();
    const h = fixture(async () => true, undefined, {
      prompts: [
        {
          dispatched: true,
          payload: {
            messageId: 'm1',
            finalization: { autoCommit: true, condenseOnComplete: true },
          },
        },
      ] as unknown as PendingPrompt[],
      autoCommit: async () => {
        throw new Error('auto-commit failed');
      },
      condense: async () => {
        await condenseGate.promise;
      },
    });
    h.completion.request('runtime');
    await settle();
    expect(h.warnings).toEqual(['auto-commit failed']);
    expect(h.outcomes).toEqual([]);
    condenseGate.resolve();
    await settle();
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    h.completion.dispose();
  });

  it('aborts timed-out auto-commit preparation after condense started concurrently', async () => {
    const signals: AbortSignal[] = [];
    let condenses = 0;
    const h = fixture(async () => true, undefined, {
      prompts: [
        {
          dispatched: true,
          payload: {
            messageId: 'm1',
            finalization: { autoCommit: true, condenseOnComplete: true },
          },
        },
      ] as unknown as PendingPrompt[],
      autoCommit: async (_client, signal) => {
        signals.push(signal);
        return new Promise(() => undefined);
      },
      condense: async () => {
        condenses += 1;
      },
    });
    h.completion.request('runtime');
    await settle();
    expect(signals).toHaveLength(1);
    expect(condenses).toBe(1);
    h.fire(DEFAULT_CONDENSE_TIMEOUT_MS);
    await settle();
    expect(signals[0]?.aborted).toBe(true);
    expect(h.warnings).toEqual(['finalization timed out']);
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    h.completion.dispose();
  });

  it('observes the branch without optional steps when the client is retired', async () => {
    let commits = 0;
    let condenses = 0;
    let retired = false;
    const h = fixture(async () => true, undefined, {
      retiredClient: () => retired,
      finalizing: () => {
        retired = true;
      },
      prompts: [
        {
          dispatched: true,
          payload: {
            messageId: 'm1',
            finalization: { autoCommit: true, condenseOnComplete: true },
          },
        },
      ] as unknown as PendingPrompt[],
      observeBranch: async () => ({ branch: 'feature/retired' }),
      autoCommit: async () => {
        commits += 1;
      },
      condense: async () => {
        condenses += 1;
      },
    });
    h.completion.request('runtime');
    await settle();
    expect(h.observedBranches).toEqual([{ branch: 'feature/retired' }]);
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    expect(commits).toBe(0);
    expect(condenses).toBe(0);
    expect(h.timers.filter(timer => timer.ms === DEFAULT_CONDENSE_TIMEOUT_MS)).toEqual([]);
    h.completion.dispose();
  });

  it('aborts auto-commit preparation without starting condense when the client retires during branch observation', async () => {
    const branchGate = Promise.withResolvers<void>();
    let retired = false;
    let commits = 0;
    let condenseSignal: AbortSignal | undefined;
    let commitSignal: AbortSignal | undefined;
    const h = fixture(async () => true, undefined, {
      retiredClient: () => retired,
      prompts: [
        {
          dispatched: true,
          payload: {
            messageId: 'm1',
            finalization: { autoCommit: true, condenseOnComplete: true },
          },
        },
      ] as unknown as PendingPrompt[],
      observeBranch: async () => {
        await branchGate.promise;
        return { branch: 'feature/retired-during-read' };
      },
      autoCommit: async (_client, signal, beforeCommit) => {
        commitSignal = signal;
        if (await beforeCommit!(signal)) commits += 1;
      },
      condense: async (_client, signal) => {
        condenseSignal = signal;
      },
    });
    h.completion.request('runtime');
    await settle();
    expect(condenseSignal).toBeUndefined();
    retired = true;
    branchGate.resolve();
    await settle();
    expect(commitSignal?.aborted).toBe(true);
    expect(condenseSignal).toBeUndefined();
    expect(commits).toBe(0);
    expect(h.observedBranches).toEqual([{ branch: 'feature/retired-during-read' }]);
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    h.completion.dispose();
  });

  it('rechecks client ownership when auto-commit preparation retires the client', async () => {
    const branchGate = Promise.withResolvers<void>();
    let retired = false;
    let commits = 0;
    let condenseSignal: AbortSignal | undefined;
    const h = fixture(async () => true, undefined, {
      retiredClient: () => retired,
      prompts: [
        {
          dispatched: true,
          payload: {
            messageId: 'm1',
            finalization: { autoCommit: true, condenseOnComplete: true },
          },
        },
      ] as unknown as PendingPrompt[],
      observeBranch: async () => {
        await branchGate.promise;
        return { branch: 'feature/retired-during-commit' };
      },
      autoCommit: async (_client, signal, beforeCommit) => {
        retired = true;
        if (await beforeCommit!(signal)) commits += 1;
      },
      condense: async (_client, signal) => {
        condenseSignal = signal;
      },
    });
    h.completion.request('runtime');
    await settle();
    branchGate.resolve();
    await settle();
    expect(commits).toBe(0);
    expect(condenseSignal).toBeUndefined();
    expect(h.observedBranches).toEqual([{ branch: 'feature/retired-during-commit' }]);
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    h.completion.dispose();
  });

  it('withdraws commit authorization when the client retires after branch acceptance', async () => {
    const branchGate = Promise.withResolvers<void>();
    const preparationGate = Promise.withResolvers<void>();
    let retired = false;
    let commits = 0;
    const h = fixture(async () => true, undefined, {
      retiredClient: () => retired,
      prompts: [
        {
          dispatched: true,
          payload: { messageId: 'm1', finalization: { autoCommit: true } },
        },
      ] as unknown as PendingPrompt[],
      observeBranch: async () => {
        await branchGate.promise;
        return { branch: 'feature/accepted' };
      },
      autoCommit: async (_client, signal, beforeCommit) => {
        await preparationGate.promise;
        if (await beforeCommit!(signal)) commits += 1;
      },
    });
    h.completion.request('runtime');
    await settle();
    branchGate.resolve();
    await settle();
    expect(h.observedBranches).toEqual([]);
    retired = true;
    preparationGate.resolve();
    await settle();
    expect(commits).toBe(0);
    expect(h.observedBranches).toEqual([{ branch: 'feature/accepted' }]);
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    h.completion.dispose();
  });

  it('withdraws commit authorization when a follow-up invalidates after branch acceptance', async () => {
    const branchGate = Promise.withResolvers<void>();
    const preparationGate = Promise.withResolvers<void>();
    let commits = 0;
    const h = fixture(async () => true, undefined, {
      prompts: [
        {
          dispatched: true,
          payload: { messageId: 'm1', finalization: { autoCommit: true } },
        },
      ] as unknown as PendingPrompt[],
      observeBranch: async () => {
        await branchGate.promise;
        return { branch: 'feature/accepted' };
      },
      autoCommit: async (_client, signal, beforeCommit) => {
        await preparationGate.promise;
        try {
          if (await beforeCommit!(signal)) commits += 1;
        } catch {
          // The stale preparation is cancelled at authorization.
        }
      },
    });
    h.completion.request('runtime');
    await settle();
    branchGate.resolve();
    await settle();
    h.completion.invalidate();
    preparationGate.resolve();
    await settle();
    expect(commits).toBe(0);
    expect(h.observedBranches).toEqual([]);
    expect(h.outcomes).toEqual([]);
    expect(h.warnings).toEqual([]);
    h.completion.dispose();
  });

  it('aborts in-flight preparation immediately when a follow-up invalidates completion', async () => {
    const branchGate = Promise.withResolvers<void>();
    let preparationSignal: AbortSignal | undefined;
    const h = fixture(async () => true, undefined, {
      prompts: [
        {
          dispatched: true,
          payload: { messageId: 'm1', finalization: { autoCommit: true } },
        },
      ] as unknown as PendingPrompt[],
      observeBranch: async () => {
        await branchGate.promise;
        return { branch: 'feature/stale' };
      },
      autoCommit: async (_client, signal, beforeCommit) => {
        preparationSignal = signal;
        try {
          await beforeCommit!(signal);
        } catch {
          // The invalidation cancels preparation before the branch read settles.
        }
      },
    });
    h.completion.request('runtime');
    await settle();
    expect(preparationSignal?.aborted).toBe(false);
    h.completion.invalidate();
    await settle();
    expect(preparationSignal?.aborted).toBe(true);
    branchGate.resolve();
    await settle();
    expect(h.warnings).toEqual([]);
    expect(h.outcomes).toEqual([]);
    h.completion.dispose();
  });

  it('unwinds a discarded auto-commit bounded by the shared timeout', async () => {
    const branchGate = Promise.withResolvers<void>();
    const prompts: PendingPrompt[] = [
      {
        dispatched: true,
        payload: { messageId: 'm1', finalization: { autoCommit: true } },
      },
    ] as unknown as PendingPrompt[];
    let autoCommits = 0;
    const h = fixture(async () => true, undefined, {
      prompts,
      observeBranch: async () => {
        if (prompts.length === 1) {
          await branchGate.promise;
          return { branch: 'feature/stale' };
        }
        return { branch: 'feature/follow-up' };
      },
      autoCommit: async (_client, signal, beforeCommit) => {
        autoCommits += 1;
        if (autoCommits > 1) {
          await beforeCommit?.(signal);
          return;
        }
        try {
          await beforeCommit!(signal);
        } catch {
          // Discarded preparation then hangs until the shared timeout bounds it.
        }
        return new Promise<void>(() => undefined);
      },
    });
    h.completion.request('runtime');
    await settle();
    prompts.push({ dispatched: true, payload: { messageId: 'm2' } } as unknown as PendingPrompt);
    h.completion.request('runtime');
    branchGate.resolve();
    await settle();
    expect(h.finalizations()).toBe(1);
    expect(h.outcomes).toEqual([]);
    h.fire(DEFAULT_CONDENSE_TIMEOUT_MS);
    await settle();
    expect(h.warnings).toEqual([]);
    expect(h.observedBranches).toEqual([{ branch: 'feature/follow-up' }]);
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    expect(h.timers.every(timer => timer.cancelled)).toBe(true);
    h.completion.dispose();
  });

  it('aborts both optional steps and warns once when their shared timeout expires', async () => {
    const autoSignal = Promise.withResolvers<AbortSignal>();
    const condenseSignal = Promise.withResolvers<AbortSignal>();
    const h = fixture(async () => true, undefined, {
      prompts: [
        {
          dispatched: true,
          payload: {
            messageId: 'm1',
            finalization: { autoCommit: true, condenseOnComplete: true },
          },
        },
      ] as unknown as PendingPrompt[],
      autoCommit: async (_client, signal, beforeCommit) => {
        autoSignal.resolve(signal);
        if (!(await beforeCommit!(signal))) return;
        return new Promise<void>(() => undefined);
      },
      condense: async (_client, signal) => {
        condenseSignal.resolve(signal);
        return new Promise<void>(() => undefined);
      },
    });
    h.completion.request('runtime');
    await settle();
    expect(h.timers.filter(timer => timer.ms === DEFAULT_CONDENSE_TIMEOUT_MS)).toHaveLength(1);
    h.fire(DEFAULT_CONDENSE_TIMEOUT_MS);
    await settle();
    expect((await autoSignal.promise).aborted).toBe(true);
    expect((await condenseSignal.promise).aborted).toBe(true);
    expect(h.warnings).toEqual(['finalization timed out']);
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    h.completion.dispose();
  });

  it('does not start condense or warn when invalidated before branch observation settles', async () => {
    const branchGate = Promise.withResolvers<void>();
    let condenseSignal: AbortSignal | undefined;
    const h = fixture(async () => true, undefined, {
      prompts: [
        {
          dispatched: true,
          payload: { messageId: 'm1', finalization: { condenseOnComplete: true } },
        },
      ] as unknown as PendingPrompt[],
      observeBranch: async () => {
        await branchGate.promise;
        return { branch: 'feature/stale' };
      },
      condense: async (_client, signal) => {
        condenseSignal = signal;
        return new Promise<void>(() => undefined);
      },
    });
    h.completion.request('runtime');
    await settle();
    expect(condenseSignal).toBeUndefined();

    h.completion.invalidate();
    await settle();
    expect(condenseSignal).toBeUndefined();
    expect(h.timers.filter(timer => timer.ms === DEFAULT_CONDENSE_TIMEOUT_MS)).toEqual([]);

    branchGate.resolve();
    await settle();
    expect(h.warnings).toEqual([]);
    expect(h.observedBranches).toEqual([]);
    expect(h.outcomes).toEqual([]);
    h.completion.dispose();
  });

  it('rejects the branch gate when timeout expires before branch observation settles', async () => {
    const branchGate = Promise.withResolvers<void>();
    let branchAcceptedOutcome: boolean | undefined;
    let commits = 0;
    const h = fixture(async () => true, undefined, {
      prompts: [
        {
          dispatched: true,
          payload: { messageId: 'm1', finalization: { autoCommit: true } },
        },
      ] as unknown as PendingPrompt[],
      observeBranch: async () => {
        await branchGate.promise;
        return { branch: 'feature/slow-branch' };
      },
      autoCommit: async (_client, signal, beforeCommit, branchAccepted) => {
        void branchAccepted?.then(accepted => {
          branchAcceptedOutcome = accepted;
        });
        try {
          if (await beforeCommit!(signal)) commits += 1;
        } catch {
          // Preparation aborted by the shared timeout.
        }
      },
    });
    h.completion.request('runtime');
    await settle();
    expect(branchAcceptedOutcome).toBeUndefined();

    h.fire(DEFAULT_CONDENSE_TIMEOUT_MS);
    await settle();
    expect(branchAcceptedOutcome).toBe(false);
    expect(h.warnings).toEqual(['finalization timed out']);
    expect(h.outcomes).toEqual([]);

    branchGate.resolve();
    await settle();
    expect(branchAcceptedOutcome).toBe(false);
    expect(commits).toBe(0);
    expect(h.observedBranches).toEqual([{ branch: 'feature/slow-branch' }]);
    expect(h.outcomes).toEqual([{ status: 'completed' }]);
    h.completion.dispose();
  });

  it('keeps authorized roots and condense running when a later root loses authorization after branch acceptance', async () => {
    const branchGate = Promise.withResolvers<void>();
    const root1Commit = Promise.withResolvers<void>();
    const root2Prepare = Promise.withResolvers<void>();
    const condenseGate = Promise.withResolvers<void>();
    let sharedSignal: AbortSignal | undefined;
    let condenseSignal: AbortSignal | undefined;
    const rootResults: string[] = [];
    const h = fixture(async () => true, undefined, {
      prompts: [
        {
          dispatched: true,
          payload: {
            messageId: 'm1',
            finalization: { autoCommit: true, condenseOnComplete: true },
          },
        },
      ] as unknown as PendingPrompt[],
      observeBranch: async () => {
        await branchGate.promise;
        return { branch: 'feature/multi-root' };
      },
      autoCommit: async (_client, signal, beforeCommit) => {
        sharedSignal = signal;
        await Promise.all([
          (async () => {
            if (!(await beforeCommit!(signal))) {
              rootResults.push('root1-skipped');
              return;
            }
            await root1Commit.promise;
            rootResults.push(signal.aborted ? 'root1-aborted' : 'root1-committed');
          })(),
          (async () => {
            await root2Prepare.promise;
            if (!(await beforeCommit!(signal))) {
              rootResults.push('root2-skipped');
              return;
            }
            rootResults.push('root2-committed');
          })(),
        ]);
      },
      condense: async (_client, signal) => {
        condenseSignal = signal;
        await condenseGate.promise;
      },
    });
    h.completion.request('runtime');
    await settle();
    branchGate.resolve();
    await settle();

    h.completion.invalidate();
    root2Prepare.resolve();
    await settle();
    expect(rootResults).toEqual(['root2-skipped']);
    expect(sharedSignal?.aborted).toBe(false);
    expect(condenseSignal?.aborted).toBe(false);

    root1Commit.resolve();
    condenseGate.resolve();
    await settle();
    expect(rootResults).toEqual(['root2-skipped', 'root1-committed']);
    expect(sharedSignal?.aborted).toBe(false);
    expect(condenseSignal?.aborted).toBe(false);
    expect(h.warnings).toEqual([]);
    expect(h.outcomes).toEqual([]);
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

  it('uses O(1) tree presence on repeated pending-drain refreshes', async () => {
    const h = fixture(() => new Promise(() => undefined));
    const quietTimers = () => h.timers.filter(timer => timer.ms === QUIET_DRAIN_MS);
    h.setExecutions(undefined);
    h.completion.request('runtime');
    await settle();
    expect(quietTimers()).toEqual([]);
    h.setExecutions([1]);
    h.completion.refresh();
    expect(quietTimers()).toEqual([]);
    h.setExecutions([]);
    h.completion.refresh();
    expect(quietTimers()).toHaveLength(1);
    const scans = h.liveTreeScans();
    const presenceChecks = h.liveTreePresenceChecks();
    for (let index = 0; index < 50; index += 1) h.completion.refresh();
    expect(h.liveTreeScans()).toBe(scans);
    expect(h.liveTreePresenceChecks()).toBe(presenceChecks + 50);
    expect(quietTimers()).toHaveLength(1);
    h.completion.dispose();
  });
});
