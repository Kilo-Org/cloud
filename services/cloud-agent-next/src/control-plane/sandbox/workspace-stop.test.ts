import { describe, expect, it } from 'vitest';
import { initialAllocationState, type AllocationState } from './allocation.js';
import { stopGate } from './workspace-stop.js';

type Facts = Parameters<typeof stopGate>[0];

const NOW = 1_000_000;
const RECONNECT_MS = 60_000;
const WORKSPACE_ID = 'worktree_ws';
const DIRECTORY = '/workspace';

const connected: AllocationState = {
  ...initialAllocationState(),
  kind: 'connected',
  allocationId: 'alloc-1',
  connectionId: 'conn-1',
  providerRef: 'i-1',
  lastFrameAt: NOW - 1_000,
  lastActivityAt: NOW - 1_000,
};

const disconnected: AllocationState = { ...connected, kind: 'disconnected' };

/** A stopped allocation whose provider stop was never confirmed. */
const unconfirmed: AllocationState = {
  ...initialAllocationState(),
  allocationId: 'alloc-1',
  unconfirmedProviderRef: 'i-1',
};

const retainedDisk = { providerRef: 'i-1', allocationId: 'alloc-1' };

/** An explicit Stop of a connected, idle, ready workspace on durable compute. */
function facts(overrides: Partial<Facts> = {}): Facts {
  return {
    reason: { kind: 'explicit' },
    state: connected,
    workspace: {
      workspaceId: WORKSPACE_ID,
      desiredState: 'ready',
      lastError: null,
      spec: { directory: DIRECTORY },
    },
    retainedDisk: undefined,
    disk: {
      allocationId: 'alloc-1',
      prepared: true,
      owner: { workspaceId: WORKSPACE_ID, directory: DIRECTORY },
    },
    now: NOW,
    reconnectMs: RECONNECT_MS,
    idleDue: false,
    durable: true,
    stopsVerified: true,
    pendingRequests: 0,
    uploads: 0,
    liveProcesses: 0,
    ...overrides,
  };
}

function workspace(overrides: Partial<NonNullable<Facts['workspace']>>) {
  return { ...facts().workspace!, ...overrides };
}

describe('stopGate', () => {
  it.each<[string, Partial<Facts>, string]>([
    ['captures an idle connected workspace', {}, 'capture'],
    ['refuses a missing workspace', { workspace: null }, 'refused'],
    [
      'refuses a deleted workspace before an already-stopped answer',
      {
        workspace: workspace({ desiredState: 'deleted' }),
        state: { ...connected, kind: 'stopped' },
      },
      'refused',
    ],
    [
      'refuses an expired reconnect when the allocation reconnected since',
      { reason: { kind: 'reconnect', expired: disconnected }, state: connected },
      'refused',
    ],
    [
      'refuses a lease stop for another allocation',
      { reason: { kind: 'lease', allocationId: 'alloc-0' } },
      'refused',
    ],
    [
      'resumes an unconfirmed verified stop on an explicit Stop',
      { state: unconfirmed, retainedDisk },
      'resume',
    ],
    [
      'refuses to resume for an idle stop',
      { state: unconfirmed, retainedDisk, reason: { kind: 'idle' }, idleDue: true },
      'refused',
    ],
    [
      'refuses to resume for an expired reconnect',
      {
        state: { ...disconnected, unconfirmedProviderRef: 'i-1' },
        retainedDisk,
        reason: {
          kind: 'reconnect',
          expired: { ...disconnected, unconfirmedProviderRef: 'i-1' },
        },
      },
      'refused',
    ],
    [
      'refuses to resume when the provider cannot stop a verified disk',
      { state: unconfirmed, retainedDisk, stopsVerified: false },
      'refused',
    ],
    [
      'refuses to resume a disk the last verified stop did not retain',
      { state: unconfirmed, retainedDisk: { ...retainedDisk, providerRef: 'i-0' } },
      'refused',
    ],
    [
      'refuses to resume when the disk record moved to another allocation',
      {
        state: unconfirmed,
        retainedDisk,
        disk: { ...facts().disk!, allocationId: 'alloc-2' },
      },
      'refused',
    ],
    [
      'refuses to resume a disk another workspace owns',
      {
        state: unconfirmed,
        retainedDisk,
        disk: {
          ...facts().disk!,
          owner: { ...facts().disk!.owner, workspaceId: 'worktree_other' },
        },
      },
      'refused',
    ],
    [
      'refuses to resume a disk recorded for another directory',
      {
        state: unconfirmed,
        retainedDisk,
        disk: { ...facts().disk!, owner: { ...facts().disk!.owner, directory: '/elsewhere' } },
      },
      'refused',
    ],
    [
      'refuses to resume with no disk record',
      { state: unconfirmed, retainedDisk, disk: undefined },
      'refused',
    ],
    ['refuses to resume with no retained disk', { state: unconfirmed }, 'refused'],
    [
      'refuses to resume an unconfirmed stop that is not stopped',
      { state: { ...unconfirmed, kind: 'stopping' }, retainedDisk },
      'refused',
    ],
    [
      'answers a stopped allocation before an idle stop that is not due',
      { state: { ...connected, kind: 'stopped' }, reason: { kind: 'idle' } },
      'stopped',
    ],
    ['answers a stopping allocation', { state: { ...connected, kind: 'stopping' } }, 'stopped'],
    ['refuses an idle stop that is not due', { reason: { kind: 'idle' } }, 'refused'],
    [
      'captures for an idle stop that is due',
      { reason: { kind: 'idle' }, idleDue: true },
      'capture',
    ],
    [
      'commits ephemeral compute before a live process',
      { durable: false, liveProcesses: 1 },
      'commit',
    ],
    [
      'commits a creating allocation not yet opened for writes',
      {
        state: { ...connected, kind: 'creating', providerRef: null },
        workspace: workspace({ desiredState: 'preparing' }),
        disk: undefined,
      },
      'commit',
    ],
    [
      'refuses a creating allocation with a request pending',
      {
        state: { ...connected, kind: 'creating', providerRef: null },
        workspace: workspace({ desiredState: 'preparing' }),
        disk: undefined,
        pendingRequests: 1,
      },
      'refused',
    ],
    [
      'refuses a creating allocation whose disk is prepared',
      {
        state: { ...connected, kind: 'creating', providerRef: null },
        workspace: workspace({ desiredState: 'preparing' }),
      },
      'refused',
    ],
    [
      'verifies a disconnected allocation past its reconnect window before a live process',
      { state: { ...disconnected, lastFrameAt: NOW - RECONNECT_MS }, liveProcesses: 1 },
      'verify',
    ],
    [
      'verifies a disconnected allocation with no frame time',
      { state: { ...disconnected, lastFrameAt: null } },
      'verify',
    ],
    [
      'refuses a disconnected allocation in its reconnect window',
      { state: disconnected },
      'refused',
    ],
    [
      'verifies a connected workspace whose preparation failed',
      { workspace: workspace({ desiredState: 'stopped', lastError: 'setup failed' }) },
      'verify',
    ],
    [
      'refuses a failed preparation with an upload open',
      { workspace: workspace({ desiredState: 'stopped', lastError: 'setup failed' }), uploads: 1 },
      'refused',
    ],
    [
      'refuses a starting allocation with a provider ref',
      { state: { ...connected, kind: 'starting' } },
      'refused',
    ],
    ['refuses a live process', { liveProcesses: 1 }, 'refused'],
    ['refuses a pending request', { pendingRequests: 1 }, 'refused'],
    ['refuses an open upload', { uploads: 1 }, 'refused'],
    [
      'refuses a connected allocation with no provider ref',
      { state: { ...connected, providerRef: null } },
      'refused',
    ],
    [
      'refuses a workspace that is not ready',
      { workspace: workspace({ desiredState: 'preparing' }) },
      'refused',
    ],
  ])('%s', (_name, overrides, kind) => {
    expect(stopGate(facts(overrides)).kind).toBe(kind);
  });

  it('resumes with the retained disk', () => {
    expect(stopGate(facts({ state: unconfirmed, retainedDisk }))).toEqual({
      kind: 'resume',
      disk: retainedDisk,
    });
  });
});
