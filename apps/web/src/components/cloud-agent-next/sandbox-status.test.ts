import { describe, expect, it, jest } from '@jest/globals';
import type { CloudAgentSessionId, KiloSessionId } from '@kilocode/cloud-agent-sdk';
import { SandboxRuntimeMetadataSchema } from '@cloud-agent-shared/sandbox-status';
import type { SandboxStatusSnapshot } from '@/routers/cloud-agent-next-schemas';
import { getSandboxAllocationRequest } from '@kilocode/worker-utils/sandbox-allocation';
import {
  isSandboxStatusEligible,
  observeSandboxStatus,
  sandboxObservationState,
  sandboxStatusPresentation,
  sandboxTypeCapacity,
  sandboxComputeInstance,
} from './sandbox-status';
import { formatSandboxCapacity, formatSandboxDestination } from './sandbox-selection';
import { computeInstanceLabel } from './compute-runs';
import { SANDBOX_DESCRIPTORS, sandboxDescriptorForObservedType } from './sandbox-descriptor';

const now = 1_800_000_000_000;
const snapshot: SandboxStatusSnapshot = {
  status: 'active',
  provider: 'Cloudflare',
  observedAt: now,
  detailCode: 'sandbox_ready',
  inactivityTimeoutMs: 300_000,
  estimatedSleepAt: now + 180_000,
};
const runtime = {
  sandboxType: 'isolated-standard',
  kiloCliVersion: '7.4.20',
  wrapperVersion: '2.4.0',
  startedAt: now - 600_000,
  stoppedAt: null,
} satisfies NonNullable<SandboxStatusSnapshot['runtime']>;
const observation = {
  data: snapshot,
  observation: 'observing' as const,
  requestedAt: now,
  receivedAt: now,
  freshAfter: now,
  estimateAfter: 0,
  sessionActive: false,
  now,
};

const sessionId = 'workspace_00000000-0000-4000-8000-000000000001' as CloudAgentSessionId;
const kiloSessionId = 'ses_status_first' as KiloSessionId;
const eligible = {
  currentUserId: 'owner',
  sessionId,
  sessionIdFromParams: kiloSessionId,
  activeSessionType: 'cloud-agent' as const,
  isReadOnly: false,
  fetchedSessionData: { kiloSessionId, cloudAgentSessionId: sessionId, organizationId: null },
};

describe('observed sandbox compute pricing', () => {
  it.each([
    ['containers-standard-3', 'standard-3'],
    ['containers-standard-4', 'standard-4'],
  ] as const)('prices only the observed %s allocation', (sandboxType, expected) => {
    expect(
      sandboxComputeInstance({
        ...snapshot,
        provider: 'Cloudflare Containers',
        runtime: { ...runtime, sandboxType },
      })
    ).toBe(expected);
  });

  it.each(['Vercel', 'Cloudflare', 'Unknown'] as const)(
    'does not show Kilo container rates for %s',
    provider => {
      expect(
        sandboxComputeInstance({
          ...snapshot,
          provider,
          runtime: { ...runtime, sandboxType: 'containers-standard-3' },
        })
      ).toBeNull();
    }
  );

  it.each([
    undefined,
    null,
    {},
    snapshot,
    {
      ...snapshot,
      provider: 'Cloudflare Containers',
      runtime,
    },
  ])('does not guess a rate for missing or unsupported runtime metadata: %j', data => {
    expect(sandboxComputeInstance(data)).toBeNull();
  });
});

describe('sandbox status eligibility', () => {
  it('requires a resolved owned workspace in the exact route scope', () => {
    expect(isSandboxStatusEligible(eligible)).toBe(true);
    expect(
      isSandboxStatusEligible({
        ...eligible,
        organizationId: 'org-1',
        fetchedSessionData: { ...eligible.fetchedSessionData, organizationId: 'org-1' },
      })
    ).toBe(true);
  });

  it.each([
    { currentUserId: undefined },
    { sessionId: null },
    { sessionId: 'Starting session…' },
    { sessionId: 'workspace_invalid' },
    { sessionId: 'agent_00000000-0000-4000-8000-000000000001' },
    { activeSessionType: null },
    { activeSessionType: 'remote' as const },
    { activeSessionType: 'read-only' as const },
    { isReadOnly: true },
    { fetchedSessionData: null },
    { sessionIdFromParams: 'ses_other' },
    { organizationId: 'org-other' },
    { fetchedSessionData: { ...eligible.fetchedSessionData, organizationId: 'org-other' } },
    { fetchedSessionData: { ...eligible.fetchedSessionData, cloudAgentSessionId: null } },
  ])('excludes unresolved, unrelated, and unsupported contexts: %j', override => {
    expect(isSandboxStatusEligible({ ...eligible, ...override })).toBe(false);
  });
});

describe('sandbox status observation', () => {
  it('keeps a subscribed live snapshot fresh without requiring periodic updates', () => {
    expect(
      sandboxStatusPresentation({ ...observation, live: true, now: now + 30_000 })
    ).toMatchObject({
      status: 'active',
    });
    expect(
      sandboxStatusPresentation({ ...observation, live: false, now: now + 30_000 })
    ).toMatchObject({
      status: 'unknown',
    });
    expect(
      sandboxStatusPresentation({ ...observation, live: true, observation: 'checking' })
    ).toMatchObject({
      status: 'unknown',
    });
  });

  it('continues advancing sleep timing on a live stream and waits for authoritative sleep', () => {
    expect(
      sandboxStatusPresentation({ ...observation, live: true, now: now + 121_000 })
    ).toMatchObject({
      status: 'sleeping-soon',
      sleepMinutesRemaining: 1,
    });
    const expiredEstimate = sandboxStatusPresentation({
      ...observation,
      live: true,
      now: now + 180_000,
    });
    expect(expiredEstimate.status).toBe('active');
    expect(expiredEstimate.estimatedSleepAt).toBeNull();
    expect(expiredEstimate.nextChangeAt).toBeNull();
  });
  it('retains request time when a delayed response arrives after activity or resuming', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const pending = Promise.withResolvers<SandboxStatusSnapshot>();
    try {
      const result = observeSandboxStatus(() => pending.promise);
      clock.mockReturnValue(now + 10_000);
      pending.resolve({ ...snapshot, observedAt: now + 10_000 });
      const received = await result;
      expect(received.requestedAt).toBe(now);
      expect(received.receivedAt).toBe(now + 10_000);
      const input = {
        ...observation,
        data: received.snapshot,
        requestedAt: received.requestedAt,
        receivedAt: received.receivedAt,
        now: now + 10_000,
      };
      expect(sandboxStatusPresentation(input)).toMatchObject({
        status: 'active',
        nextChangeAt: now + 15_000,
      });
      expect(sandboxStatusPresentation({ ...input, estimateAfter: now + 1 })).toMatchObject({
        status: 'active',
        estimatedSleepAt: null,
      });
      expect(sandboxStatusPresentation({ ...input, freshAfter: now + 1 })).toMatchObject({
        status: 'unknown',
        estimatedSleepAt: null,
      });
      expect(sandboxStatusPresentation({ ...input, now: now + 15_000 })).toMatchObject({
        status: 'unknown',
        estimatedSleepAt: null,
      });
    } finally {
      clock.mockRestore();
    }
  });
});

describe('sandbox status presentation', () => {
  it.each([
    ['active', 'sandbox_ready'],
    ['sleeping', 'sandbox_stopped'],
    ['starting', 'sandbox_starting'],
  ] as const)('shows the saved workspace capture time while %s', (status, detailCode) => {
    const capturedAt = now - 60_000;
    const view = sandboxStatusPresentation({
      ...observation,
      data: {
        ...snapshot,
        status,
        detailCode,
        estimatedSleepAt: null,
        workspaceSnapshot: { capturedAt, snapshotId: 'PRIVATE_SNAPSHOT_ID' },
      },
    });
    expect(view.snapshotCapturedAt).toBe(capturedAt);
    expect(JSON.stringify(view)).not.toContain('PRIVATE_SNAPSHOT_ID');
  });

  it('clears the capture time when the current descriptor is removed', () => {
    expect(
      sandboxStatusPresentation({
        ...observation,
        data: { ...snapshot, workspaceSnapshot: { capturedAt: now - 60_000 } },
      }).snapshotCapturedAt
    ).toBe(now - 60_000);
    expect(sandboxStatusPresentation(observation).snapshotCapturedAt).toBeNull();
  });

  it.each(['checking', 'paused', 'unavailable'] as const)(
    'hides cached snapshot metadata when observation is %s',
    state => {
      expect(
        sandboxStatusPresentation({
          ...observation,
          observation: state,
          data: { ...snapshot, workspaceSnapshot: { capturedAt: now - 60_000 } },
        }).snapshotCapturedAt
      ).toBeNull();
    }
  );

  it('hides snapshot metadata when status is stale', () => {
    expect(
      sandboxStatusPresentation({
        ...observation,
        data: { ...snapshot, workspaceSnapshot: { capturedAt: now - 60_000 } },
        now: now + 15_000,
      }).snapshotCapturedAt
    ).toBeNull();
  });

  it('does not count request latency toward the two-minute idle reveal delay', () => {
    const input = {
      ...observation,
      data: {
        ...snapshot,
        observedAt: now + 10_000,
        estimatedSleepAt: now + 191_000,
      },
      receivedAt: now + 10_000,
      now: now + 10_000,
    };
    expect(sandboxStatusPresentation(input)).toMatchObject({
      status: 'active',
      estimatedSleepAt: null,
      sleepMinutesRemaining: null,
      nextChangeAt: now + 11_000,
    });
    expect(sandboxStatusPresentation({ ...input, now: now + 11_000 })).toMatchObject({
      status: 'active',
      estimatedSleepAt: input.data.estimatedSleepAt,
      sleepMinutesRemaining: 3,
      nextChangeAt: now + 15_000,
    });
  });

  it.each([-20_000, -1_000, 1_000, 20_000])(
    'uses client freshness and server-relative sleep timing with %d ms clock skew',
    offsetMs => {
      const observedAt = now - offsetMs;
      const data = {
        ...snapshot,
        runtime,
        observedAt,
        estimatedSleepAt: observedAt + 120_000,
      };
      expect(sandboxStatusPresentation({ ...observation, data, now: now + 500 })).toMatchObject({
        status: 'active',
        provider: 'Cloudflare',
        kiloCliVersion: runtime.kiloCliVersion,
        estimatedSleepAt: data.estimatedSleepAt,
        sleepMinutesRemaining: 2,
        nextChangeAt: now + 15_000,
      });
      expect(sandboxStatusPresentation({ ...observation, data, now: now + 15_000 })).toMatchObject({
        status: 'unknown',
        estimatedSleepAt: null,
      });
      expect(
        sandboxStatusPresentation({ ...observation, data, estimateAfter: now + 1 })
      ).toMatchObject({ status: 'active', estimatedSleepAt: null });
      const finalMinute = { ...data, estimatedSleepAt: observedAt + 60_001 };
      expect(sandboxStatusPresentation({ ...observation, data: finalMinute })).toMatchObject({
        status: 'active',
        sleepMinutesRemaining: 2,
        nextChangeAt: now + 1,
      });
      expect(
        sandboxStatusPresentation({ ...observation, data: finalMinute, now: now + 1 })
      ).toMatchObject({
        status: 'sleeping-soon',
        estimatedSleepAt: finalMinute.estimatedSleepAt,
        sleepMinutesRemaining: 1,
        nextChangeAt: now + 15_000,
      });
      const expiring = { ...data, estimatedSleepAt: observedAt + 2_000 };
      expect(
        sandboxStatusPresentation({ ...observation, data: expiring, now: now + 2_000 })
      ).toMatchObject({ status: 'active', estimatedSleepAt: null, nextChangeAt: now + 15_000 });
    }
  );

  it.each([
    ['active', 'sandbox_ready', 'Active'],
    ['sleeping', 'sandbox_stopped', 'Sleeping'],
    ['starting', 'sandbox_starting', 'Starting'],
    ['stopping', 'sandbox_stopping', 'Stopping'],
    ['error', 'sandbox_failed', 'Error'],
    ['unreachable', 'connection_unavailable', 'Unreachable'],
    ['unreachable', 'check_needed', 'Unreachable'],
    ['unknown', 'insufficient_evidence', 'Unknown'],
  ] as const)(
    'presents authoritative %s lifecycle without raw diagnostics',
    (status, detailCode, label) => {
      const view = sandboxStatusPresentation({
        ...observation,
        data: {
          ...snapshot,
          status,
          detailCode,
          estimatedSleepAt: null,
          privateRuntime: 'PRIVATE_SENTINEL',
        },
      });
      expect(view).toMatchObject({
        status,
        label,
        provider: 'Cloudflare',
        estimatedSleepAt: null,
        sleepMinutesRemaining: null,
      });
      expect(JSON.stringify(view)).not.toContain('PRIVATE_SENTINEL');
    }
  );

  it.each(['Cloudflare', 'Cloudflare Containers', 'Vercel', 'Unknown'] as const)(
    'uses the bounded %s provider',
    provider => {
      expect(
        sandboxStatusPresentation({ ...observation, data: { ...snapshot, provider } }).provider
      ).toBe(provider);
    }
  );

  it.each([
    [180_000, 1],
    [300_000, 3],
    [600_000, 8],
  ])(
    'reveals the estimate after two minutes using the returned %d ms policy',
    (inactivityTimeoutMs, sleepMinutesRemaining) => {
      const data = {
        ...snapshot,
        inactivityTimeoutMs,
        estimatedSleepAt: now + inactivityTimeoutMs - 120_000 + 1,
      };
      expect(sandboxStatusPresentation({ ...observation, data })).toMatchObject({
        estimatedSleepAt: null,
        sleepMinutesRemaining: null,
        nextChangeAt: now + 1,
      });
      expect(sandboxStatusPresentation({ ...observation, data, now: now + 1 })).toMatchObject({
        estimatedSleepAt: data.estimatedSleepAt,
        sleepMinutesRemaining,
      });
    }
  );

  it('hides timing for a new idle window and an unknown policy', () => {
    expect(
      sandboxStatusPresentation({
        ...observation,
        data: { ...snapshot, estimatedSleepAt: now + 300_000 },
      })
    ).toMatchObject({
      status: 'active',
      estimatedSleepAt: null,
      sleepMinutesRemaining: null,
      nextChangeAt: now + 15_000,
    });
    expect(
      sandboxStatusPresentation({
        ...observation,
        data: { ...snapshot, inactivityTimeoutMs: null, estimatedSleepAt: null },
      })
    ).toMatchObject({ status: 'active', estimatedSleepAt: null, sleepMinutesRemaining: null });
  });

  it.each([
    [180_000, 3],
    [120_001, 3],
    [120_000, 2],
    [119_999, 2],
    [60_001, 2],
    [60_000, 1],
    [59_999, 1],
    [1, 1],
  ])('rounds %d ms remaining up to %d minutes', (remainingMs, sleepMinutesRemaining) => {
    expect(
      sandboxStatusPresentation({
        ...observation,
        data: { ...snapshot, estimatedSleepAt: now + remainingMs },
      })
    ).toMatchObject({
      estimatedSleepAt: now + remainingMs,
      sleepMinutesRemaining,
    });
  });

  it('schedules countdown changes before freshness expires without new polling evidence', () => {
    const data = { ...snapshot, estimatedSleepAt: now + 121_000 };
    expect(sandboxStatusPresentation({ ...observation, data })).toMatchObject({
      status: 'active',
      sleepMinutesRemaining: 3,
      nextChangeAt: now + 1_000,
    });
    expect(sandboxStatusPresentation({ ...observation, data, now: now + 999 })).toMatchObject({
      sleepMinutesRemaining: 3,
      nextChangeAt: now + 1_000,
    });
    expect(sandboxStatusPresentation({ ...observation, data, now: now + 1_000 })).toMatchObject({
      status: 'active',
      estimatedSleepAt: data.estimatedSleepAt,
      sleepMinutesRemaining: 2,
      nextChangeAt: now + 15_000,
    });
  });

  it('expires freshness when it coincides with a countdown boundary', () => {
    const data = { ...snapshot, estimatedSleepAt: now + 135_000 };
    expect(sandboxStatusPresentation({ ...observation, data })).toMatchObject({
      status: 'active',
      sleepMinutesRemaining: 3,
      nextChangeAt: now + 15_000,
    });
    expect(sandboxStatusPresentation({ ...observation, data, now: now + 15_000 })).toMatchObject({
      status: 'unknown',
      estimatedSleepAt: null,
      sleepMinutesRemaining: null,
      nextChangeAt: null,
    });
  });

  it('uses unknown for initial loading without a separate loading state', () => {
    expect(sandboxStatusPresentation({ ...observation, observation: 'checking' })).toMatchObject({
      status: 'unknown',
      label: 'Unknown',
      kiloCliVersion: null,
      wrapperVersion: null,
      estimatedSleepAt: null,
      sleepMinutesRemaining: null,
    });
  });

  it('enters sleeping soon at the final-minute boundary', () => {
    const data = { ...snapshot, estimatedSleepAt: now + 60_001 };
    expect(sandboxStatusPresentation({ ...observation, data })).toMatchObject({
      status: 'active',
      sleepMinutesRemaining: 2,
      nextChangeAt: now + 1,
    });
    expect(sandboxStatusPresentation({ ...observation, data, now: now + 1 })).toMatchObject({
      status: 'sleeping-soon',
      label: 'Sleeping soon',
      estimatedSleepAt: now + 60_001,
      sleepMinutesRemaining: 1,
      nextChangeAt: now + 15_000,
    });
  });

  it('cancels sleeping soon when activity invalidates the deadline', () => {
    const data = { ...snapshot, estimatedSleepAt: now + 60_000 };
    for (const override of [{ sessionActive: true }, { estimateAfter: now + 1 }]) {
      expect(sandboxStatusPresentation({ ...observation, data, ...override })).toMatchObject({
        status: 'active',
        estimatedSleepAt: null,
        sleepMinutesRemaining: null,
        nextChangeAt: now + 15_000,
      });
    }
  });

  it('requires fresh idle evidence after activity before restoring the countdown', () => {
    const data = { ...snapshot, estimatedSleepAt: now + 121_000 };
    expect(sandboxStatusPresentation({ ...observation, data })).toMatchObject({
      sleepMinutesRemaining: 3,
      nextChangeAt: now + 1_000,
    });
    for (const override of [{ sessionActive: true }, { estimateAfter: now + 1 }]) {
      expect(sandboxStatusPresentation({ ...observation, data, ...override })).toMatchObject({
        estimatedSleepAt: null,
        sleepMinutesRemaining: null,
        nextChangeAt: now + 15_000,
      });
    }
    expect(
      sandboxStatusPresentation({
        ...observation,
        data: { ...data, observedAt: now + 1_000 },
        requestedAt: now + 1_000,
        receivedAt: now + 1_000,
        estimateAfter: now + 1,
        now: now + 1_000,
      })
    ).toMatchObject({
      estimatedSleepAt: data.estimatedSleepAt,
      sleepMinutesRemaining: 2,
      nextChangeAt: now + 16_000,
    });
  });

  it.each(['paused', 'unavailable'] as const)(
    'suppresses all cached current evidence when %s',
    state => {
      expect(sandboxStatusPresentation({ ...observation, observation: state })).toMatchObject({
        status: 'unknown',
        provider: 'Unknown',
        kiloCliVersion: null,
        wrapperVersion: null,
        estimatedSleepAt: null,
        sleepMinutesRemaining: null,
        nextChangeAt: null,
      });
    }
  );

  it('distinguishes observation failure from confirmed sandbox failure', () => {
    const unavailable = sandboxStatusPresentation({ ...observation, observation: 'unavailable' });
    const failed = sandboxStatusPresentation({
      ...observation,
      data: { ...snapshot, status: 'error', detailCode: 'sandbox_failed', estimatedSleepAt: null },
    });
    expect(unavailable.detail).toContain('does not mean the sandbox failed');
    expect(failed.detail).toContain('encountered an error');
  });

  it.each([
    { now: now + 15_000 },
    { requestedAt: now - 15_000, freshAfter: 0 },
    { freshAfter: now + 1 },
    { requestedAt: now + 1 },
  ])('bounds freshness and requires fresh evidence after resuming: %j', override => {
    expect(
      sandboxStatusPresentation({ ...observation, data: { ...snapshot, runtime }, ...override })
    ).toMatchObject({
      status: 'unknown',
      provider: 'Unknown',
      sandboxType: 'Unknown',
      kiloCliVersion: null,
      wrapperVersion: null,
      startedAt: null,
      stoppedAt: null,
      estimatedSleepAt: null,
      sleepMinutesRemaining: null,
      nextChangeAt: null,
    });
  });

  it('remains current before the 15-second boundary and schedules its expiry', () => {
    expect(
      sandboxStatusPresentation({
        ...observation,
        data: { ...snapshot, runtime },
        now: now + 14_999,
      })
    ).toMatchObject({
      status: 'active',
      kiloCliVersion: '7.4.20',
      wrapperVersion: '2.4.0',
      sleepMinutesRemaining: 3,
      nextChangeAt: now + 15_000,
    });
  });

  it.each([
    { sessionActive: true },
    { estimateAfter: now + 1 },
    { data: { ...snapshot, estimatedSleepAt: null } },
    { data: { ...snapshot, provider: 'Unknown' } },
  ])('hides unsupported or invalidated sleep estimates: %j', override => {
    expect(sandboxStatusPresentation({ ...observation, ...override })).toMatchObject({
      status: 'active',
      estimatedSleepAt: null,
      sleepMinutesRemaining: null,
    });
  });

  it('expires an estimate without inventing sleeping', () => {
    const data = { ...snapshot, estimatedSleepAt: now + 2_000 };
    expect(sandboxStatusPresentation({ ...observation, data })).toMatchObject({
      status: 'sleeping-soon',
      estimatedSleepAt: now + 2_000,
      sleepMinutesRemaining: 1,
      nextChangeAt: now + 2_000,
    });
    for (const elapsedMs of [2_000, 2_001]) {
      expect(
        sandboxStatusPresentation({ ...observation, data, now: now + elapsedMs })
      ).toMatchObject({
        status: 'active',
        estimatedSleepAt: null,
        sleepMinutesRemaining: null,
        nextChangeAt: now + 15_000,
      });
    }
  });

  it('exposes validated runtime versions without sandbox identities', () => {
    const view = sandboxStatusPresentation({
      ...observation,
      data: {
        ...snapshot,
        sandboxId: 'PRIVATE_SANDBOX_ID',
        runtime: { ...runtime, providerRef: 'PRIVATE_PROVIDER_REF' },
      },
    });
    expect(view).toMatchObject({
      provider: 'Cloudflare',
      sandboxType: 'Large',
      kiloCliVersion: '7.4.20',
      wrapperVersion: '2.4.0',
      startedAt: now - 600_000,
      stoppedAt: null,
    });
    expect(view).not.toHaveProperty('runtimeCode');
    expect(JSON.stringify(view)).not.toContain('PRIVATE_');
  });

  it('preserves known lifecycle dates on a sleeping snapshot', () => {
    expect(
      sandboxStatusPresentation({
        ...observation,
        data: {
          ...snapshot,
          status: 'sleeping',
          detailCode: 'sandbox_stopped',
          estimatedSleepAt: null,
          provider: 'Vercel',
          runtime: {
            ...runtime,
            sandboxType: 'isolated-small',
            stoppedAt: now - 60_000,
          },
        },
      })
    ).toMatchObject({
      status: 'sleeping',
      detail: 'Send a message to resume.',
      provider: 'Vercel',
      sandboxType: 'Small',
      kiloCliVersion: '7.4.20',
      wrapperVersion: '2.4.0',
      startedAt: now - 600_000,
      stoppedAt: now - 60_000,
      estimatedSleepAt: null,
      sleepMinutesRemaining: null,
    });
  });

  it('does not invent versions or dates for older snapshots', () => {
    expect(sandboxStatusPresentation(observation)).toMatchObject({
      kiloCliVersion: null,
      wrapperVersion: null,
      sandboxType: 'Unknown',
      startedAt: null,
      stoppedAt: null,
    });
  });

  it.each([
    { kiloCliVersion: null, wrapperVersion: '2.4.0' },
    { kiloCliVersion: '7.4.20', wrapperVersion: null },
    { kiloCliVersion: null, wrapperVersion: null },
    { kiloCliVersion: '7.4.20-canary.123', wrapperVersion: '2.4.0-rc.1' },
  ])('preserves validated nullable runtime versions: %j', versions => {
    expect(
      sandboxStatusPresentation({
        ...observation,
        data: { ...snapshot, runtime: { ...runtime, ...versions } },
      })
    ).toMatchObject({
      ...versions,
      status: 'active',
      sandboxType: 'Large',
      startedAt: now - 600_000,
      stoppedAt: null,
    });
  });

  it('preserves runtime versions when the authoritative lifecycle is unknown', () => {
    expect(
      sandboxStatusPresentation({
        ...observation,
        data: {
          ...snapshot,
          runtime,
          status: 'unknown',
          detailCode: 'insufficient_evidence',
          estimatedSleepAt: null,
        },
      })
    ).toMatchObject({
      status: 'unknown',
      provider: 'Cloudflare',
      sandboxType: 'Large',
      kiloCliVersion: '7.4.20',
      wrapperVersion: '2.4.0',
      startedAt: now - 600_000,
      stoppedAt: null,
      estimatedSleepAt: null,
      sleepMinutesRemaining: null,
    });
  });

  it.each(['paused', 'unavailable', 'checking'] as const)(
    'does not retain cached runtime details when %s',
    state => {
      expect(
        sandboxStatusPresentation({
          ...observation,
          observation: state,
          data: { ...snapshot, runtime: { ...runtime, sandboxType: 'devcontainer' } },
        })
      ).toMatchObject({
        status: 'unknown',
        provider: 'Unknown',
        sandboxType: 'Unknown',
        kiloCliVersion: null,
        wrapperVersion: null,
        startedAt: null,
        stoppedAt: null,
        estimatedSleepAt: null,
        sleepMinutesRemaining: null,
      });
    }
  );

  it.each([
    null,
    undefined,
    { ...snapshot, provider: 'PRIVATE_SENTINEL' },
    { ...snapshot, detailCode: 'PRIVATE_SENTINEL' },
    { ...snapshot, status: 'PRIVATE_SENTINEL' },
    { ...snapshot, status: 'sleeping' },
    { ...snapshot, observedAt: NaN },
    { ...snapshot, estimatedSleepAt: Infinity },
    { ...snapshot, runtime: { ...runtime, kiloCliVersion: 'PRIVATE_SENTINEL' } },
    { ...snapshot, runtime: { ...runtime, wrapperVersion: 'PRIVATE_SENTINEL' } },
    { ...snapshot, runtime: { ...runtime, kiloCliVersion: '7.4.20\nPRIVATE_SENTINEL' } },
    { ...snapshot, runtime: { ...runtime, wrapperVersion: '2.4.0+PRIVATE_SENTINEL' } },
    { ...snapshot, runtime: { ...runtime, sandboxType: 'PRIVATE_SENTINEL' } },
  ])('fails closed for malformed data without exposing values: %j', data => {
    const view = sandboxStatusPresentation({ ...observation, data });
    expect(view).toMatchObject({
      status: 'unknown',
      provider: 'Unknown',
      kiloCliVersion: null,
      wrapperVersion: null,
      estimatedSleepAt: null,
      sleepMinutesRemaining: null,
    });
    expect(JSON.stringify(view)).not.toContain('PRIVATE_SENTINEL');
  });
});

describe('sandboxTypeCapacity', () => {
  it.each([
    ['shared', '4 vCPU / 12 GiB'],
    ['isolated-standard', '4 vCPU / 12 GiB'],
    ['isolated-small', '2 vCPU / 6 GiB'],
    ['code-review', '1 vCPU / 4 GiB'],
    ['devcontainer', '2 vCPU / 6 GiB'],
    ['containers-standard-3', '2 vCPU / 8 GiB'],
    ['containers-standard-4', '4 vCPU / 12 GiB'],
  ] as const)('reports the container capacity behind %s', (sandboxType, capacity) => {
    expect(sandboxTypeCapacity(sandboxType)).toBe(capacity);
  });

  it.each([undefined, null, 'unknown'] as const)(
    'reports no capacity for an unidentified sandbox: %j',
    sandboxType => {
      expect(sandboxTypeCapacity(sandboxType)).toBeNull();
    }
  );

  it('agrees with the destination picker wherever both name the same container', () => {
    expect(sandboxTypeCapacity('isolated-standard')).toBe(
      formatSandboxCapacity(getSandboxAllocationRequest('cloudflare-shared'))
    );
    expect(sandboxTypeCapacity('isolated-small')).toBe(
      formatSandboxCapacity(getSandboxAllocationRequest('cloudflare-single'))
    );
    expect(sandboxTypeCapacity('devcontainer')).toBe(
      formatSandboxCapacity({
        provider: { id: 'cloudflare', account: 'kilo' },
        instanceType: 'devcontainer',
      })
    );
    expect(sandboxTypeCapacity('containers-standard-3')).toBe(
      formatSandboxCapacity(getSandboxAllocationRequest('cloudflare-containers-standard-3'))
    );
    expect(sandboxTypeCapacity('containers-standard-4')).toBe(
      formatSandboxCapacity(getSandboxAllocationRequest('cloudflare-containers-standard-4'))
    );
  });
});

describe('sandbox status capacity', () => {
  it('reports the capacity of the observed sandbox, not the requested one', () => {
    expect(
      sandboxStatusPresentation({
        ...observation,
        data: { ...snapshot, runtime: { ...runtime, sandboxType: 'isolated-small' } },
      }).capacity
    ).toBe('2 vCPU / 6 GiB');
  });

  it.each([
    ['containers-standard-3', 'Medium', '2 vCPU / 8 GiB'],
    ['containers-standard-4', 'Large', '4 vCPU / 12 GiB'],
  ] as const)(
    'presents the containers instance %s as its type and capacity',
    (sandboxType, typeLabel, capacity) => {
      expect(
        sandboxStatusPresentation({
          ...observation,
          data: {
            ...snapshot,
            provider: 'Cloudflare Containers',
            runtime: { ...runtime, sandboxType },
          },
        })
      ).toMatchObject({
        provider: 'Cloudflare Containers',
        sandboxType: typeLabel,
        capacity,
      });
    }
  );

  it.each([
    ['c7i.large', '2 vCPU / 4 GiB'],
    ['c7i.xlarge', '4 vCPU / 8 GiB'],
    ['m7i.xlarge', '4 vCPU / 16 GiB'],
  ] as const)('presents the AWS instance %s as its type and capacity', (instanceType, capacity) => {
    expect(
      sandboxStatusPresentation({
        ...observation,
        data: {
          ...snapshot,
          provider: 'AWS',
          runtime: { ...runtime, sandboxType: 'unknown', instanceType },
        },
      })
    ).toMatchObject({
      provider: 'AWS',
      instanceType,
      capacity,
    });
  });

  it('keeps the capacity of a sleeping sandbox, which still names its container', () => {
    expect(
      sandboxStatusPresentation({
        ...observation,
        data: {
          ...snapshot,
          status: 'sleeping',
          detailCode: 'sandbox_stopped',
          estimatedSleepAt: null,
          runtime: { ...runtime, startedAt: null, stoppedAt: now - 60_000 },
        },
      }).capacity
    ).toBe('4 vCPU / 12 GiB');
  });

  it.each(['paused', 'unavailable', 'checking'] as const)(
    'reports no capacity without a usable observation: %s',
    observationState => {
      expect(
        sandboxStatusPresentation({ ...observation, observation: observationState }).capacity
      ).toBeNull();
    }
  );

  it('reports no capacity when the snapshot carries no runtime', () => {
    expect(sandboxStatusPresentation(observation).capacity).toBeNull();
  });
});

describe('canonical sandbox descriptors', () => {
  it('covers every sandbox type in the shared status schema', () => {
    const schemaTypes = SandboxRuntimeMetadataSchema.shape.sandboxType.unwrap().options;
    expect(Object.keys(SANDBOX_DESCRIPTORS).sort()).toEqual([...schemaTypes].sort());
    for (const sandboxType of schemaTypes) {
      expect(sandboxDescriptorForObservedType(sandboxType)).toBe(SANDBOX_DESCRIPTORS[sandboxType]);
    }
  });

  it('derives status, destination picking, settings, and compute-run labels from one descriptor', () => {
    const descriptor = SANDBOX_DESCRIPTORS['containers-standard-3'] as {
      label: string;
      service: string | null;
    };
    const { label, service } = descriptor;
    const runtimeWithStandard3 = { ...runtime, sandboxType: 'containers-standard-3' as const };
    try {
      descriptor.label = 'Canonical test label';
      expect(computeInstanceLabel('standard-3')).toBe('Canonical test label');
      expect(
        formatSandboxDestination(getSandboxAllocationRequest('cloudflare-containers-standard-3'))
      ).toContain('Canonical test label');
      expect(
        sandboxStatusPresentation({
          ...observation,
          data: { ...snapshot, runtime: runtimeWithStandard3 },
        }).sandboxType
      ).toBe('Canonical test label');

      descriptor.service = SANDBOX_DESCRIPTORS['containers-standard-4'].service;
      expect(sandboxTypeCapacity('containers-standard-3')).toBe('4 vCPU / 12 GiB');
      expect(
        formatSandboxCapacity(getSandboxAllocationRequest('cloudflare-containers-standard-3'))
      ).toBe('4 vCPU / 12 GiB');
      expect(
        sandboxStatusPresentation({
          ...observation,
          data: { ...snapshot, runtime: runtimeWithStandard3 },
        }).capacity
      ).toBe('4 vCPU / 12 GiB');
    } finally {
      descriptor.label = label;
      descriptor.service = service;
    }
  });
});

describe('sandbox observation state', () => {
  const base = { initialized: true, enabled: true, hasData: false } as const;

  it('keeps the checking state while the first update is pending', () => {
    expect(sandboxObservationState({ ...base, stream: 'idle' })).toBe('checking');
  });

  it('reports unavailable when a refused ticket stopped the observation', () => {
    expect(sandboxObservationState({ ...base, stream: 'refused' })).toBe('unavailable');
    expect(sandboxObservationState({ ...base, stream: 'refused', hasData: true })).toBe(
      'unavailable'
    );
  });

  it('reports unavailable for a transient loss with data and checking without it', () => {
    expect(sandboxObservationState({ ...base, stream: 'transient', hasData: true })).toBe(
      'unavailable'
    );
    expect(sandboxObservationState({ ...base, stream: 'transient' })).toBe('checking');
  });

  it('observes live evidence and pauses while the page is hidden', () => {
    expect(sandboxObservationState({ ...base, stream: 'live' })).toBe('observing');
    expect(sandboxObservationState({ ...base, stream: 'live', enabled: false })).toBe('paused');
    expect(sandboxObservationState({ ...base, stream: 'refused', initialized: false })).toBe(
      'checking'
    );
  });
});
