import { describe, expect, it, vi } from 'vitest';
import { DEADLINE_MS } from '../sandbox-control/deadlines.js';
import { isInteractiveSessionOrigin } from './control-plane-permission.js';
import {
  CONTROL_PLANE_TIMERS,
  resolveControlPlaneTimers,
  sandboxIdlePolicyForOrigins,
} from './control-plane-timers.js';

describe('control-plane idle timers', () => {
  it('preserves interactive timers by default', () => {
    expect(resolveControlPlaneTimers({})).toBe(CONTROL_PLANE_TIMERS);
    expect(CONTROL_PLANE_TIMERS.sandbox.idleMs).toBe(600_000);
    expect(CONTROL_PLANE_TIMERS.sandbox.providerLeaseMs).toBe(660_000);
    expect(CONTROL_PLANE_TIMERS.sandbox.reconnectMs).toBe(90_000);
    expect(CONTROL_PLANE_TIMERS.wrapper.cloneMs).toBe(360_000);
  });

  it('has a separate unattended idle window without shortening recovery or provider leases', () => {
    expect(CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs).toBe(60_000);
    expect(CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs).toBeLessThan(
      CONTROL_PLANE_TIMERS.sandbox.reconnectMs
    );
  });

  it('scales unattended idle time with the development timer divisor', () => {
    const timers = resolveControlPlaneTimers({ CONTROL_PLANE_TIMER_DIVISOR: '10' });
    expect(timers.sandbox.unattendedIdleMs).toBe(6_000);
    expect(timers.sandbox.idleMs).toBe(60_000);
    expect(timers.sandbox.providerLeaseMs).toBe(120_000);
    expect(timers.sandbox.reconnectMs).toBe(9_000);
  });

  it('keeps the status proxy deadline and reopen delay at production defaults and scales them', () => {
    expect(CONTROL_PLANE_TIMERS.session.sandboxStatusOpenDeadlineMs).toBe(5_000);
    expect(CONTROL_PLANE_TIMERS.session.sandboxStatusReopenDelayMs).toBe(2_000);
    const scaled = resolveControlPlaneTimers({ CONTROL_PLANE_TIMER_DIVISOR: '10' }).session;
    expect(scaled.sandboxStatusOpenDeadlineMs).toBe(500);
    expect(scaled.sandboxStatusReopenDelayMs).toBe(200);
    expect(scaled.sandboxStatusReopenDelayMs).toBeLessThan(scaled.sandboxStatusOpenDeadlineMs);
  });

  it.each(['0', '1', '-1', 'invalid'])('preserves production timers for divisor %s', divisor => {
    expect(resolveControlPlaneTimers({ CONTROL_PLANE_TIMER_DIVISOR: divisor })).toEqual(
      CONTROL_PLANE_TIMERS
    );
  });
});

describe('control-plane preparation attempt budget', () => {
  it('retries a fast storage-preflight failure at 10, 30, 90 and 210 s', () => {
    const { sandbox } = CONTROL_PLANE_TIMERS;
    const offsets: number[] = [];
    let total = 0;
    for (const pause of sandbox.createStorageRetryPausesMs) {
      total += pause;
      offsets.push(total);
    }

    expect(offsets).toEqual([10_000, 30_000, 90_000, 210_000]);
    expect(sandbox.createStorageRetryWindowMs).toBe(240_000);
    // Every retry starts inside the window; the last keeps its own create bound.
    expect(offsets.at(-1)).toBeLessThan(sandbox.createStorageRetryWindowMs);
  });

  it('outlasts every step of one preparation attempt in sequence', () => {
    const { sandbox, wrapper } = CONTROL_PLANE_TIMERS;
    // Environment snapshot starts use the wider repository startup bound.
    const createMs = Math.max(sandbox.providerCreateMs, DEADLINE_MS.repositoryStartup);
    const steps =
      // A failed create retries inside the bounded window: the window caps every
      // storage retry's start and the following create keeps its own bound.
      createMs +
      sandbox.createStorageRetryWindowMs +
      createMs +
      // Storage retries do not spend the create budget, so one provider, billing
      // or timeout failure still gets the budget's pause and its create.
      sandbox.providerCreateRetryMs +
      createMs +
      // A failed snapshot launch stops the container within its own stop bound
      // and retries once with its own repository startup bound.
      sandbox.snapshotRetryStopMs +
      DEADLINE_MS.repositoryStartup +
      sandbox.wrapperFirstConnectMs +
      sandbox.wrapperHelloMs +
      wrapper.restoreMs +
      wrapper.cloneMs +
      // Kilo runtime start and the Kilo session each retry once inside the
      // attempt, so each can consume two of its own bounds.
      2 * wrapper.kiloRuntimeStartMs +
      2 * wrapper.kiloSessionMs;

    expect(sandbox.routePreparationMs).toBeGreaterThanOrEqual(steps);
  });

  it('keeps the attempt budget real when the development divisor shrinks step timers', () => {
    const scaled = resolveControlPlaneTimers({ CONTROL_PLANE_TIMER_DIVISOR: '10' });

    expect(scaled.sandbox.routePreparationMs).toBe(CONTROL_PLANE_TIMERS.sandbox.routePreparationMs);
    expect(scaled.sandbox.routePreparationMs).toBeGreaterThanOrEqual(
      scaled.wrapper.cloneMs + scaled.wrapper.restoreMs
    );
  });
});

describe('control-plane external-work bounds', () => {
  it('bounds the membership read inside one grant issuance and keeps it real', () => {
    const scaled = resolveControlPlaneTimers({ CONTROL_PLANE_TIMER_DIVISOR: '10' });
    const readMs = CONTROL_PLANE_TIMERS.sandbox.organizationMembershipReadMs;

    // The read happens inside the bounded grant issuance, so a slow database
    // must not consume more of that bound than one round trip.
    expect(readMs).toBeLessThan(CONTROL_PLANE_TIMERS.sandbox.providerStopAttemptMs);
    // Scaling it down would turn a slow read into a deny in a local run.
    expect(scaled.sandbox.organizationMembershipReadMs).toBe(readMs);
    expect(scaled.sandbox.organizationMembershipReadAttempts).toBe(
      CONTROL_PLANE_TIMERS.sandbox.organizationMembershipReadAttempts
    );
    expect(scaled.sandbox.organizationMembershipReadRetryMs).toBe(
      CONTROL_PLANE_TIMERS.sandbox.organizationMembershipReadRetryMs
    );
    // Every attempt of one issuance, timeouts and waits, still fits its bound.
    const issuanceMs =
      CONTROL_PLANE_TIMERS.sandbox.organizationMembershipReadAttempts * readMs +
      (CONTROL_PLANE_TIMERS.sandbox.organizationMembershipReadAttempts - 1) *
        CONTROL_PLANE_TIMERS.sandbox.organizationMembershipReadRetryMs;
    expect(issuanceMs).toBeLessThan(CONTROL_PLANE_TIMERS.sandbox.providerStopAttemptMs);
  });
});

describe('queued transport recovery bound', () => {
  it.each(['1', '10'])(
    'fails unanswered queued work long before the queued backstop at divisor %s',
    divisor => {
      const session = resolveControlPlaneTimers({ CONTROL_PLANE_TIMER_DIVISOR: divisor }).session;
      // The last pass can start just before the window ends; it then waits the
      // longest delay and its own pass deadline before it gives up.
      const giveUpMs =
        session.transportRecoveryWindowMs +
        4 * session.transportRecoveryMs +
        session.sandboxRpcDeadlineMs;

      expect(giveUpMs).toBeLessThan(session.queuedBackstopMs / 10);
    }
  );

  it('scales the recovery window with the development divisor', () => {
    const scaled = resolveControlPlaneTimers({ CONTROL_PLANE_TIMER_DIVISOR: '10' }).session;

    expect(scaled.transportRecoveryWindowMs).toBe(
      CONTROL_PLANE_TIMERS.session.transportRecoveryWindowMs / 10
    );
  });
});

describe('sandbox idle policy for route origins', () => {
  it('keeps the interactive window for a sandbox without routes', () => {
    expect(sandboxIdlePolicyForOrigins([])).toBe('interactive');
  });

  it('keeps the interactive window while any route is a web session', () => {
    expect(sandboxIdlePolicyForOrigins(['cloud-agent-web'])).toBe('interactive');
    expect(sandboxIdlePolicyForOrigins(['code-review', 'cloud-agent-web', null])).toBe(
      'interactive'
    );
  });

  it('keeps the interactive window for desktop routes', () => {
    expect(sandboxIdlePolicyForOrigins(['desktop'])).toBe('interactive');
    expect(sandboxIdlePolicyForOrigins(['scheduled', 'desktop'])).toBe('interactive');
  });

  it('keeps the interactive window for Agent Manager routes', () => {
    expect(sandboxIdlePolicyForOrigins(['agent-manager'])).toBe('interactive');
    expect(sandboxIdlePolicyForOrigins(['cloud-agent-web', 'agent-manager'])).toBe('interactive');
  });

  it('keeps sandbox-v1 routes unattended even alongside interactive origins', () => {
    expect(sandboxIdlePolicyForOrigins(['sandbox-v1'])).toBe('unattended');
    expect(sandboxIdlePolicyForOrigins(['sandbox-v1', 'cloud-agent-web'])).toBe('unattended');
    expect(sandboxIdlePolicyForOrigins(['desktop', 'agent-manager', 'sandbox-v1'])).toBe(
      'unattended'
    );
  });

  it('matches isInteractiveSessionOrigin for single origins', () => {
    const origins = ['cloud-agent-web', 'desktop', 'agent-manager', 'code-review', 'sandbox-v1'];
    for (const origin of origins) {
      expect(sandboxIdlePolicyForOrigins([origin])).toBe(
        isInteractiveSessionOrigin(origin) ? 'interactive' : 'unattended'
      );
    }
  });

  it('delegates interactive-origin classification to isInteractiveSessionOrigin', async () => {
    vi.resetModules();
    vi.doMock('./control-plane-permission.js', () => ({
      isInteractiveSessionOrigin: (origin: string | undefined) =>
        origin === 'future-interactive-origin',
    }));
    try {
      const { sandboxIdlePolicyForOrigins: policy } = await import('./control-plane-timers.js');
      expect(policy(['future-interactive-origin'])).toBe('interactive');
      expect(policy(['cloud-agent-web'])).toBe('unattended');
      expect(policy(['sandbox-v1'])).toBe('unattended');
    } finally {
      vi.doUnmock('./control-plane-permission.js');
      vi.resetModules();
    }
  });

  it.each([
    [['code-review']],
    [['slack', 'github']],
    [['cli']],
    [['some-future-origin']],
    [[null]],
    [[undefined]],
    [[42]],
  ])('uses the unattended window for origins %j', origins => {
    expect(sandboxIdlePolicyForOrigins(origins)).toBe('unattended');
  });
});
