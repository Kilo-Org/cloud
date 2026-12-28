import { describe, expect, it } from 'vitest';
import { type TFunction } from 'i18next';

import {
  SANDBOX_SLEEP_ESTIMATE_DELAY_MS,
  SANDBOX_SLEEP_SOON_MS,
  sandboxStatusPresentation,
  type SandboxStatusRow,
} from './sandbox-status-copy';

const now = 1_800_000_000_000;
const t = ((key: string) => key) as TFunction;

function statusRow(overrides: Partial<SandboxStatusRow> = {}): SandboxStatusRow {
  return {
    status: 'active',
    provider: 'Cloudflare',
    observedAt: now,
    detailCode: 'sandbox_ready',
    runtime: {
      sandboxType: 'isolated-standard',
      kiloCliVersion: '9.9.9',
      wrapperVersion: '8.8.8',
      startedAt: now - 600_000,
      stoppedAt: null,
    },
    workspaceSnapshot: { capturedAt: now - 120_000 },
    inactivityTimeoutMs: 600_000,
    estimatedSleepAt: now + 300_000,
    ...overrides,
  };
}

describe('sandboxStatusPresentation', () => {
  it('derives runtime, snapshot, and timing without leaking debug versions', () => {
    const view = sandboxStatusPresentation({
      data: statusRow({
        provider: 'Cloudflare Containers',
        runtime: {
          sandboxType: 'containers-standard-4',
          instanceType: 'c7i.xlarge',
          kiloCliVersion: '9.9.9',
          wrapperVersion: '8.8.8',
          startedAt: now - 600_000,
          stoppedAt: now - 30_000,
        },
      }),
      now,
      dataUpdatedAt: now,
      t,
    });

    expect(view).toMatchObject({
      status: 'active',
      label: 'agentChat.environment.sandboxActive',
      detail: null,
      provider: 'Cloudflare Containers',
      sandboxType: 'Large',
      instanceType: 'c7i.xlarge',
      capacity: '4 vCPU / 8 GiB',
      snapshotCapturedAt: now - 120_000,
      startedAt: now - 600_000,
      stoppedAt: now - 30_000,
    });
    expect(JSON.stringify(view)).not.toContain('9.9.9');
    expect(JSON.stringify(view)).not.toContain('8.8.8');
    expect(Object.hasOwn(view, 'kiloCliVersion')).toBe(false);
    expect(Object.hasOwn(view, 'wrapperVersion')).toBe(false);
  });

  it.each([
    ['shared', 'Large · Shared', '4 vCPU / 12 GiB'],
    ['isolated-small', 'Small', '2 vCPU / 6 GiB'],
    ['isolated-standard', 'Large', '4 vCPU / 12 GiB'],
    ['code-review', 'Code review', '1 vCPU / 4 GiB'],
    ['devcontainer', 'Retired devcontainer', '2 vCPU / 6 GiB'],
    ['containers-standard-3', 'Medium', '2 vCPU / 8 GiB'],
    ['containers-standard-4', 'Large', '4 vCPU / 12 GiB'],
  ] as const)(
    'matches the web descriptor label and capacity for %s',
    (sandboxType, label, capacity) => {
      const view = sandboxStatusPresentation({
        data: statusRow({
          runtime: {
            sandboxType,
            kiloCliVersion: null,
            wrapperVersion: null,
            startedAt: null,
            stoppedAt: null,
          },
        }),
        now,
        dataUpdatedAt: now,
        t,
      });

      expect(view.sandboxType).toBe(label);
      expect(view.instanceType).toBeNull();
      expect(view.capacity).toBe(capacity);
    }
  );

  it('omits unavailable provider, sandbox type, capacity, snapshot, and lifecycle values', () => {
    const view = sandboxStatusPresentation({
      data: statusRow({
        status: 'unknown',
        detailCode: 'status_unavailable',
        provider: 'Unknown',
        runtime: {
          sandboxType: 'unknown',
          kiloCliVersion: null,
          wrapperVersion: null,
          startedAt: null,
          stoppedAt: null,
        },
        workspaceSnapshot: undefined,
        inactivityTimeoutMs: null,
        estimatedSleepAt: null,
      }),
      now,
      dataUpdatedAt: now,
      t,
    });

    expect(view).toMatchObject({
      status: 'unknown',
      provider: null,
      sandboxType: null,
      instanceType: null,
      capacity: null,
      snapshotCapturedAt: null,
      startedAt: null,
      stoppedAt: null,
      estimatedSleepAt: null,
      sleepMinutesRemaining: null,
    });
  });

  it('anchors the estimate to the received time and reveals the countdown after the delay', () => {
    const observedAt = now - 50_000;
    const data = statusRow({
      observedAt,
      inactivityTimeoutMs: 600_000,
      estimatedSleepAt: observedAt + 600_000,
    });

    const hidden = sandboxStatusPresentation({
      data,
      now: now + SANDBOX_SLEEP_ESTIMATE_DELAY_MS - 1,
      dataUpdatedAt: now,
      t,
    });
    expect(hidden.estimatedSleepAt).toBeNull();
    expect(hidden.sleepMinutesRemaining).toBeNull();

    const visible = sandboxStatusPresentation({
      data,
      now: now + SANDBOX_SLEEP_ESTIMATE_DELAY_MS,
      dataUpdatedAt: now,
      t,
    });
    expect(visible.estimatedSleepAt).toBe(now + 600_000);
    expect(visible.sleepMinutesRemaining).toBe(8);
  });

  it('uses the server estimate when no received time is available', () => {
    const data = statusRow({
      observedAt: now - 50_000,
      inactivityTimeoutMs: 600_000,
      estimatedSleepAt: now + 300_000,
    });

    expect(sandboxStatusPresentation({ data, now, dataUpdatedAt: 0, t }).estimatedSleepAt).toBe(
      now + 300_000
    );
  });

  it('switches to sleeping soon at the 60-second boundary and only for a fresh deadline', () => {
    const deadline = now + 600_000;
    const data = statusRow({
      observedAt: now,
      inactivityTimeoutMs: 600_000,
      estimatedSleepAt: deadline,
    });

    const justOutside = sandboxStatusPresentation({
      data,
      now: deadline - SANDBOX_SLEEP_SOON_MS - 1,
      dataUpdatedAt: now,
      t,
    });
    expect(justOutside).toMatchObject({
      status: 'active',
      label: 'agentChat.environment.sandboxActive',
      detail: null,
    });

    const atBoundary = sandboxStatusPresentation({
      data,
      now: deadline - SANDBOX_SLEEP_SOON_MS,
      dataUpdatedAt: now,
      t,
    });
    expect(atBoundary).toMatchObject({
      status: 'sleeping-soon',
      label: 'agentChat.environment.sandboxSleepingSoon',
      detail: 'agentChat.environment.sandboxDetailSleepingSoon',
      estimatedSleepAt: deadline,
      sleepMinutesRemaining: 1,
    });

    const pastDeadline = sandboxStatusPresentation({
      data,
      now: deadline,
      dataUpdatedAt: now,
      t,
    });
    expect(pastDeadline).toMatchObject({
      status: 'active',
      estimatedSleepAt: null,
      sleepMinutesRemaining: null,
    });
  });

  it.each([
    ['unknown provider', { provider: 'Unknown' as const }, 'active' as const],
    [
      'sleeping status',
      { status: 'sleeping' as const, detailCode: 'sandbox_stopped' as const },
      'sleeping' as const,
    ],
    ['unknown inactivity timeout', { inactivityTimeoutMs: null }, 'active' as const],
  ] as const)('omits sleep timing for %s', (_label, override, expectedStatus) => {
    const view = sandboxStatusPresentation({
      data: statusRow(override),
      now,
      dataUpdatedAt: now,
      t,
    });

    expect(view.estimatedSleepAt).toBeNull();
    expect(view.sleepMinutesRemaining).toBeNull();
    expect(view.status).toBe(expectedStatus);
  });
});
