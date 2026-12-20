import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AllocationModule from './allocation.js';
import type * as DiagnosticsModule from '../../sandbox-control/diagnostics.js';
import type * as NativeBillingAdmissionModule from './native-billing-admission.js';
import type * as ProviderLifecycleModule from './provider-lifecycle.js';
import type * as RoutesModule from './routes.js';
import type * as WorkspaceArtifactsModule from './workspace-artifacts.js';
import type * as WorkspaceGrantModule from './workspace-grant.js';
import type * as WorkspaceSnapshotModule from './workspace-snapshot.js';
import type * as WorkspaceSpecModule from './workspace-spec.js';
import type * as WorkspaceStopModule from './workspace-stop.js';
import type * as WorkspaceTeardownModule from './workspace-teardown.js';
import { initialAllocationState } from './allocation.js';
import { MAINTENANCE_ALARM_AT_KEY } from '../socket-alarm.js';
import { armSandboxAlarm, armSandboxAlarmBy } from './sandbox-alarm.js';

const control = vi.hoisted(() => {
  const c = {
    gate: null as Promise<void> | null,
    entered: null as Promise<void> | null,
    gateResolve: undefined as (() => void) | undefined,
    enteredResolve: undefined as (() => void) | undefined,
    routeDeadline: null as number | null,
    routeDeadlines: [] as (number | null)[],
  };
  return c;
});

vi.mock('./allocation.js', async importOriginal => ({
  ...(await importOriginal<typeof AllocationModule>()),
  nextAllocationAlarmAt: () => null,
}));
vi.mock('./routes.js', async importOriginal => ({
  ...(await importOriginal<typeof RoutesModule>()),
  earliestRouteDeadlineAt: async () => {
    const deadline =
      control.routeDeadlines.length > 0 ? control.routeDeadlines.shift() : control.routeDeadline;
    if (control.gate !== null) {
      const gate = control.gate;
      control.gate = null;
      control.enteredResolve?.();
      await gate;
    }
    return deadline;
  },
  listRoutes: async () => [],
  routeRetryAllowed: async () => false,
  failExpiredRoutes: async () => {},
}));
vi.mock('./workspace-snapshot.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceSnapshotModule>()),
  readWorkspaceSnapshotAllocation: () => undefined,
  liveWorkspaceRoutes: () => [],
  workspaceSnapshotRouteEligible: () => true,
  workspaceSnapshotRoutesEligible: () => true,
  workspaceSnapshotIdleAt: () => 0,
}));
vi.mock('./native-billing-admission.js', async importOriginal => ({
  ...(await importOriginal<typeof NativeBillingAdmissionModule>()),
  storedNativeBillingAdmissionDeadlineAt: async () => undefined,
}));
vi.mock('./workspace-stop.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceStopModule>()),
  factoryWorkspaceStopAt: () => null,
  workspaceLeaseStopAt: () => null,
  workspaceReconnectAt: () => null,
}));
vi.mock('./workspace-artifacts.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceArtifactsModule>()),
  nextWorkspaceArtifactOrphanSweepAt: () => null,
}));
vi.mock('./workspace-spec.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceSpecModule>()),
  isSandboxV1Workspace: () => false,
  readWorkspaceSpec: () => null,
  workspacePrepareDeadlineAt: () => null,
  requiresSandboxV1: () => false,
  workspaceMutable: () => false,
}));
vi.mock('./workspace-teardown.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceTeardownModule>()),
  workspaceDeletionRetryAt: async () => null,
}));
vi.mock('./workspace-grant.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceGrantModule>()),
  readWorkspacePrepareGrant: () => undefined,
}));
vi.mock('./provider-lifecycle.js', async importOriginal => ({
  ...(await importOriginal<typeof ProviderLifecycleModule>()),
  providerDeadline: async () => undefined,
}));
vi.mock('../../sandbox-control/diagnostics.js', async importOriginal => ({
  ...(await importOriginal<typeof DiagnosticsModule>()),
  logAlarmSchedule: () => {},
  logControlDiagnostic: () => {},
}));

function blockNextRouteDeadline(): { entered: Promise<void>; release: () => void } {
  control.gate = new Promise<void>(resolve => {
    control.gateResolve = resolve;
  });
  control.entered = new Promise<void>(resolve => {
    control.enteredResolve = resolve;
  });
  return {
    entered: control.entered,
    release: () => control.gateResolve?.(),
  };
}

function createStorage(initialAlarm: number | null = null) {
  const entries = new Map<string, unknown>();
  let alarm = initialAlarm;
  return {
    kv: {
      get: (key: string) => entries.get(key),
      put: (key: string, value: unknown) => {
        entries.set(key, value);
      },
      delete: (key: string) => {
        entries.delete(key);
      },
    },
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
    alarm: () => alarm,
  };
}

function createPlatform() {
  return {
    sandboxId: 'sbx__alarm_race',
    timers: () => ({ idleMs: 1_000 }),
  };
}

function createOwners() {
  return {
    status: { alarmAt: () => null },
    provider: {
      durable: () => false,
      adapter: () => ({ workspaceSnapshots: undefined }),
    },
    credentials: {
      nextRenewalAt: () => null,
      readyRetryAt: () => null,
    },
    wrapper: {
      bound: () => null,
      earliestHelloDeadlineAt: () => null,
    },
    prepare: { dispatching: () => false },
    teardown: {
      retained: () => undefined,
      release: () => undefined,
    },
    sessions: { nextStopAt: () => null },
    processes: { nextWorkspaceProcessSignalAt: () => null },
    workspaceScm: { renewalAt: () => null },
    routes: { context: () => ({}) },
  };
}

function createState() {
  return { ...initialAllocationState(), kind: 'stopped' as const };
}

describe('sandbox alarm serialization', () => {
  beforeEach(() => {
    control.gate = null;
    control.entered = null;
    control.routeDeadline = null;
    control.routeDeadlines = [];
  });

  it('does not delete an alarm armed while a concurrent arm computes no remaining work', async () => {
    const { entered, release } = blockNextRouteDeadline();
    const storage = createStorage(null);
    const arm = armSandboxAlarm(
      createPlatform() as never,
      storage as never,
      {} as never,
      createOwners() as never,
      new Map(),
      createState()
    );
    await entered;
    const urgentAt = Date.now() + 1_000;
    const urgent = armSandboxAlarmBy(storage as never, urgentAt);
    release();
    await Promise.all([arm, urgent]);

    expect(storage.alarm()).toBe(urgentAt);
    expect(storage.kv.get(MAINTENANCE_ALARM_AT_KEY)).toBe(urgentAt);
  });

  it('does not delete an alarm armed by a concurrent arm while another computes no remaining work', async () => {
    const { entered, release } = blockNextRouteDeadline();
    const urgentAt = Date.now() + 1_000;
    control.routeDeadlines.push(null, urgentAt);
    const storage = createStorage(null);
    const platform = createPlatform() as never;
    const owners = createOwners() as never;
    const state = createState();
    const first = armSandboxAlarm(
      platform,
      storage as never,
      {} as never,
      owners,
      new Map(),
      state
    );
    await entered;
    const urgent = armSandboxAlarm(
      platform,
      storage as never,
      {} as never,
      owners,
      new Map(),
      state
    );
    release();
    await Promise.all([first, urgent]);

    expect(storage.alarm()).toBe(urgentAt);
    expect(storage.kv.get(MAINTENANCE_ALARM_AT_KEY)).toBe(urgentAt);
  });
});
