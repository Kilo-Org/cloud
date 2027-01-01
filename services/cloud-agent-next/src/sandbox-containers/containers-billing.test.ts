import { supervisorStartup } from '../../test/fixtures/supervisor-startup.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { DurableObjectMock } = vi.hoisted(() => ({
  DurableObjectMock: class DurableObject {
    ctx: unknown;
    env: unknown;

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock('cloudflare:workers', () => ({ DurableObject: DurableObjectMock }));

import {
  createContainerUsageClient,
  type BudgetVerdict,
  type ContainerUsageRpcMethods,
  type HeartbeatAck,
  type RecordAck,
  type RecordStartResult,
} from '@kilocode/container-usage';
import type { Env } from '../types.js';
import { containerLimitError } from '../container-limit-test-helpers.js';
import { containersBillingIdentity } from '../container-usage-context.js';
import { MeteredBillingLifecycle } from '../metered-billing-lifecycle.js';
import { ContainersBillingScheduler } from './containers-billing.js';
import { CONTROL_SUPERVISOR_PATH } from '../sandbox-control/container-paths.js';
import { SandboxContainers, type ContainerInstanceSize } from './SandboxContainers.js';
import {
  nativeBillingStopRequestSchema,
  type NativeBillingStopRequest,
} from '../shared/control-plane-protocol.js';

const RECORD_KEY = 'containers:record:v1';
const BILLING_CONTEXT_KEY = 'container-usage:billing-context:v1';
const START_ACK_KEY = 'container-usage:start-ack-generation:v1';
const BLOCK_KEY = 'container-usage:budget-block:v1';
const SCHEDULES_KEY = 'containers:billing-schedules:v1';
const REF_A = 'ref-a';
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

const BILLING_INPUT = {
  sandboxId: 'ses-0123456789abcdef',
  subject: { type: 'user' as const, id: 'user-1' },
  actor: { type: 'user' as const, id: 'user-1' },
  sessionId: 'agent_session_1',
  metadata: { origin: 'cloud-agent' },
  enforcementRequested: true,
};

const LEGACY_NON_BILLABLE_INSTANCE = 'standard-2' as ContainerInstanceSize;
const LEGACY_NON_BILLABLE_INSTANCE_ALT = 'lite' as ContainerInstanceSize;

type MeterRecordStartInput = Parameters<ContainerUsageRpcMethods['recordStart']>[0];
type MeterRecordHeartbeatInput = Parameters<ContainerUsageRpcMethods['recordHeartbeat']>[0];
type MeterRecordStopInput = Parameters<ContainerUsageRpcMethods['recordStop']>[0];

type StoredRecord = {
  state: string;
  allocationRef: string | null;
  stopOpId?: string | null;
  lastSnapshot?: { id: string; sourceAllocation: string } | null;
  instance?: string;
  billingConfigured?: true;
  wrapperAttempt?: string;
};

type StoredSchedule = { dueAtMs: number; payload?: unknown };

type StoredBlock = {
  generation: string;
  startEpochMs: number;
  blockedAt: number;
  forceStopAt: number;
  remainingMicrodollars?: number;
};

function recordAck(): RecordAck {
  return { intervalId: 'interval-1', durable: 'pg', dedup: false };
}

class FakeMeter implements ContainerUsageRpcMethods {
  recordStartInputs: MeterRecordStartInput[] = [];
  recordHeartbeatInputs: MeterRecordHeartbeatInput[] = [];
  recordStopInputs: MeterRecordStopInput[] = [];
  startResult: RecordStartResult = { success: true, ack: recordAck() };
  startBehavior: 'ok' | 'reject' = 'ok';
  heartbeatBudget: BudgetVerdict = { verdict: 'continue' };
  recordStopBehavior: 'ok' | 'reject' = 'ok';
  private heartbeatGate: Promise<void> | undefined;
  private heartbeatGateRelease: (() => void) | undefined;
  private readonly heartbeatWaiters: (() => void)[] = [];

  /** Resolves once a heartbeat request has reached the meter boundary. */
  waitForHeartbeat(): Promise<void> {
    return new Promise(resolve => this.heartbeatWaiters.push(resolve));
  }

  /** Hold the next heartbeat response until `releaseDeferredHeartbeat`. */
  deferNextHeartbeat(): void {
    let release!: () => void;
    this.heartbeatGate = new Promise<void>(resolve => {
      release = resolve;
    });
    this.heartbeatGateRelease = release;
  }

  releaseDeferredHeartbeat(): void {
    this.heartbeatGateRelease?.();
    this.heartbeatGate = undefined;
    this.heartbeatGateRelease = undefined;
  }

  async recordStart(input: MeterRecordStartInput): Promise<RecordStartResult> {
    this.recordStartInputs.push(input);
    if (this.startBehavior === 'reject') throw new Error('meter start unavailable');
    return this.startResult;
  }

  async recordHeartbeat(input: MeterRecordHeartbeatInput): Promise<HeartbeatAck> {
    this.recordHeartbeatInputs.push(input);
    for (const resolve of this.heartbeatWaiters.splice(0)) resolve();
    const gate = this.heartbeatGate;
    if (gate) await gate;
    return { ...recordAck(), budget: this.heartbeatBudget };
  }

  async recordStop(input: MeterRecordStopInput): Promise<RecordAck> {
    this.recordStopInputs.push(input);
    if (this.recordStopBehavior === 'reject') throw new Error('meter stop unavailable');
    return recordAck();
  }
}

class FakeStorage {
  map = new Map<string, unknown>();
  alarm: number | undefined;
  private pauseNextPutFlag = false;
  private readonly pausedPuts: (() => void)[] = [];
  private readonly failGetKeys: string[] = [];

  failNextGet(key: string): void {
    this.failGetKeys.push(key);
  }

  pauseNextPut(): void {
    this.pauseNextPutFlag = true;
  }

  resumePausedPuts(): void {
    for (const resolve of this.pausedPuts.splice(0)) resolve();
  }

  async get<T>(key: string): Promise<T | undefined> {
    const failIndex = this.failGetKeys.indexOf(key);
    if (failIndex !== -1) {
      this.failGetKeys.splice(failIndex, 1);
      throw new Error('storage read failed');
    }
    return this.map.get(key) as T | undefined;
  }

  async put(key: string, value: unknown): Promise<void> {
    if (this.pauseNextPutFlag) {
      this.pauseNextPutFlag = false;
      await new Promise<void>(resolve => {
        this.pausedPuts.push(() => {
          this.map.set(key, value);
          resolve();
        });
      });
      return;
    }
    this.map.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.map.delete(key);
  }

  async setAlarm(scheduledTime: number): Promise<void> {
    this.alarm = scheduledTime;
  }

  async getAlarm(): Promise<number | null> {
    return this.alarm ?? null;
  }

  async deleteAlarm(): Promise<void> {
    this.alarm = undefined;
  }
}

type StartBehavior = 'ok' | 'reject' | 'effect-then-reject';

class FakeContainer {
  running = false;
  images: Record<string, string> = {
    'runtime-free': 'registry.example/kilo/runtime-free:test',
  };
  startCalls: ContainerStartupOptions[] = [];
  destroyCalls = 0;
  destroyBehavior: 'ok' | 'reject' = 'ok';
  beforeDestroy?: () => void;
  startBehavior: StartBehavior = 'ok';
  execHandler: (cmd: string[]) => ExecProcess = () => execProcess(0);
  // PID 1 identity through `/proc/1/cmdline`. A manual `running = true` models the
  // deployed `sleep infinity` main process; a native `start()` leaves the supervisor.
  mainProcess: 'sleep' | 'supervisor' | 'ambiguous' = 'sleep';
  identityAfterStart: 'sleep' | 'supervisor' | 'ambiguous' = 'supervisor';
  stopAfterStart = false;

  setInactivityTimeout(_ms: number | bigint): Promise<void> {
    return Promise.resolve();
  }

  start(options?: ContainerStartupOptions): void {
    this.startCalls.push(options as ContainerStartupOptions);
    if (this.startBehavior === 'reject') throw new Error('container start failed');
    this.running = true;
    if (options?.entrypoint?.includes(CONTROL_SUPERVISOR_PATH)) {
      this.mainProcess = this.identityAfterStart;
    }
    if (this.stopAfterStart) this.running = false;
    if (this.startBehavior === 'effect-then-reject') {
      throw new Error('container start failed after taking effect');
    }
  }

  async exec(cmd: string[]): Promise<ExecProcess> {
    if (cmd[0] === 'cat' && cmd[1] === '/proc/1/cmdline') {
      if (this.mainProcess === 'ambiguous') return cmdlineProcess('');
      return cmdlineProcess(
        this.mainProcess === 'supervisor'
          ? `/bin/sh\0${CONTROL_SUPERVISOR_PATH}`
          : 'sleep\0infinity'
      );
    }
    return this.execHandler(cmd);
  }

  async destroy(): Promise<void> {
    this.destroyCalls += 1;
    this.beforeDestroy?.();
    if (this.destroyBehavior === 'reject') throw new Error('container destroy failed');
    this.running = false;
  }

  async monitor(): Promise<void> {
    if (!this.stopAfterStart) await new Promise<void>(() => {});
  }
}

function execProcess(exitCode: number): ExecProcess {
  return { pid: 1, exitCode: Promise.resolve(exitCode) } as unknown as ExecProcess;
}

function cmdlineProcess(text: string): ExecProcess {
  const bytes = new TextEncoder().encode(text);
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return {
    pid: 1,
    exitCode: Promise.resolve(0),
    output: () => Promise.resolve({ stdout: buffer, stderr: new ArrayBuffer(0), exitCode: 0 }),
  } as unknown as ExecProcess;
}

function setup(
  options: {
    record?: StoredRecord;
    attachContainer?: boolean;
    storage?: FakeStorage;
    container?: FakeContainer;
    meter?: FakeMeter;
    billingStopError?: Error;
    billingStopUnowned?: boolean;
  } = {}
) {
  const container = options.container ?? new FakeContainer();
  const storage = options.storage ?? new FakeStorage();
  const pendingTasks: Promise<unknown>[] = [];
  if (options.record !== undefined) {
    storage.map.set(RECORD_KEY, options.record);
  } else if (options.storage === undefined) {
    storage.map.set(RECORD_KEY, {
      state: 'idle',
      allocationRef: null,
    });
  }
  const ctx = {
    storage,
    id: { toString: () => 'do-id' },
    container: options.attachContainer === false ? undefined : container,
    blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
    waitUntil: (promise: Promise<unknown>) => {
      pendingTasks.push(promise);
    },
  } as unknown as DurableObjectState;
  const meter = options.meter ?? new FakeMeter();
  const billingStopRequests: NativeBillingStopRequest[] = [];
  const instance = new SandboxContainers(ctx, {
    CONTAINER_USAGE_METER: meter,
    SANDBOX_CONTROL: {
      getByName: () => ({
        async requestBillingStop(request: NativeBillingStopRequest) {
          billingStopRequests.push(request);
          if (options.billingStopError) throw options.billingStopError;
          if (options.billingStopUnowned) return false;
          await instance.stop(request.allocationRef);
          return true;
        },
      }),
    },
  } as unknown as Env);
  return { storage, container, meter, instance, pendingTasks, billingStopRequests };
}

async function flushPending(pendingTasks: Promise<unknown>[]): Promise<void> {
  while (pendingTasks.length > 0) {
    await Promise.all(pendingTasks.splice(0));
  }
}

function readRecord(storage: FakeStorage): StoredRecord {
  return storage.map.get(RECORD_KEY) as StoredRecord;
}

function readBlock(storage: FakeStorage): StoredBlock | undefined {
  return storage.map.get(BLOCK_KEY) as StoredBlock | undefined;
}

function readSchedules(storage: FakeStorage): Record<string, StoredSchedule> | undefined {
  return storage.map.get(SCHEDULES_KEY) as Record<string, StoredSchedule> | undefined;
}

function readGeneration(storage: FakeStorage): string | undefined {
  const context = storage.map.get(BILLING_CONTEXT_KEY) as { generation?: string } | undefined;
  return context?.generation;
}

function requireGeneration(storage: FakeStorage): string {
  const generation = readGeneration(storage);
  if (generation === undefined) throw new Error('expected billing generation');
  return generation;
}

function readMeasurementStarted(storage: FakeStorage): boolean | undefined {
  const context = storage.map.get(BILLING_CONTEXT_KEY) as
    | { measurementStarted?: boolean }
    | undefined;
  return context?.measurementStarted;
}

async function admit(instance: SandboxContainers, instanceSize: 'standard-3' | 'standard-4') {
  return instance.ensureBillingAdmission(BILLING_INPUT, instanceSize);
}

async function launch(
  instance: SandboxContainers,
  allocationRef: string,
  instanceSize: ContainerInstanceSize
) {
  return instance.launchWrapper({
    command: supervisorStartup(),
    allocationRef,
    env: {},
    instance: instanceSize,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ContainersBilling identity and admission', () => {
  it('bounds a stalled native admission RPC and permits later admission', async () => {
    const { instance, meter, container } = setup();
    const original = meter.recordStart.bind(meter);
    const recordStart = vi
      .spyOn(meter, 'recordStart')
      .mockImplementation(() => new Promise(() => {}));
    const admission = admit(instance, 'standard-4');
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await admission).toMatchObject({ success: false, code: 'meter_unavailable' });
    expect(container.running).toBe(false);
    recordStart.mockImplementation(original);
    await expect(admit(instance, 'standard-4')).resolves.toMatchObject({ success: true });
  });

  it('persists and sends the acting member for organization bot admission', async () => {
    const { instance, storage, meter } = setup();
    await instance.ensureBillingAdmission(
      {
        ...BILLING_INPUT,
        subject: { type: 'org', id: 'org-1' },
        actor: { type: 'bot', id: 'reviewer' },
        onBehalfOf: { type: 'org', id: 'org-1' },
        metadata: { origin: 'cloud-agent', billingUserId: 'oauth/member' },
      },
      'standard-4'
    );
    expect(storage.map.get(BILLING_CONTEXT_KEY)).toMatchObject({
      metadata: { billingUserId: 'oauth/member' },
    });
    expect(meter.recordStartInputs[0]).toMatchObject({
      metadata: { billingUserId: 'oauth/member' },
    });
  });

  it('admits on a real continue meter and rejects on a real insufficient_credits admission', async () => {
    const admitted = setup();

    await expect(admit(admitted.instance, 'standard-4')).resolves.toMatchObject({ success: true });

    const context = admitted.storage.map.get(BILLING_CONTEXT_KEY) as {
      generation: string;
      sku: string;
      service: string;
      instanceId: string;
      metadata: Record<string, string>;
    };
    expect(context.sku).toBe('cloud-agent-containers-standard-4-2026-09');
    expect(context.service).toBe('cloud-agent-next-sandbox-containers-standard4');
    expect(context.instanceId).toBe(BILLING_INPUT.sandboxId);
    expect(context.metadata).toMatchObject({
      container_class: 'SandboxContainersStandard4',
      durable_object_id: 'do-id',
      vcpu: '4',
      memory_mib: '12288',
      disk_mb: '20000',
      origin: 'cloud-agent',
    });
    expect(admitted.storage.map.get(START_ACK_KEY)).toBe(context.generation);
    expect(readRecord(admitted.storage).instance).toBe('standard-4');
    expect(readRecord(admitted.storage).billingConfigured).toBe(true);
    expect(admitted.meter.recordStartInputs).toHaveLength(1);
    expect(admitted.meter.recordStartInputs[0].sku).toBe(
      'cloud-agent-containers-standard-4-2026-09'
    );

    const rejected = setup();
    rejected.meter.startResult = {
      success: false,
      error: {
        code: 'insufficient_credits',
        message: 'Insufficient credits',
        remainingMicrodollars: 0,
      },
    };

    await expect(admit(rejected.instance, 'standard-4')).resolves.toEqual({
      success: false,
      code: 'insufficient_credits',
      message: 'Insufficient credits',
      remainingMicrodollars: 0,
    });
    expect(rejected.storage.map.get(BILLING_CONTEXT_KEY)).toBeUndefined();
    expect(rejected.storage.map.get(START_ACK_KEY)).toBeUndefined();
  });

  it('keeps a freshly created generation when recordStart fails uncertainly', async () => {
    const { instance, storage, meter } = setup();
    meter.startBehavior = 'reject';

    const admission = admit(instance, 'standard-4');
    await vi.runAllTimersAsync();
    await expect(admission).resolves.toMatchObject({ success: false, code: 'meter_unavailable' });

    const context = storage.map.get(BILLING_CONTEXT_KEY) as
      | { generation?: string; measurementStarted?: boolean }
      | undefined;
    expect(context).toBeDefined();
    expect(context?.measurementStarted).toBe(false);
    expect(storage.map.get(START_ACK_KEY)).toBeUndefined();
  });

  it('settles only an unstarted admission still on its expected generation', async () => {
    const first = setup();
    await admit(first.instance, 'standard-4');
    const generation = requireGeneration(first.storage);

    await first.instance.settleUnstartedAdmission('00000000-0000-4000-8000-000000000000');
    expect(readGeneration(first.storage)).toBe(generation);
    expect(first.meter.recordStopInputs).toHaveLength(0);

    await first.instance.settleUnstartedAdmission(generation);
    expect(readGeneration(first.storage)).toBeUndefined();
    expect(first.storage.map.get(START_ACK_KEY)).toBeUndefined();
    expect(first.meter.recordStopInputs).toHaveLength(1);

    const consumed = setup();
    await admit(consumed.instance, 'standard-4');
    const consumedGeneration = requireGeneration(consumed.storage);
    consumed.container.running = true;
    await consumed.instance.settleUnstartedAdmission(consumedGeneration);
    expect(readGeneration(consumed.storage)).toBe(consumedGeneration);
    expect(consumed.meter.recordStopInputs).toHaveLength(0);
  });

  it('ignores settlement without an exact generation', async () => {
    const { instance, storage, meter } = setup();
    await admit(instance, 'standard-4');
    const generation = readGeneration(storage);

    await (instance.settleUnstartedAdmission as unknown as (expected?: string) => Promise<void>)();

    expect(readGeneration(storage)).toBe(generation);
    expect(meter.recordStopInputs).toHaveLength(0);
  });

  it('ignores settlement whose admission claim a newer reuse replaced', async () => {
    const { instance, storage, meter } = setup();
    const first = await admit(instance, 'standard-4');
    const generation = requireGeneration(storage);
    expect(first).toMatchObject({ success: true, billingGeneration: generation });
    const firstClaim = first.success ? first.billingAdmissionClaim : undefined;
    if (firstClaim === undefined) throw new Error('expected first admission claim');

    const second = await admit(instance, 'standard-4');
    expect(second).toMatchObject({ success: true, billingGeneration: generation });
    const secondClaim = second.success ? second.billingAdmissionClaim : undefined;
    if (secondClaim === undefined) throw new Error('expected second admission claim');
    expect(secondClaim).not.toBe(firstClaim);

    await instance.settleUnstartedAdmission(generation, firstClaim);
    expect(readGeneration(storage)).toBe(generation);
    expect(meter.recordStopInputs).toHaveLength(0);

    await instance.settleUnstartedAdmission(generation, secondClaim);
    expect(readGeneration(storage)).toBeUndefined();
    expect(meter.recordStopInputs).toHaveLength(1);
  });

  it('does not settle a measured generation after its container stopped', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    const generation = requireGeneration(storage);
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    expect(readMeasurementStarted(storage)).toBe(true);
    container.running = false;
    const stopsBefore = meter.recordStopInputs.length;

    await instance.settleUnstartedAdmission(generation);

    expect(readGeneration(storage)).toBe(generation);
    expect(meter.recordStopInputs).toHaveLength(stopsBefore);
  });

  it('returns a capacity rejection without retrying or leaving a generation', async () => {
    const admitted = setup();
    await expect(admit(admitted.instance, 'standard-4')).resolves.toMatchObject({ success: true });
    expect(admitted.meter.recordStartInputs).toEqual([
      expect.objectContaining({ enforceCapacity: true }),
    ]);

    const limited = setup();
    const limit = containerLimitError('organization', 50);
    limited.meter.startResult = {
      success: false,
      error: { code: 'container_limit_reached', message: limit.message },
    };

    await expect(admit(limited.instance, 'standard-4')).resolves.toEqual({
      success: false,
      code: 'container_limit_reached',
      message: limit.message,
    });
    expect(limited.meter.recordStartInputs).toEqual([
      expect.objectContaining({ enforceCapacity: true }),
    ]);
    expect(limited.storage.map.get(BILLING_CONTEXT_KEY)).toBeUndefined();
    expect(limited.storage.map.get(START_ACK_KEY)).toBeUndefined();
    expect(limited.storage.alarm).toBeUndefined();
    expect(limited.container.startCalls).toHaveLength(0);
  });

  it('returns the same capacity rejection when admitting directly before a start', async () => {
    const storage = new FakeStorage();
    const meter = new FakeMeter();
    const limit = containerLimitError('user', 3);
    meter.startResult = {
      success: false,
      error: { code: 'container_limit_reached', message: limit.message },
    };
    const { className: sandboxClassName, service } = containersBillingIdentity('standard-4');
    const identity = { sandboxClassName };
    const schedule = vi.fn();
    const lifecycle = new MeteredBillingLifecycle({
      storage,
      usageClient: createContainerUsageClient(meter, { service }),
      enforceContainerCapacity: true,
      schedule,
      deleteSchedules: vi.fn(),
      getState: async () => ({ status: 'stopped' }),
      isContainerRunning: () => false,
      stopContainer: vi.fn(),
      destroyContainer: vi.fn(),
      waitUntil: vi.fn(),
      durableObjectId: 'do-id',
    });
    await lifecycle.configureBilling(identity, BILLING_INPUT);

    await expect(lifecycle.admitBeforeStart(identity)).resolves.toEqual({
      success: false,
      code: 'container_limit_reached',
      message: limit.message,
    });
    expect(meter.recordStartInputs).toHaveLength(1);
    expect(schedule).not.toHaveBeenCalled();
    expect(storage.map.get(BILLING_CONTEXT_KEY)).toBeUndefined();
  });

  it('does not skip an unmeasured context that carries a pending stop', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-3');
    await launch(instance, REF_A, 'standard-3');
    await flushPending(pendingTasks);

    vi.setSystemTime(T0 + 60_000);
    container.running = false;
    meter.recordStopBehavior = 'reject';
    await instance.stop(REF_A);
    await vi.runAllTimersAsync();
    await flushPending(pendingTasks);
    const failedStops = meter.recordStopInputs.length;
    expect(failedStops).toBeGreaterThan(0);

    const stopped = storage.map.get(BILLING_CONTEXT_KEY) as {
      measurementStarted: boolean;
      pendingStop?: unknown;
    };
    expect(stopped.pendingStop).toBeDefined();

    // The start acknowledgement is gone and the run never measured. The retained
    // pending stop must still be delivered instead of short-circuiting admission.
    storage.map.set(BILLING_CONTEXT_KEY, { ...stopped, measurementStarted: false });
    storage.map.delete(START_ACK_KEY);
    meter.recordStopBehavior = 'ok';

    const reconstructed = setup({ storage, container, meter });
    await expect(
      reconstructed.instance.ensureBillingAdmission(BILLING_INPUT, 'standard-3')
    ).resolves.toMatchObject({ success: true });
    await flushPending(reconstructed.pendingTasks);

    expect(meter.recordStopInputs.length).toBe(failedStops + 1);
  });
});

describe('ContainersBilling acknowledged admission generation', () => {
  it('reports the admitted generation only after the meter acknowledges the start', async () => {
    const { instance, storage } = setup();
    await admit(instance, 'standard-4');
    const generation = readGeneration(storage);
    await expect(instance.getBillingRuntimeStatus()).resolves.toMatchObject({
      admittedGeneration: generation,
    });
    await storage.delete(START_ACK_KEY);
    const status = await instance.getBillingRuntimeStatus();
    expect(status?.context?.generation).toBe(generation);
    expect(status?.admittedGeneration).toBeUndefined();
  });
});

describe('ContainersBilling terminal shadow admission denial', () => {
  const deniedStart: RecordStartResult = {
    success: false,
    error: { code: 'shadow_not_admitted', message: 'Shadow admission is not allowed' },
  };
  const PENDING_ATTRIBUTION_KEY = 'container-usage:pending-attribution:v1';
  const PENDING_STOP_REASON_KEY = 'container-usage:pending-stop-reason:v1';
  const TERMINAL_STOP_CALLBACK = 'billingTerminalStop';
  const TERMINAL_STOP_INTENT_KEY = 'containers:terminal-billing-stop:v1';

  it('retries a denied running container after a failed stop with its billing context', async () => {
    const { instance, container, storage, meter, pendingTasks, billingStopRequests } = setup({
      billingStopError: new Error('Control unavailable'),
    });
    await admit(instance, 'standard-4');
    await storage.delete(START_ACK_KEY);
    meter.startResult = deniedStart;
    container.running = true;
    container.destroyBehavior = 'reject';
    let intentBeforeDestroy = false;
    container.beforeDestroy = () => {
      intentBeforeDestroy = storage.map.has(TERMINAL_STOP_INTENT_KEY);
    };
    container.execHandler = () => execProcess(2);
    storage.map.set(RECORD_KEY, {
      ...readRecord(storage),
      state: 'launching',
      allocationRef: REF_A,
    });

    await expect(launch(instance, REF_A, 'standard-4')).rejects.toThrow(
      'Wrapper probe was ambiguous'
    );
    await flushPending(pendingTasks);

    expect(intentBeforeDestroy).toBe(true);
    expect(billingStopRequests).toHaveLength(1);
    expect(container.running).toBe(true);
    expect(container.destroyCalls).toBe(1);
    expect(storage.map.get(BILLING_CONTEXT_KEY)).toBeUndefined();
    expect(storage.map.get(START_ACK_KEY)).toBeUndefined();
    expect(storage.map.get(PENDING_ATTRIBUTION_KEY)).toBeUndefined();
    expect(storage.map.get(PENDING_STOP_REASON_KEY)).toBeUndefined();
    expect(storage.map.get(TERMINAL_STOP_INTENT_KEY)).toMatchObject({
      allocationRef: REF_A,
      attempts: 1,
    });
    expect(meter.recordStartInputs).toHaveLength(2);
    const retry = readSchedules(storage)?.[TERMINAL_STOP_CALLBACK];
    expect(retry).toMatchObject({
      payload: { allocationRef: REF_A, attempts: 1 },
    });
    if (retry === undefined) throw new Error('Expected a terminal stop retry schedule');

    container.destroyBehavior = 'ok';
    vi.setSystemTime(retry.dueAtMs);
    await instance.alarm();
    await flushPending(pendingTasks);

    expect(container.running).toBe(false);
    expect(readRecord(storage)).toMatchObject({ state: 'idle', allocationRef: null });
    expect(readSchedules(storage)?.[TERMINAL_STOP_CALLBACK]).toBeUndefined();
    expect(storage.map.get(TERMINAL_STOP_INTENT_KEY)).toBeUndefined();
    expect(storage.map.get(BILLING_CONTEXT_KEY)).toBeUndefined();
    expect(meter.recordStartInputs).toHaveLength(2);
  });

  it('stops a denied running container through scheduled heartbeat abandonment and retries destroy', async () => {
    const { instance, container, storage, meter, pendingTasks, billingStopRequests } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    const heartbeat = readSchedules(storage)?.billingHeartbeatTick;
    if (heartbeat === undefined) throw new Error('Expected a scheduled heartbeat');
    await storage.delete(START_ACK_KEY);
    meter.startResult = deniedStart;
    container.destroyBehavior = 'reject';
    let intentBeforeDestroy = false;
    container.beforeDestroy = () => {
      intentBeforeDestroy = storage.map.has(TERMINAL_STOP_INTENT_KEY);
    };

    vi.setSystemTime(heartbeat.dueAtMs);
    await instance.alarm();
    await flushPending(pendingTasks);

    expect(intentBeforeDestroy).toBe(true);
    expect(container.running).toBe(true);
    expect(container.destroyCalls).toBe(1);
    expect(storage.map.get(BILLING_CONTEXT_KEY)).toBeUndefined();
    expect(storage.map.get(START_ACK_KEY)).toBeUndefined();
    expect(storage.map.get(PENDING_ATTRIBUTION_KEY)).toBeUndefined();
    expect(readSchedules(storage)?.billingHeartbeatTick).toBeUndefined();
    expect(billingStopRequests).toHaveLength(0);
    expect(storage.map.get(TERMINAL_STOP_INTENT_KEY)).toMatchObject({
      allocationRef: REF_A,
      attempts: 1,
    });
    expect(meter.recordStartInputs).toHaveLength(2);
    const retry = readSchedules(storage)?.[TERMINAL_STOP_CALLBACK];
    expect(retry).toMatchObject({
      payload: { allocationRef: REF_A, attempts: 1 },
    });
    if (retry === undefined) throw new Error('Expected a terminal stop retry schedule');

    container.destroyBehavior = 'ok';
    vi.setSystemTime(retry.dueAtMs);
    await instance.alarm();
    await flushPending(pendingTasks);

    expect(container.running).toBe(false);
    expect(readRecord(storage)).toMatchObject({ state: 'idle', allocationRef: null });
    expect(readSchedules(storage)?.[TERMINAL_STOP_CALLBACK]).toBeUndefined();
    expect(readSchedules(storage)?.billingHeartbeatTick).toBeUndefined();
    expect(storage.map.get(TERMINAL_STOP_INTENT_KEY)).toBeUndefined();
    expect(storage.map.get(BILLING_CONTEXT_KEY)).toBeUndefined();
    expect(meter.recordStartInputs).toHaveLength(2);
  });

  it('keeps a due terminal stop retry across a cold Durable Object start', async () => {
    const first = setup();
    await admit(first.instance, 'standard-4');
    await launch(first.instance, REF_A, 'standard-4');
    await flushPending(first.pendingTasks);
    const heartbeat = readSchedules(first.storage)?.billingHeartbeatTick;
    if (heartbeat === undefined) throw new Error('Expected a scheduled heartbeat');
    await first.storage.delete(START_ACK_KEY);
    first.meter.startResult = deniedStart;
    first.container.destroyBehavior = 'reject';
    vi.setSystemTime(heartbeat.dueAtMs);
    await first.instance.alarm();
    await flushPending(first.pendingTasks);

    const retry = readSchedules(first.storage)?.[TERMINAL_STOP_CALLBACK];
    if (retry === undefined) throw new Error('Expected a terminal stop retry schedule');
    expect(first.container.running).toBe(true);
    expect(first.meter.recordStartInputs).toHaveLength(2);

    vi.setSystemTime(retry.dueAtMs);
    const resumed = setup({
      storage: first.storage,
      container: first.container,
      meter: first.meter,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(readSchedules(first.storage)?.[TERMINAL_STOP_CALLBACK]).toMatchObject({
      dueAtMs: retry.dueAtMs,
    });

    first.container.destroyBehavior = 'ok';
    await resumed.instance.alarm();
    await flushPending(resumed.pendingTasks);

    expect(first.container.running).toBe(false);
    expect(readRecord(first.storage)).toMatchObject({ state: 'idle', allocationRef: null });
    expect(readSchedules(first.storage)?.[TERMINAL_STOP_CALLBACK]).toBeUndefined();
    expect(first.storage.map.get(TERMINAL_STOP_INTENT_KEY)).toBeUndefined();
    expect(first.meter.recordStartInputs).toHaveLength(2);
  });

  it('keeps retrying after a failed terminal stop retry until the allocation stops', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    const generation = readGeneration(storage);
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    const heartbeat = readSchedules(storage)?.billingHeartbeatTick;
    if (heartbeat === undefined) throw new Error('Expected a scheduled heartbeat');
    await storage.delete(START_ACK_KEY);
    meter.startResult = deniedStart;
    container.destroyBehavior = 'reject';
    vi.setSystemTime(heartbeat.dueAtMs);
    await instance.alarm();
    await flushPending(pendingTasks);

    const first = readSchedules(storage)?.[TERMINAL_STOP_CALLBACK];
    if (first === undefined) throw new Error('Expected a terminal stop retry schedule');
    vi.setSystemTime(first.dueAtMs);
    await instance.alarm();
    await flushPending(pendingTasks);

    const second = readSchedules(storage)?.[TERMINAL_STOP_CALLBACK];
    expect(second).toMatchObject({ payload: { allocationRef: REF_A, attempts: 2 } });
    expect(storage.map.get(TERMINAL_STOP_INTENT_KEY)).toMatchObject({
      allocationRef: REF_A,
      attempts: 2,
      deniedGeneration: generation,
    });
    expect(container.running).toBe(true);
    expect(meter.recordStartInputs).toHaveLength(2);
  });

  it('clears the denied billing context before a cold-start retry stops the container', async () => {
    const first = setup();
    await admit(first.instance, 'standard-4');
    const generation = readGeneration(first.storage);
    first.container.running = true;
    first.storage.map.set(RECORD_KEY, {
      ...readRecord(first.storage),
      state: 'running',
      allocationRef: REF_A,
    });
    await first.storage.delete(START_ACK_KEY);
    first.meter.startResult = deniedStart;
    first.storage.map.set(TERMINAL_STOP_INTENT_KEY, {
      allocationRef: REF_A,
      attempts: 1,
      deniedGeneration: generation,
    });
    const resumed = setup({
      storage: first.storage,
      container: first.container,
      meter: first.meter,
    });
    await vi.advanceTimersByTimeAsync(0);
    const retry = readSchedules(first.storage)?.[TERMINAL_STOP_CALLBACK];
    if (retry === undefined) throw new Error('Expected a terminal stop retry schedule');

    vi.setSystemTime(retry.dueAtMs);
    await resumed.instance.alarm();
    await flushPending(resumed.pendingTasks);
    await flushPending(first.pendingTasks);

    expect(first.container.running).toBe(false);
    expect(readRecord(first.storage)).toMatchObject({ state: 'idle', allocationRef: null });
    expect(first.storage.map.get(BILLING_CONTEXT_KEY)).toBeUndefined();
    expect(first.storage.map.get(START_ACK_KEY)).toBeUndefined();
    expect(first.storage.map.get(TERMINAL_STOP_INTENT_KEY)).toBeUndefined();
    expect(first.meter.recordStartInputs).toHaveLength(1);
  });

  it('arms the alarm at the earliest due billing schedule when cold-start recovery finds no alarm', async () => {
    const first = setup();
    await admit(first.instance, 'standard-4');
    const generation = readGeneration(first.storage);
    first.storage.map.set(TERMINAL_STOP_INTENT_KEY, {
      allocationRef: REF_A,
      attempts: 1,
      deniedGeneration: generation,
    });
    first.storage.map.set(SCHEDULES_KEY, {
      billingHeartbeatTick: { dueAtMs: T0 + 1_000 },
      [TERMINAL_STOP_CALLBACK]: {
        dueAtMs: T0 + 5_000,
        payload: { allocationRef: REF_A, attempts: 1 },
      },
    });
    first.storage.alarm = undefined;

    setup({ storage: first.storage, container: first.container, meter: first.meter });
    await vi.advanceTimersByTimeAsync(0);

    expect(first.storage.alarm).toBe(T0 + 1_000);
  });

  it('aborts the initial terminal stop when a newer admitted generation owns the context', async () => {
    const { instance, container, storage, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    const newerGeneration = readGeneration(storage);
    container.running = true;
    storage.map.set(RECORD_KEY, {
      ...readRecord(storage),
      state: 'running',
      allocationRef: REF_A,
    });
    const stopBillingContainer = (
      instance as unknown as {
        stopBillingContainer(budget: {
          terminalAdmissionDenial: true;
          deniedGeneration: string;
        }): Promise<void>;
      }
    ).stopBillingContainer.bind(instance);

    await stopBillingContainer({
      terminalAdmissionDenial: true,
      deniedGeneration: crypto.randomUUID(),
    });
    await flushPending(pendingTasks);

    expect(container.running).toBe(true);
    expect(storage.map.get(BILLING_CONTEXT_KEY)).toMatchObject({
      generation: newerGeneration,
    });
    expect(storage.map.get(TERMINAL_STOP_INTENT_KEY)).toBeUndefined();
  });

  it('skips queued terminal shadow cleanup when a newer generation is admitted', async () => {
    const storage = new FakeStorage();
    const meter = new FakeMeter();
    const { className: sandboxClassName, service } = containersBillingIdentity('standard-4');
    const identity = { sandboxClassName };
    const waitUntilTasks: Promise<unknown>[] = [];
    const stopContainer = vi.fn(async () => {});
    const lifecycle = new MeteredBillingLifecycle({
      storage,
      usageClient: createContainerUsageClient(meter, { service }),
      enforceContainerCapacity: false,
      schedule: vi.fn(async () => 0),
      deleteSchedules: vi.fn(),
      getState: async () => ({ status: 'stopped' }),
      isContainerRunning: () => false,
      stopContainer,
      destroyContainer: vi.fn(),
      durableObjectId: 'do-id',
      waitUntil: promise => {
        waitUntilTasks.push(Promise.resolve(promise));
      },
    });
    let releaseStart!: () => void;
    const startGate = new Promise<void>(resolve => {
      releaseStart = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    vi.spyOn(meter, 'recordStart').mockImplementation(async input => {
      markStarted();
      await startGate;
      meter.recordStartInputs.push(input);
      return { success: true, ack: recordAck() };
    });

    const admission = lifecycle.ensureBillingAdmission(identity, BILLING_INPUT);
    await started;
    const oldContext = {
      generation: crypto.randomUUID(),
    } as unknown as Parameters<MeteredBillingLifecycle['onGenerationClosed']>[1];
    lifecycle.onGenerationClosed(identity, oldContext, {
      nonRetryableSkuAdmissionCode: 'shadow_not_admitted',
    });
    releaseStart();
    await expect(admission).resolves.toMatchObject({ success: true });
    await Promise.all(waitUntilTasks);

    const generation = readGeneration(storage);
    expect(stopContainer).not.toHaveBeenCalled();
    expect(storage.map.get(BILLING_CONTEXT_KEY)).toMatchObject({ generation });
    expect(storage.map.get(START_ACK_KEY)).toBe(generation);
    expect(storage.map.get('container-usage:pending-attribution:v1')).toBeDefined();
  });
});

describe('ContainersBilling non-shadow admission rejection on running heartbeat', () => {
  it('stops a running container when heartbeat admission is rejected with a terminal SKU code', async () => {
    const { instance, container, storage, meter, pendingTasks, billingStopRequests } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    const heartbeat = readSchedules(storage)?.billingHeartbeatTick;
    if (heartbeat === undefined) throw new Error('Expected a scheduled heartbeat');
    await storage.delete(START_ACK_KEY);
    meter.startResult = {
      success: false,
      error: { code: 'sku_not_found', message: 'Billing SKU not found' },
    };

    vi.setSystemTime(heartbeat.dueAtMs);
    await instance.alarm();
    await flushPending(pendingTasks);

    expect(billingStopRequests).toHaveLength(1);
    expect(billingStopRequests[0].billingFailure.code).toBe('BILLING_UNAVAILABLE');
    expect(readBlock(storage)).toMatchObject({ code: 'BILLING_UNAVAILABLE' });
    expect(container.running).toBe(false);
    expect(container.destroyCalls).toBe(1);
    expect(storage.map.get(BILLING_CONTEXT_KEY)).toBeDefined();
    const recovery = readSchedules(storage)?.billingHeartbeatTick;
    if (recovery === undefined) throw new Error('Expected a scheduled heartbeat recovery');

    meter.startResult = { success: true, ack: recordAck() };
    vi.setSystemTime(recovery.dueAtMs);
    await instance.alarm();
    await flushPending(pendingTasks);

    expect(storage.map.get(BILLING_CONTEXT_KEY)).toBeUndefined();
    expect(readSchedules(storage)?.billingHeartbeatTick).toBeUndefined();
  });
});

describe('ContainersBilling physical lifecycle', () => {
  it.each([
    { budget: { verdict: 'stop' as const }, code: 'INSUFFICIENT_CREDITS' },
    {
      budget: { verdict: 'stop' as const, remainingMicrodollars: -1 },
      code: 'BILLING_UNAVAILABLE',
    },
  ])('preserves the confirmed stop cause as $code', async ({ budget, code }) => {
    const { instance, meter, storage, pendingTasks, billingStopRequests } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    meter.heartbeatBudget = budget;
    vi.setSystemTime(readSchedules(storage)?.billingHeartbeatTick?.dueAtMs as number);
    await instance.alarm();
    await flushPending(pendingTasks);
    expect(billingStopRequests).toHaveLength(1);
    expect(billingStopRequests[0].billingFailure.code).toBe(code);
  });

  it('projects loose billing subjects in the native billing stop request', async () => {
    const { instance, meter, storage, pendingTasks, billingStopRequests } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    const context = storage.map.get(BILLING_CONTEXT_KEY) as Record<string, unknown>;
    storage.map.set(BILLING_CONTEXT_KEY, {
      ...context,
      subject: { ...(context.subject as object), futureSubject: 'extra' },
    });
    meter.heartbeatBudget = { verdict: 'stop' };
    vi.setSystemTime(readSchedules(storage)?.billingHeartbeatTick?.dueAtMs as number);
    await instance.alarm();
    await flushPending(pendingTasks);

    expect(billingStopRequests).toHaveLength(1);
    expect(billingStopRequests[0].billingFailure.payer).toEqual({ type: 'user', id: 'user-1' });
    expect(nativeBillingStopRequestSchema.parse(billingStopRequests[0])).toEqual(
      billingStopRequests[0]
    );
  });

  it('activates metering when an issued start becomes running during PID 1 confirmation', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-3');
    const generation = readGeneration(storage);
    const start = container.start.bind(container);
    vi.spyOn(container, 'start').mockImplementation(options => {
      start(options);
      container.running = false;
    });
    const exec = container.exec.bind(container);
    vi.spyOn(container, 'exec').mockImplementation(async cmd => {
      await Promise.resolve();
      container.running = true;
      return exec(cmd);
    });

    await expect(launch(instance, REF_A, 'standard-3')).resolves.toEqual({
      started: true,
      startSource: 'image',
    });
    await flushPending(pendingTasks);

    expect(readGeneration(storage)).toBe(generation);
    expect(readMeasurementStarted(storage)).toBe(true);
    expect(readSchedules(storage)?.billingHeartbeatTick).toMatchObject({ payload: generation });
    expect(meter.recordStartInputs).toHaveLength(1);
    expect(container.startCalls).toHaveLength(1);
  });

  it('activates metering when a resumed sleep container execs and the wrapper exec throws', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup({
      record: {
        state: 'launching',
        allocationRef: REF_A,
        stopOpId: null,
        lastSnapshot: null,
        instance: 'standard-4',
        wrapperAttempt: 'not_started',
      },
    });
    container.running = true;
    container.execHandler = cmd => {
      if (cmd[0] === 'pgrep') return execProcess(1);
      throw new Error('spawn failed');
    };
    await admit(instance, 'standard-4');

    await expect(launch(instance, REF_A, 'standard-4')).rejects.toThrow('spawn failed');
    await flushPending(pendingTasks);

    const generation = readGeneration(storage);
    expect(generation).toEqual(expect.any(String));
    expect(readMeasurementStarted(storage)).toBe(true);
    expect(readSchedules(storage)?.billingHeartbeatTick).toMatchObject({ payload: generation });
    expect(container.startCalls).toHaveLength(0);
    expect(meter.recordStartInputs).toHaveLength(1);
    expect((await instance.getState()).status).toBe('running');
  });

  it('stamps the launch time, not the admission time, on the first schedule', async () => {
    const { instance, storage, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    const admittedAt = (storage.map.get(BILLING_CONTEXT_KEY) as { usageMeasuredAtMs: number })
      .usageMeasuredAtMs;

    const launchedAt = T0 + 45_000;
    vi.setSystemTime(launchedAt);
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);

    const context = storage.map.get(BILLING_CONTEXT_KEY) as {
      measurementStarted: boolean;
      usageMeasuredAtMs: number;
    };
    // Containers never use the Vercel pin or `openIntervalBeforeCreate` path:
    // their first schedule stamps `Date.now()` at launch, not at admission.
    expect(context.measurementStarted).toBe(true);
    expect(context.usageMeasuredAtMs).toBe(launchedAt);
    expect(context.usageMeasuredAtMs).not.toBe(admittedAt);
  });

  it.each([false, true])(
    'budget stop settles owned or unowned allocation (unowned=%s)',
    async billingStopUnowned => {
      const { instance, container, storage, meter, pendingTasks, billingStopRequests } = setup({
        billingStopUnowned,
      });
      await admit(instance, 'standard-4');
      await instance.launchWrapper({
        command: supervisorStartup(),
        allocationRef: REF_A,
        env: {},
        instance: 'standard-4',
      });
      await flushPending(pendingTasks);

      const heartbeatDue = readSchedules(storage)?.billingHeartbeatTick?.dueAtMs;
      expect(heartbeatDue).toEqual(expect.any(Number));

      meter.heartbeatBudget = {
        verdict: 'stop',
        remainingMicrodollars: 0,
        minimumRequiredMicrodollars: 5_000_000,
      };
      vi.setSystemTime(heartbeatDue as number);
      await instance.alarm();

      const block = readBlock(storage);
      expect(block).toMatchObject({ remainingMicrodollars: 0 });
      expect(block?.forceStopAt).toBe((block?.blockedAt as number) + 120_000);
      expect(readSchedules(storage)?.billingForceStop).toMatchObject({
        payload: block?.generation,
        dueAtMs: block?.forceStopAt,
      });
      await flushPending(pendingTasks);
      expect(billingStopRequests).toEqual([
        {
          allocationRef: REF_A,
          billingFailure: {
            code: 'INSUFFICIENT_CREDITS',
            payer: BILLING_INPUT.subject,
            retryable: true,
            remainingMicrodollars: 0,
            minimumRequiredMicrodollars: 5_000_000,
          },
        },
      ]);
      expect(container.destroyCalls).toBe(1);
      expect(container.running).toBe(false);
      expect(readRecord(storage)).toMatchObject({
        state: 'idle',
        allocationRef: null,
        instance: 'standard-4',
        billingConfigured: true,
      });
      expect((await instance.getState()).status).toBe('stopped');

      await flushPending(pendingTasks);
      expect(meter.recordStopInputs).toHaveLength(1);
      expect(meter.recordStopInputs[0].reason).toBe('runtime_signal');

      meter.heartbeatBudget = { verdict: 'continue' };
      await expect(admit(instance, 'standard-4')).resolves.toMatchObject({ success: true });
      expect(storage.map.get(BLOCK_KEY)).toBeUndefined();
      expect(meter.recordStartInputs).toHaveLength(2);
    }
  );

  it('reports unavailable billing when a persisted legacy stop has no confirmed cause', async () => {
    const { instance, meter, storage, pendingTasks, billingStopRequests } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    const context = storage.map.get(BILLING_CONTEXT_KEY) as {
      generation: string;
      startEpochMs: number;
    };
    storage.map.set(BLOCK_KEY, {
      generation: context.generation,
      startEpochMs: context.startEpochMs,
      blockedAt: Date.now(),
      forceStopAt: Date.now() + 120_000,
    });
    meter.heartbeatBudget = { verdict: 'stop' };
    vi.setSystemTime(readSchedules(storage)?.billingHeartbeatTick?.dueAtMs as number);
    await instance.alarm();
    await flushPending(pendingTasks);
    expect(billingStopRequests[0].billingFailure.code).toBe('BILLING_UNAVAILABLE');
  });

  it('force destroys at the stored deadline when the control stop request fails', async () => {
    const { instance, container, storage, meter, pendingTasks, billingStopRequests } = setup({
      billingStopError: new Error('Control unavailable'),
    });
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    meter.heartbeatBudget = { verdict: 'stop', remainingMicrodollars: 0 };
    vi.setSystemTime(readSchedules(storage)?.billingHeartbeatTick?.dueAtMs as number);
    await instance.alarm();
    await flushPending(pendingTasks);
    expect(billingStopRequests).toHaveLength(1);
    expect(container.running).toBe(true);
    const block = readBlock(storage);
    expect(block?.forceStopAt).toBe((block?.blockedAt as number) + 120_000);
    vi.setSystemTime(block?.forceStopAt as number);
    await instance.alarm();
    await flushPending(pendingTasks);
    expect(container.destroyCalls).toBe(1);
    expect(container.running).toBe(false);
    expect(meter.recordStopInputs).toHaveLength(1);
  });

  it('keeps the block and re-arms billingForceStop when destroy stays retryable', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    await instance.launchWrapper({
      command: supervisorStartup(),
      allocationRef: REF_A,
      env: {},
      instance: 'standard-4',
    });
    await flushPending(pendingTasks);

    container.destroyBehavior = 'reject';
    const heartbeatDue = readSchedules(storage)?.billingHeartbeatTick?.dueAtMs as number;
    meter.heartbeatBudget = { verdict: 'stop', remainingMicrodollars: 0 };
    vi.setSystemTime(heartbeatDue);
    await instance.alarm();
    await flushPending(pendingTasks);

    const block = readBlock(storage);
    expect(block).toBeDefined();
    expect(readRecord(storage).state).toBe('stopping');
    expect(container.destroyCalls).toBe(1);
    expect(container.running).toBe(true);
    expect(meter.recordStopInputs).toHaveLength(0);
    expect(readSchedules(storage)?.billingForceStop).toMatchObject({
      payload: block?.generation,
      dueAtMs: block?.forceStopAt,
    });

    vi.setSystemTime(block?.forceStopAt as number);
    await expect(instance.alarm()).rejects.toThrow('Container force-destroy remained retryable');

    expect(readSchedules(storage)?.billingForceStop).toMatchObject({
      payload: block?.generation,
      dueAtMs: (block?.forceStopAt as number) + 5_000,
    });
    expect(readBlock(storage)).toEqual(block);
    // The container never stopped, so no generation may have been settled.
    expect(meter.recordStopInputs).toHaveLength(0);
  });
});

describe('ContainersBilling stop boundary', () => {
  it.each(['stop', 'forceDestroyForControlPlane'] as const)(
    'settles a two-minute running container through %s and does not settle twice',
    async method => {
      const { instance, meter, pendingTasks } = setup();
      await admit(instance, 'standard-4');
      await launch(instance, REF_A, 'standard-4');
      await flushPending(pendingTasks);

      vi.setSystemTime(T0 + 120_000);
      if (method === 'stop') await instance.stop(REF_A);
      else await instance.forceDestroyForControlPlane();
      await flushPending(pendingTasks);

      expect(meter.recordStopInputs).toHaveLength(1);
      expect(meter.recordStopInputs[0].usageSinceLast).toBe(120);
      await instance.stop(REF_A);
      await flushPending(pendingTasks);
      expect(meter.recordStopInputs).toHaveLength(1);
    }
  );

  it('settles the final interval after an acknowledged heartbeat', async () => {
    const { instance, meter, storage, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);

    vi.setSystemTime(readSchedules(storage)?.billingHeartbeatTick?.dueAtMs as number);
    await instance.alarm();
    await flushPending(pendingTasks);
    expect(meter.recordHeartbeatInputs[0].usageSinceLast).toBe(300);

    vi.setSystemTime(T0 + 450_000);
    await instance.stop(REF_A);
    await flushPending(pendingTasks);

    expect(meter.recordStopInputs[0].usageSinceLast).toBe(150);
  });

  it('uses a confirmed running boundary instead of an inferred stopped boundary', async () => {
    const { instance, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    const context = storage.map.get(BILLING_CONTEXT_KEY) as Record<string, unknown>;
    storage.map.set(BILLING_CONTEXT_KEY, { ...context, stoppedObservedAtMs: T0 });

    vi.setSystemTime(T0 + 120_000);
    await instance.stop(REF_A);
    await flushPending(pendingTasks);

    expect(meter.recordStopInputs[0].usageSinceLast).toBe(120);
  });

  it('continues measurement after a failed destroy', async () => {
    const { instance, container, meter, storage, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    container.destroyBehavior = 'reject';

    vi.setSystemTime(T0 + 120_000);
    await expect(instance.stop(REF_A)).resolves.toBe('retryable');
    await flushPending(pendingTasks);
    expect(meter.recordStopInputs).toHaveLength(0);
    expect(storage.map.get(BILLING_CONTEXT_KEY)).toHaveProperty('pendingStop', undefined);

    vi.setSystemTime(readSchedules(storage)?.billingHeartbeatTick?.dueAtMs as number);
    await instance.alarm();
    await flushPending(pendingTasks);
    expect(meter.recordHeartbeatInputs[0].usageSinceLast).toBe(300);
  });

  it('retains a controlled-stop segment during failed delivery and replay', async () => {
    const logs = vi.spyOn(console, 'log');
    const { instance, meter, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    meter.recordStopBehavior = 'reject';

    vi.setSystemTime(T0 + 120_000);
    await instance.stop(REF_A);
    await vi.runAllTimersAsync();
    await flushPending(pendingTasks);
    const pendingStop = meter.recordStopInputs[0];
    expect(pendingStop.usageSinceLast).toBe(120);

    meter.recordStopBehavior = 'ok';
    vi.setSystemTime(T0 + 600_000);
    await instance.forceDestroyForControlPlane();
    await flushPending(pendingTasks);
    expect(meter.recordStopInputs.at(-1)).toEqual(pendingStop);
    const stopLogs = logs.mock.calls
      .flat()
      .filter(
        value =>
          typeof value === 'object' &&
          value !== null &&
          'message' in value &&
          value.message === 'Container stopped'
      );
    expect(stopLogs).toHaveLength(2);
    expect(stopLogs).toEqual([
      expect.objectContaining({ lifetimeMs: 120_000 }),
      expect.objectContaining({ lifetimeMs: 120_000 }),
    ]);
  });

  it('reports the last-known-running measurement, not the observation time, for a self-stop', async () => {
    const { instance, container, storage } = setup();
    await admit(instance, 'standard-4');
    const usageMeasuredAtMs = (
      storage.map.get(BILLING_CONTEXT_KEY) as { usageMeasuredAtMs: number }
    ).usageMeasuredAtMs;

    container.running = false;
    vi.setSystemTime(T0 + 300_000);

    const state = await instance.getState();

    expect(state).toEqual({ status: 'stopped', lastChange: usageMeasuredAtMs });
    expect(state.lastChange).toBeLessThan(Date.now());
  });

  it('prefers a persisted stopped boundary over the last running measurement', async () => {
    const { instance, container, storage } = setup();
    await admit(instance, 'standard-4');
    const context = storage.map.get(BILLING_CONTEXT_KEY) as Record<string, unknown>;
    const stoppedObservedAtMs = (context.usageMeasuredAtMs as number) - 60_000;
    storage.map.set(BILLING_CONTEXT_KEY, { ...context, stoppedObservedAtMs });

    container.running = false;
    vi.setSystemTime(T0 + 300_000);

    await expect(instance.getState()).resolves.toEqual({
      status: 'stopped',
      lastChange: stoppedObservedAtMs,
    });
  });

  it('reports a finite boundary without a billing context', async () => {
    const { instance } = setup();

    const state = await instance.getState();

    expect(state.status).toBe('stopped');
    expect(Number.isFinite(state.lastChange)).toBe(true);
    expect(state.lastChange).toBeLessThanOrEqual(Date.now());
  });

  it('persists the getState boundary when a heartbeat observes a self-stop and settles there', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    const heartbeatDue = readSchedules(storage)?.billingHeartbeatTick?.dueAtMs as number;

    container.running = false;
    vi.setSystemTime(heartbeatDue);
    const observed = await instance.getState();

    await instance.alarm();
    await flushPending(pendingTasks);

    const context = storage.map.get(BILLING_CONTEXT_KEY) as {
      stoppedObservedAtMs?: number;
      usageMeasuredAtMs: number;
    };
    expect(context.stoppedObservedAtMs).toBe(observed.lastChange);
    expect(context.stoppedObservedAtMs).toBeLessThan(heartbeatDue);
    expect(meter.recordStopInputs).toHaveLength(0);

    await instance.stop(REF_A);
    await flushPending(pendingTasks);

    expect(meter.recordStopInputs).toHaveLength(1);
    expect(meter.recordStopInputs[0].usageSinceLast).toBe(
      ((context.stoppedObservedAtMs as number) - context.usageMeasuredAtMs) / 1_000
    );
    expect(meter.recordStopInputs[0].usageSinceLast).toBe(0);
  });

  it('settles a same-instance readmission at the physical stop, not the readmission time', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    const usageMeasuredAtMs = (
      storage.map.get(BILLING_CONTEXT_KEY) as { usageMeasuredAtMs: number }
    ).usageMeasuredAtMs;

    vi.setSystemTime(T0 + 60_000);
    container.running = false;
    vi.setSystemTime(T0 + 120_000);

    await expect(admit(instance, 'standard-4')).resolves.toMatchObject({ success: true });
    await flushPending(pendingTasks);

    expect(meter.recordStopInputs).toHaveLength(1);
    expect(meter.recordStopInputs[0].usageSinceLast).toBe(0);
    expect(meter.recordStopInputs[0].usageSinceLast).not.toBe(
      (Date.now() - usageMeasuredAtMs) / 1_000
    );
  });
});

describe('ContainersBilling force destroy', () => {
  it('settles through the persisted identity after a control-plane destroy and leaves an idle record', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    container.running = false;

    await instance.forceDestroyForControlPlane();
    await flushPending(pendingTasks);

    expect(container.destroyCalls).toBe(1);
    expect(readRecord(storage)).toMatchObject({
      state: 'idle',
      allocationRef: null,
      instance: 'standard-4',
      billingConfigured: true,
    });
    expect(meter.recordStopInputs).toHaveLength(1);
    expect(meter.recordStopInputs[0].service).toBe('cloud-agent-next-sandbox-containers-standard4');
  });
});

describe('ContainersBilling inert without persisted attribution', () => {
  it('keeps launch, same-ref reuse, stop, and pre-change records unchanged for legacy non-billable instances', async () => {
    for (const instanceSize of [
      LEGACY_NON_BILLABLE_INSTANCE,
      LEGACY_NON_BILLABLE_INSTANCE_ALT,
    ] as const) {
      const { instance, container, storage, meter } = setup();

      await expect(
        instance.launchWrapper({
          command: supervisorStartup(),
          allocationRef: REF_A,
          env: {},
          instance: instanceSize,
        })
      ).resolves.toEqual({ started: true, startSource: 'image' });
      expect(readRecord(storage).instance).toBe(instanceSize);
      expect(readRecord(storage).billingConfigured).toBeUndefined();
      expect(storage.map.get(SCHEDULES_KEY)).toBeUndefined();
      expect(storage.map.get(BILLING_CONTEXT_KEY)).toBeUndefined();
      expect(meter.recordStartInputs).toHaveLength(0);

      await expect(
        instance.launchWrapper({
          command: supervisorStartup(),
          allocationRef: REF_A,
          env: {},
          instance: instanceSize,
        })
      ).resolves.toEqual({ started: false, startSource: 'image' });
      expect(container.startCalls).toHaveLength(1);

      await expect(instance.getBillingRuntimeStatus()).resolves.toBeUndefined();
      await expect(instance.isBillingBlocked()).resolves.toBe(false);

      await expect(instance.stop(REF_A)).resolves.toBe('terminal');
      expect(container.destroyCalls).toBe(1);

      await expect(instance.ensureBillingAdmission(BILLING_INPUT, instanceSize)).resolves.toEqual({
        success: false,
        code: 'invalid_configuration',
        message: 'Container billing is not configured for this instance size',
      });
      expect(storage.map.get(BILLING_CONTEXT_KEY)).toBeUndefined();
      expect(meter.recordStartInputs).toHaveLength(0);
    }
  });

  it('stays inert for a billable instance that was never admitted', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup();

    await instance.launchWrapper({
      command: supervisorStartup(),
      allocationRef: REF_A,
      env: {},
      instance: 'standard-4',
    });

    expect(container.startCalls[0]).toMatchObject({ instance: 'standard-4' });
    expect(readRecord(storage).billingConfigured).toBeUndefined();
    expect(storage.map.get(SCHEDULES_KEY)).toBeUndefined();
    expect(storage.map.get(BILLING_CONTEXT_KEY)).toBeUndefined();
    expect(meter.recordStartInputs).toHaveLength(0);
    await expect(instance.getBillingRuntimeStatus()).resolves.toBeUndefined();
    await expect(instance.isBillingBlocked()).resolves.toBe(false);
    expect(pendingTasks).toHaveLength(0);
  });

  it('reconstructs a pre-change record without inventing billing identity', async () => {
    const { instance, storage } = setup({
      record: { state: 'running', allocationRef: REF_A },
    });

    await expect(instance.stop(REF_A)).resolves.toBe('terminal');

    const record = readRecord(storage);
    expect(record.state).toBe('idle');
    expect(record.allocationRef).toBeNull();
    expect(record.instance).toBeUndefined();
    expect(record.billingConfigured).toBeUndefined();
    expect(storage.map.get(SCHEDULES_KEY)).toBeUndefined();
  });
});

describe('ContainersBilling schedules', () => {
  it('keeps heartbeat and force-stop schedules independent and no-ops a stale tick', async () => {
    const { instance, storage, meter, pendingTasks } = setup();

    await instance.schedule(300, 'billingHeartbeatTick', 'gen-1');
    await instance.schedule(120, 'billingForceStop', 'gen-1');

    let schedules = readSchedules(storage) as Record<string, StoredSchedule>;
    expect(schedules.billingHeartbeatTick).toEqual({ dueAtMs: T0 + 300_000, payload: 'gen-1' });
    expect(schedules.billingForceStop).toEqual({ dueAtMs: T0 + 120_000, payload: 'gen-1' });
    expect(storage.alarm).toBe(T0 + 120_000);

    instance.deleteSchedules('billingForceStop');
    await flushPending(pendingTasks);

    schedules = readSchedules(storage) as Record<string, StoredSchedule>;
    expect(schedules.billingForceStop).toBeUndefined();
    expect(schedules.billingHeartbeatTick).toEqual({ dueAtMs: T0 + 300_000, payload: 'gen-1' });
    expect(storage.alarm).toBe(T0 + 300_000);

    await instance.schedule(120, 'billingForceStop', 'gen-1');
    instance.deleteSchedules('billingHeartbeatTick');
    await flushPending(pendingTasks);

    schedules = readSchedules(storage) as Record<string, StoredSchedule>;
    expect(schedules.billingHeartbeatTick).toBeUndefined();
    expect(schedules.billingForceStop).toEqual({ dueAtMs: T0 + 120_000, payload: 'gen-1' });

    vi.setSystemTime(T0 + 120_000);
    await instance.alarm();
    await flushPending(pendingTasks);

    expect(meter.recordHeartbeatInputs).toHaveLength(0);
    expect(meter.recordStopInputs).toHaveLength(0);
    expect(readSchedules(storage)).toEqual({});
    expect(storage.alarm).toBeUndefined();
  });
});

describe('ContainersBillingScheduler due-entry claims', () => {
  it('keeps a same-due-time replacement when the old claim completes', async () => {
    const storage = new FakeStorage();
    const pending: Promise<unknown>[] = [];
    const scheduler = new ContainersBillingScheduler({
      storage,
      setAlarm: scheduledTime => storage.setAlarm(scheduledTime),
      deleteAlarm: () => storage.deleteAlarm(),
      waitUntil: promise => {
        pending.push(promise);
      },
    });

    await scheduler.schedule(60, 'billingHeartbeatTick', 'gen-1');
    vi.setSystemTime(T0 + 60_000);
    const [claimed] = await scheduler.dueSchedules();
    expect(claimed).toEqual({
      callback: 'billingHeartbeatTick',
      dueAtMs: T0 + 60_000,
      payload: 'gen-1',
    });

    // Replace the callback at the same due time with a newer generation.
    await scheduler.schedule(0, 'billingHeartbeatTick', 'gen-2');
    await scheduler.completeDue(claimed);

    expect(readSchedules(storage)?.billingHeartbeatTick).toEqual({
      dueAtMs: T0 + 60_000,
      payload: 'gen-2',
    });
    await flushPending(pending);
  });
});

describe('ContainersBilling resumed launch activation', () => {
  it('activates the original generation when the probe is ambiguous and the container is running', async () => {
    const first = setup();
    await admit(first.instance, 'standard-4');
    const generation = readGeneration(first.storage);
    first.storage.map.set(RECORD_KEY, {
      ...readRecord(first.storage),
      state: 'launching',
      allocationRef: REF_A,
    });
    first.container.running = true;
    first.container.execHandler = () => execProcess(2);

    const resumed = setup({
      storage: first.storage,
      container: first.container,
      meter: first.meter,
    });

    await expect(launch(resumed.instance, REF_A, 'standard-4')).rejects.toThrow(
      'Wrapper probe was ambiguous'
    );
    await flushPending(resumed.pendingTasks);

    expect(readGeneration(first.storage)).toBe(generation);
    expect(readMeasurementStarted(first.storage)).toBe(true);
    expect(readSchedules(first.storage)?.billingHeartbeatTick).toMatchObject({
      payload: generation,
    });
  });

  it('activates the original generation when the resumed start takes effect then throws', async () => {
    const first = setup();
    await admit(first.instance, 'standard-4');
    const generation = readGeneration(first.storage);
    first.storage.map.set(RECORD_KEY, {
      ...readRecord(first.storage),
      state: 'launching',
      allocationRef: REF_A,
      wrapperAttempt: 'not_started',
    });
    first.container.execHandler = cmd => execProcess(cmd[0] === 'pgrep' ? 1 : 0);
    first.container.startBehavior = 'effect-then-reject';

    const resumed = setup({
      storage: first.storage,
      container: first.container,
      meter: first.meter,
    });

    await expect(launch(resumed.instance, REF_A, 'standard-4')).rejects.toThrow(
      'container start failed after taking effect'
    );
    await flushPending(resumed.pendingTasks);

    expect(first.container.running).toBe(true);
    expect(readGeneration(first.storage)).toBe(generation);
    expect(readMeasurementStarted(first.storage)).toBe(true);
    expect(readSchedules(first.storage)?.billingHeartbeatTick).toMatchObject({
      payload: generation,
    });
  });

  it('activates the stored generation for both a found adoption and an absent probe', async () => {
    for (const probeExitCode of [0, 1] as const) {
      const first = setup();
      await admit(first.instance, 'standard-4');
      const generation = readGeneration(first.storage);
      // Force the activation to be observable: a new start acknowledgement is
      // only re-sent when the stored generation is activated again.
      first.storage.map.delete(START_ACK_KEY);
      first.storage.map.set(RECORD_KEY, {
        ...readRecord(first.storage),
        state: 'launching',
        allocationRef: REF_A,
      });
      first.container.running = true;
      first.container.execHandler = () => execProcess(probeExitCode);
      const startsBefore = first.meter.recordStartInputs.length;

      const resumed = setup({
        storage: first.storage,
        container: first.container,
        meter: first.meter,
      });

      if (probeExitCode === 0) {
        await expect(launch(resumed.instance, REF_A, 'standard-4')).resolves.toEqual({
          started: true,
          startSource: 'image',
        });
        await flushPending(resumed.pendingTasks);
        expect(readRecord(first.storage)).toMatchObject({
          state: 'running',
          wrapperAttempt: 'exec_pending',
        });
      } else {
        await expect(launch(resumed.instance, REF_A, 'standard-4')).rejects.toThrow(
          'pending and no wrapper was found'
        );
        await flushPending(resumed.pendingTasks);
        expect(readRecord(first.storage)).toMatchObject({
          state: 'launching',
          wrapperAttempt: 'exec_pending',
        });
      }

      expect(first.meter.recordStartInputs.length).toBe(startsBefore + 1);
      expect(readGeneration(first.storage)).toBe(generation);
      expect(readMeasurementStarted(first.storage)).toBe(true);
      expect(readSchedules(first.storage)?.billingHeartbeatTick).toMatchObject({
        payload: generation,
      });
    }
  });

  it('adopts a found wrapper across a reconstructed pending fence without a new bun', async () => {
    const first = setup({
      record: {
        state: 'launching',
        allocationRef: REF_A,
        wrapperAttempt: 'exec_pending',
      },
    });
    first.container.running = true;

    const reconstructed = setup({
      storage: first.storage,
      container: first.container,
      meter: first.meter,
    });
    let buns = 0;
    let probes = 0;
    reconstructed.container.execHandler = cmd => {
      if (cmd[0] === 'bun') buns += 1;
      if (cmd[0] === 'pgrep') probes += 1;
      return execProcess(0);
    };

    await expect(launch(reconstructed.instance, REF_A, 'standard-3')).resolves.toEqual({
      started: true,
      startSource: 'image',
    });

    expect(probes).toBe(1);
    expect(buns).toBe(0);
    expect(readRecord(first.storage)).toMatchObject({
      state: 'running',
      allocationRef: REF_A,
      wrapperAttempt: 'exec_pending',
    });
    expect(first.meter.recordStartInputs).toHaveLength(0);
  });

  it('settles a superseded allocation before metering the launch that replaces it', async () => {
    const first = setup();
    await admit(first.instance, 'standard-4');
    await launch(first.instance, REF_A, 'standard-4');
    await flushPending(first.pendingTasks);
    const supersededGeneration = readGeneration(first.storage);
    first.storage.map.set(RECORD_KEY, {
      ...readRecord(first.storage),
      state: 'launching',
      wrapperAttempt: 'exec_pending',
    });

    const resumed = setup({
      storage: first.storage,
      container: first.container,
      meter: first.meter,
    });

    await expect(
      resumed.instance.launchWrapper({
        command: supervisorStartup(),
        allocationRef: 'ref-b',
        env: {},
        instance: 'standard-4',
      })
    ).resolves.toEqual({ started: true, startSource: 'image' });
    await flushPending(resumed.pendingTasks);

    expect(first.container.destroyCalls).toBe(1);
    expect(first.meter.recordStopInputs).toHaveLength(1);
    expect(readGeneration(first.storage)).not.toBe(supersededGeneration);
    expect(readMeasurementStarted(first.storage)).toBe(true);
    expect(readRecord(first.storage)).toMatchObject({ state: 'running', allocationRef: 'ref-b' });
  });
});

describe('ContainersBilling launch instance persistence', () => {
  it('persists the supplied instance when a pre-change running record is reused', async () => {
    const first = setup({
      record: { state: 'running', allocationRef: REF_A },
    });
    first.container.running = true;
    const reused = setup({
      storage: first.storage,
      container: first.container,
      meter: first.meter,
    });

    await expect(launch(reused.instance, REF_A, 'standard-4')).resolves.toEqual({
      started: false,
      startSource: 'image',
    });

    expect(readRecord(first.storage)).toMatchObject({ state: 'running', instance: 'standard-4' });
    expect(readRecord(first.storage).billingConfigured).toBeUndefined();
  });

  it('persists the supplied instance when a resumed sleep wrapper exec fails', async () => {
    const first = setup({
      record: {
        state: 'launching',
        allocationRef: REF_A,
        wrapperAttempt: 'not_started',
      },
    });
    first.container.running = true;
    first.container.execHandler = cmd => {
      if (cmd[0] === 'pgrep') return execProcess(1);
      throw new Error('spawn failed');
    };
    const resumed = setup({
      storage: first.storage,
      container: first.container,
      meter: first.meter,
    });

    await expect(launch(resumed.instance, REF_A, 'standard-4')).rejects.toThrow('spawn failed');

    expect(readRecord(first.storage)).toMatchObject({
      state: 'launching',
      allocationRef: REF_A,
      instance: 'standard-4',
    });
  });

  it('clears billingConfigured when a launch switches to a non-billable instance', async () => {
    const { instance, storage } = setup({
      record: {
        state: 'idle',
        allocationRef: null,
        instance: 'standard-4',
        billingConfigured: true,
      },
    });

    await launch(instance, REF_A, LEGACY_NON_BILLABLE_INSTANCE);

    expect(readRecord(storage)).toMatchObject({ instance: LEGACY_NON_BILLABLE_INSTANCE });
    expect(readRecord(storage).billingConfigured).toBeUndefined();
  });

  it('does not introduce billingConfigured when a launch switches to a billable instance', async () => {
    const { instance, storage } = setup({
      record: {
        state: 'idle',
        allocationRef: null,
        instance: LEGACY_NON_BILLABLE_INSTANCE,
      },
    });

    await launch(instance, REF_A, 'standard-4');

    expect(readRecord(storage)).toMatchObject({ instance: 'standard-4' });
    expect(readRecord(storage).billingConfigured).toBeUndefined();
    await expect(instance.getBillingRuntimeStatus()).resolves.toBeUndefined();
  });
});

describe('ContainersBilling identity replacement', () => {
  it('keeps the persisted identity when the old generation cannot settle', async () => {
    const first = setup();
    await admit(first.instance, 'standard-3');
    await launch(first.instance, REF_A, 'standard-3');
    await flushPending(first.pendingTasks);
    const generation = readGeneration(first.storage);
    first.meter.recordStopBehavior = 'reject';

    const second = setup({ storage: first.storage, meter: first.meter });
    const result = await second.instance.ensureBillingAdmission(BILLING_INPUT, 'standard-4');
    await vi.runAllTimersAsync();
    await flushPending(second.pendingTasks);

    expect(result).toMatchObject({ success: false, code: 'meter_unavailable' });
    expect(readRecord(first.storage).instance).toBe('standard-3');
    expect(readGeneration(first.storage)).toBe(generation);
    expect(first.meter.recordStopInputs.length).toBeGreaterThan(0);
    expect(
      first.meter.recordStopInputs.every(
        input => input.service === 'cloud-agent-next-sandbox-containers-standard3'
      )
    ).toBe(true);
    expect(
      first.meter.recordStartInputs.every(
        input => input.service !== 'cloud-agent-next-sandbox-containers-standard4'
      )
    ).toBe(true);
  });

  it('ends the old generation at the persisted physical-stop boundary before admitting the replacement', async () => {
    const first = setup();
    await admit(first.instance, 'standard-3');
    await launch(first.instance, REF_A, 'standard-3');
    await flushPending(first.pendingTasks);
    const heartbeatDue = readSchedules(first.storage)?.billingHeartbeatTick?.dueAtMs as number;

    // Physically stop the container, then let a heartbeat observe the stop
    // without running the final settlement.
    first.container.running = false;
    vi.setSystemTime(heartbeatDue);
    await first.instance.alarm();
    await flushPending(first.pendingTasks);

    expect(first.meter.recordStopInputs).toHaveLength(0);
    const stoppedContext = first.storage.map.get(BILLING_CONTEXT_KEY) as {
      stoppedObservedAtMs?: number;
      usageMeasuredAtMs: number;
    };
    expect(stoppedContext.stoppedObservedAtMs).toBe(stoppedContext.usageMeasuredAtMs);
    expect(stoppedContext.stoppedObservedAtMs).not.toBe(heartbeatDue);

    const replacementAt = heartbeatDue + 60_000;
    vi.setSystemTime(replacementAt);
    const second = setup({
      storage: first.storage,
      container: first.container,
      meter: first.meter,
    });

    await expect(
      second.instance.ensureBillingAdmission(BILLING_INPUT, 'standard-4')
    ).resolves.toMatchObject({ success: false, code: 'meter_unavailable' });
    await flushPending(second.pendingTasks);

    expect(first.meter.recordStopInputs).toHaveLength(1);
    expect(first.meter.recordStopInputs[0].service).toBe(
      'cloud-agent-next-sandbox-containers-standard3'
    );
    // The final segment ends at the last observed running measurement, not the
    // later replacement request.
    expect(first.meter.recordStopInputs[0].usageSinceLast).toBe(0);
    expect(first.meter.recordStopInputs[0].usageSinceLast).not.toBe(
      (replacementAt - stoppedContext.usageMeasuredAtMs) / 1_000
    );

    await expect(
      second.instance.ensureBillingAdmission(BILLING_INPUT, 'standard-4')
    ).resolves.toMatchObject({ success: true });
    expect(readRecord(first.storage).instance).toBe('standard-4');
    const starts = first.meter.recordStartInputs;
    expect(starts[starts.length - 1].service).toBe('cloud-agent-next-sandbox-containers-standard4');
  });

  it('settles the old generation through its own service before admitting the new identity', async () => {
    const first = setup();
    await admit(first.instance, 'standard-3');
    await launch(first.instance, REF_A, 'standard-3');
    await flushPending(first.pendingTasks);
    const generation = readGeneration(first.storage);

    const second = setup({ storage: first.storage, meter: first.meter });
    await expect(
      second.instance.ensureBillingAdmission(BILLING_INPUT, 'standard-4')
    ).resolves.toMatchObject({ success: false, code: 'meter_unavailable' });
    await flushPending(second.pendingTasks);

    expect(readRecord(first.storage).instance).toBe('standard-3');
    expect(readGeneration(first.storage)).not.toBe(generation);
    expect(first.meter.recordStopInputs).toHaveLength(1);
    expect(first.meter.recordStopInputs[0].service).toBe(
      'cloud-agent-next-sandbox-containers-standard3'
    );

    await expect(
      second.instance.ensureBillingAdmission(BILLING_INPUT, 'standard-4')
    ).resolves.toMatchObject({ success: true });
    expect(readRecord(first.storage).instance).toBe('standard-4');
    const starts = first.meter.recordStartInputs;
    expect(starts[starts.length - 1].service).toBe('cloud-agent-next-sandbox-containers-standard4');
  });

  it('refuses an identity change while the old run is still physically running', async () => {
    const first = setup();
    await admit(first.instance, 'standard-3');
    await launch(first.instance, REF_A, 'standard-3');
    await flushPending(first.pendingTasks);

    const second = setup({
      storage: first.storage,
      container: first.container,
      meter: first.meter,
    });
    second.container.running = true;

    await expect(
      second.instance.ensureBillingAdmission(BILLING_INPUT, 'standard-4')
    ).resolves.toMatchObject({
      success: false,
      code: 'meter_unavailable',
      message: expect.stringContaining('waiting for the previous run to stop'),
    });
    expect(readRecord(first.storage).instance).toBe('standard-3');
    expect(first.meter.recordStopInputs).toHaveLength(0);
  });

  it('does not deadlock admission, heartbeat and stop when the old generation settles', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-3');
    await launch(instance, REF_A, 'standard-3');
    await flushPending(pendingTasks);
    const generation = readGeneration(storage);
    const heartbeatDue = readSchedules(storage)?.billingHeartbeatTick?.dueAtMs as number;

    vi.setSystemTime(heartbeatDue);
    meter.heartbeatBudget = { verdict: 'stop', remainingMicrodollars: 0 };
    meter.deferNextHeartbeat();
    const heartbeatEntered = meter.waitForHeartbeat();
    const heartbeatRun = instance.alarm();
    await heartbeatEntered;

    container.running = false;

    // Admission must not hold the DO queue while awaiting settlement: the
    // outstanding heartbeat needs that queue for its stop, so holding both is a
    // circular wait.
    const deadline = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('billing settlement deadlock')), 1_000)
    );
    deadline.catch(() => {});

    const admission = instance.ensureBillingAdmission(BILLING_INPUT, 'standard-4');
    const admissionOutcome = Promise.race([admission, deadline]);
    let admissionSettled = false;
    void admission.then(
      () => {
        admissionSettled = true;
      },
      () => {
        admissionSettled = true;
      }
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(admissionSettled).toBe(true);
    await expect(admissionOutcome).resolves.toMatchObject({
      success: false,
      code: 'meter_unavailable',
    });
    expect(readRecord(storage).instance).toBe('standard-3');
    expect(readGeneration(storage)).toBe(generation);

    meter.releaseDeferredHeartbeat();
    const continuation = (async () => {
      await Promise.all([heartbeatRun, admission]);
      await flushPending(pendingTasks);

      // The old generation settles through its own service before any
      // replacement identity is admitted.
      expect(meter.recordStopInputs).toHaveLength(1);
      expect(meter.recordStopInputs[0].service).toBe(
        'cloud-agent-next-sandbox-containers-standard3'
      );
      expect(readRecord(storage).instance).toBe('standard-3');

      await expect(
        instance.ensureBillingAdmission(BILLING_INPUT, 'standard-4')
      ).resolves.toMatchObject({
        success: true,
      });
      expect(readRecord(storage).instance).toBe('standard-4');
      return true;
    })();

    // Observe the bounded promise before advancing timers: the deadline rejects
    // while the timers run, so the rejection must already have a handler or
    // Vitest reports an unhandled rejection. The observation resolves on both
    // outcomes and rethrows the deadline error after the timers have run.
    const bounded = Promise.race([continuation, deadline]);
    const boundedOutcome = bounded.then(
      () => undefined,
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const deadlineError = await boundedOutcome;
    if (deadlineError !== undefined) throw deadlineError;
  });

  it('re-delivers the retained pending stop unchanged after a stop failure and meter recovery', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-3');
    await launch(instance, REF_A, 'standard-3');
    await flushPending(pendingTasks);

    vi.setSystemTime(T0 + 60_000);
    container.running = false;
    meter.recordStopBehavior = 'reject';
    await instance.stop(REF_A);
    await vi.runAllTimersAsync();
    await flushPending(pendingTasks);

    const retained = storage.map.get(BILLING_CONTEXT_KEY) as {
      pendingStop?: { seq: number; usageSinceLast: number };
    };
    expect(retained.pendingStop).toBeDefined();
    const failedStops = [...meter.recordStopInputs];
    expect(failedStops.length).toBeGreaterThan(0);
    const failedStop = failedStops[failedStops.length - 1];
    expect(failedStop.service).toBe('cloud-agent-next-sandbox-containers-standard3');
    expect(failedStop.usageSinceLast).toBe(retained.pendingStop?.usageSinceLast);

    meter.recordStopBehavior = 'ok';
    const reconstructed = setup({ storage, container, meter });

    await expect(
      reconstructed.instance.ensureBillingAdmission(BILLING_INPUT, 'standard-4')
    ).resolves.toMatchObject({ success: false, code: 'meter_unavailable' });
    await flushPending(reconstructed.pendingTasks);

    expect(meter.recordStopInputs).toHaveLength(failedStops.length + 1);
    const recoveredStop = meter.recordStopInputs[meter.recordStopInputs.length - 1];
    expect(recoveredStop.seq).toBe(failedStop.seq);
    expect(recoveredStop.usageSinceLast).toBe(failedStop.usageSinceLast);
    expect(recoveredStop.service).toBe('cloud-agent-next-sandbox-containers-standard3');

    await expect(
      reconstructed.instance.ensureBillingAdmission(BILLING_INPUT, 'standard-4')
    ).resolves.toMatchObject({ success: true });
    expect(readRecord(storage).instance).toBe('standard-4');
    const starts = meter.recordStartInputs;
    expect(starts[starts.length - 1].service).toBe('cloud-agent-next-sandbox-containers-standard4');
  });
  it('clears a stale billing flag when the identity is replaced with a non-billable instance', async () => {
    const { instance, storage, pendingTasks } = setup();
    await admit(instance, 'standard-4');

    // The switch is refused until the old generation settles, so retry after it lands.
    await expect(
      instance.configureBilling(BILLING_INPUT, LEGACY_NON_BILLABLE_INSTANCE)
    ).rejects.toThrow('Container billing identity change refused');
    await flushPending(pendingTasks);

    await instance.configureBilling(BILLING_INPUT, LEGACY_NON_BILLABLE_INSTANCE);

    expect(readRecord(storage).instance).toBe(LEGACY_NON_BILLABLE_INSTANCE);
    expect(readRecord(storage).billingConfigured).toBeUndefined();
  });
});

describe('ContainersBilling durable alarm dispatch', () => {
  it('keeps a due schedule across a pre-dispatch failure and dispatches it on retry', async () => {
    const first = setup();
    await admit(first.instance, 'standard-4');
    await launch(first.instance, REF_A, 'standard-4');
    await flushPending(first.pendingTasks);
    const generation = readGeneration(first.storage);
    const heartbeatDue = readSchedules(first.storage)?.billingHeartbeatTick?.dueAtMs as number;

    first.storage.failNextGet(RECORD_KEY);
    vi.setSystemTime(heartbeatDue);
    await expect(first.instance.alarm()).rejects.toThrow('storage read failed');

    expect(readSchedules(first.storage)?.billingHeartbeatTick).toMatchObject({
      payload: generation,
    });

    const second = setup({
      storage: first.storage,
      container: first.container,
      meter: first.meter,
    });
    await second.instance.alarm();
    await flushPending(second.pendingTasks);

    expect(first.meter.recordHeartbeatInputs).toHaveLength(1);
    expect(readSchedules(first.storage)?.billingHeartbeatTick).toMatchObject({
      payload: generation,
    });
  });

  it('keeps the replacement schedule armed by the dispatched callback', async () => {
    const { instance, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    const heartbeatDue = readSchedules(storage)?.billingHeartbeatTick?.dueAtMs as number;

    vi.setSystemTime(heartbeatDue);
    await instance.alarm();
    await flushPending(pendingTasks);

    expect(meter.recordHeartbeatInputs).toHaveLength(1);
    expect(readSchedules(storage)?.billingHeartbeatTick).toMatchObject({
      payload: readGeneration(storage),
      dueAtMs: (heartbeatDue as number) + 300_000,
    });
  });
});

describe('ContainersBilling heartbeat timeout resilience', () => {
  it('keeps a transient heartbeat timeout off the alarm and redelivers the same segment on recovery', async () => {
    const { instance, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    const heartbeatDue = readSchedules(storage)?.billingHeartbeatTick?.dueAtMs as number;

    let heartbeatHangs = true;
    vi.spyOn(meter, 'recordHeartbeat').mockImplementation(async input => {
      meter.recordHeartbeatInputs.push(input);
      if (heartbeatHangs) return new Promise<HeartbeatAck>(() => {});
      return { ...recordAck(), budget: { verdict: 'continue' } };
    });

    vi.setSystemTime(heartbeatDue);
    const alarmRun = instance.alarm();
    await vi.advanceTimersByTimeAsync(31_000);
    await expect(alarmRun).resolves.toBeUndefined();
    await flushPending(pendingTasks);

    const pending = storage.map.get(BILLING_CONTEXT_KEY) as {
      pendingHeartbeat?: { seq: number; usageSinceLast: number };
    };
    expect(pending.pendingHeartbeat).toMatchObject({ seq: 1, usageSinceLast: 300 });
    expect(meter.recordHeartbeatInputs).toHaveLength(3);
    const nextDue = readSchedules(storage)?.billingHeartbeatTick?.dueAtMs as number;
    expect(readSchedules(storage)?.billingHeartbeatTick).toMatchObject({
      payload: readGeneration(storage),
    });
    expect(nextDue).toBeGreaterThan(heartbeatDue);

    heartbeatHangs = false;
    vi.setSystemTime(nextDue);
    await instance.alarm();
    await flushPending(pendingTasks);

    expect(meter.recordHeartbeatInputs).toHaveLength(4);
    const first = meter.recordHeartbeatInputs[0];
    const redelivery = meter.recordHeartbeatInputs[3];
    expect(redelivery.seq).toBe(first.seq);
    expect(redelivery.usageSinceLast).toBe(first.usageSinceLast);
    expect(redelivery.idempotencyKey).toBe(first.idempotencyKey);
    const advanced = storage.map.get(BILLING_CONTEXT_KEY) as {
      pendingHeartbeat?: unknown;
      nextSeq: number;
    };
    expect(advanced.pendingHeartbeat).toBeUndefined();
    expect(advanced.nextSeq).toBe(2);
  });

  it('bounds a persistent heartbeat timeout across ticks without abandoning the running generation', async () => {
    const { instance, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    vi.spyOn(meter, 'recordHeartbeat').mockImplementation(async input => {
      meter.recordHeartbeatInputs.push(input);
      return new Promise<HeartbeatAck>(() => {});
    });

    for (let tick = 0; tick < 3; tick += 1) {
      const due = readSchedules(storage)?.billingHeartbeatTick?.dueAtMs as number;
      vi.setSystemTime(due);
      const alarmRun = instance.alarm();
      await vi.advanceTimersByTimeAsync(31_000);
      await expect(alarmRun).resolves.toBeUndefined();
      await flushPending(pendingTasks);
    }

    expect(meter.recordHeartbeatInputs).toHaveLength(9);
    expect(meter.recordHeartbeatInputs.every(input => input.seq === 1)).toBe(true);
    expect(meter.recordHeartbeatInputs.every(input => input.usageSinceLast === 300)).toBe(true);
    const context = storage.map.get(BILLING_CONTEXT_KEY) as {
      pendingHeartbeat?: { seq: number };
      nextSeq: number;
    };
    expect(context.pendingHeartbeat).toMatchObject({ seq: 1 });
    expect(context.nextSeq).toBe(1);
    expect(readGeneration(storage)).toBeDefined();
    expect(readSchedules(storage)?.billingHeartbeatTick).toBeDefined();
  });

  it('abandons a stopped generation through the alarm after persistent stop timeouts', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    vi.spyOn(meter, 'recordStop').mockImplementation(async input => {
      meter.recordStopInputs.push(input);
      return new Promise<RecordAck>(() => {});
    });

    container.running = false;
    for (let tick = 0; tick < 20 && readGeneration(storage) !== undefined; tick += 1) {
      const due = readSchedules(storage)?.billingHeartbeatTick?.dueAtMs;
      if (due === undefined) break;
      vi.setSystemTime(due);
      const alarmRun = instance.alarm();
      await vi.advanceTimersByTimeAsync(31_000);
      await expect(alarmRun).resolves.toBeUndefined();
      await flushPending(pendingTasks);
    }

    expect(storage.map.has(BILLING_CONTEXT_KEY)).toBe(false);
    expect(readSchedules(storage)?.billingHeartbeatTick).toBeUndefined();
    expect(meter.recordStopInputs.length).toBeGreaterThan(0);
    expect(meter.recordStopInputs.every(input => input.seq === 1)).toBe(true);
  });
});

describe('ContainersBilling schedule cancellation', () => {
  it('cancels synchronously in memory and durably, leaving other callbacks scheduled', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);

    container.destroyBehavior = 'reject';
    const heartbeatDue = readSchedules(storage)?.billingHeartbeatTick?.dueAtMs as number;
    meter.heartbeatBudget = { verdict: 'stop', remainingMicrodollars: 0 };
    vi.setSystemTime(heartbeatDue);
    await instance.alarm();
    await flushPending(pendingTasks);

    const block = readBlock(storage);
    expect(block).toBeDefined();
    const forceStopDue = block?.forceStopAt as number;
    expect(readSchedules(storage)?.billingForceStop).toBeDefined();
    expect(container.destroyCalls).toBe(1);

    storage.pauseNextPut();
    instance.deleteSchedules('billingForceStop');

    vi.setSystemTime(forceStopDue);
    await instance.alarm();

    expect(container.destroyCalls).toBe(1);
    expect(readSchedules(storage)?.billingForceStop).toBeDefined();

    storage.resumePausedPuts();
    await flushPending(pendingTasks);

    expect(readSchedules(storage)?.billingForceStop).toBeUndefined();
    expect(readSchedules(storage)?.billingHeartbeatTick).toBeDefined();

    setup({ storage, container, meter });
    expect(readSchedules(storage)?.billingForceStop).toBeUndefined();
    expect(readSchedules(storage)?.billingHeartbeatTick).toBeDefined();
  });
});

describe('ContainersBilling inert pre-change records', () => {
  it('stays inert for pre-change running reuse and resumed launch records', async () => {
    const reuse = setup({
      record: { state: 'running', allocationRef: REF_A },
    });
    reuse.container.running = true;
    await expect(launch(reuse.instance, REF_A, 'standard-3')).resolves.toEqual({
      started: false,
      startSource: 'image',
    });
    expect(readRecord(reuse.storage).billingConfigured).toBeUndefined();
    expect(reuse.storage.map.get(SCHEDULES_KEY)).toBeUndefined();
    expect(reuse.storage.map.get(BILLING_CONTEXT_KEY)).toBeUndefined();
    expect(reuse.meter.recordStartInputs).toHaveLength(0);

    const resumed = setup({
      record: { state: 'launching', allocationRef: REF_A },
    });
    resumed.container.running = true;
    resumed.container.execHandler = () => execProcess(0);
    await expect(launch(resumed.instance, REF_A, 'standard-3')).resolves.toEqual({
      started: true,
      startSource: 'image',
    });
    expect(readRecord(resumed.storage).state).toBe('running');
    expect(readRecord(resumed.storage).wrapperAttempt).toBe('exec_pending');
    expect(readRecord(resumed.storage).instance).toBeUndefined();
    expect(readRecord(resumed.storage).billingConfigured).toBeUndefined();
    expect(resumed.storage.map.get(SCHEDULES_KEY)).toBeUndefined();
    expect(resumed.storage.map.get(BILLING_CONTEXT_KEY)).toBeUndefined();
    expect(resumed.meter.recordStartInputs).toHaveLength(0);
  });

  it('keeps the original identity for heartbeat, status, and settlement after reconstruction', async () => {
    const first = setup();
    await admit(first.instance, 'standard-4');
    await launch(first.instance, REF_A, 'standard-4');
    await flushPending(first.pendingTasks);
    const generation = readGeneration(first.storage);

    const second = setup({
      storage: first.storage,
      container: first.container,
      meter: first.meter,
    });

    await expect(second.instance.getBillingRuntimeStatus()).resolves.toMatchObject({
      sandboxClassName: 'SandboxContainersStandard4',
      running: true,
    });
    await expect(
      second.instance.ensureBillingAdmission(BILLING_INPUT, 'standard-4')
    ).resolves.toMatchObject({ success: true });

    const heartbeatDue = readSchedules(first.storage)?.billingHeartbeatTick?.dueAtMs as number;
    vi.setSystemTime(heartbeatDue);
    await second.instance.alarm();
    await flushPending(second.pendingTasks);

    expect(first.meter.recordHeartbeatInputs).toHaveLength(1);
    expect(first.meter.recordHeartbeatInputs[0].service).toBe(
      'cloud-agent-next-sandbox-containers-standard4'
    );

    await second.instance.stop(REF_A);
    await flushPending(second.pendingTasks);

    expect(first.meter.recordStopInputs[0].service).toBe(
      'cloud-agent-next-sandbox-containers-standard4'
    );
    expect(generation).toEqual(expect.any(String));
  });
});

describe('ContainersBilling stale generations', () => {
  it('no-ops a stale heartbeat after its generation was settled', async () => {
    const { instance, container, storage, meter, pendingTasks } = setup();
    await admit(instance, 'standard-4');
    await launch(instance, REF_A, 'standard-4');
    await flushPending(pendingTasks);
    const generation = readGeneration(storage);

    await instance.stop(REF_A);
    await flushPending(pendingTasks);
    const stopsAfterSettlement = meter.recordStopInputs.length;
    expect(stopsAfterSettlement).toBe(1);

    await instance.schedule(0, 'billingHeartbeatTick', generation);

    const reconstructed = setup({ storage, container, meter });
    vi.setSystemTime(T0 + 1);
    await expect(reconstructed.instance.alarm()).resolves.toBeUndefined();
    await flushPending(reconstructed.pendingTasks);

    expect(meter.recordHeartbeatInputs).toHaveLength(0);
    expect(meter.recordStopInputs).toHaveLength(stopsAfterSettlement);
  });

  it('keeps distinct generation payloads when a callback replaces its schedule', async () => {
    const { instance, storage } = setup();
    await instance.schedule(120, 'billingForceStop', 'gen-force');
    await instance.schedule(300, 'billingHeartbeatTick', 'gen-heartbeat');
    await instance.schedule(60, 'billingForceStop', 'gen-force-next');

    const schedules = readSchedules(storage) as Record<string, StoredSchedule>;
    expect(schedules.billingForceStop).toEqual({ dueAtMs: T0 + 60_000, payload: 'gen-force-next' });
    expect(schedules.billingHeartbeatTick).toEqual({
      dueAtMs: T0 + 300_000,
      payload: 'gen-heartbeat',
    });
  });
});
