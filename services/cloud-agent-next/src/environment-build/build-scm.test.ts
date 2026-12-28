import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { BuildInactiveError } from './builder-errors.js';
import {
  createAdmissionQueue,
  createBuildScm,
  type BuildScmCell,
  type BuildScmTarget,
} from './build-scm.js';
import type { BuildScmGrant } from './scm-credentials.js';

describe('build admission queue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('releases the queue when an admission stalls', async () => {
    const queue = createAdmissionQueue();
    const stalled = queue.serial(() => new Promise<never>(() => {}));
    const stalledResult = stalled.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    const next = queue.serial(async () => 'admitted');

    await vi.advanceTimersByTimeAsync(10_000);

    expect(await stalledResult).toBeInstanceOf(Error);
    await expect(next).resolves.toBe('admitted');
  });

  it('expires a waiting admission on its own while earlier ones still run', async () => {
    const queue = createAdmissionQueue();
    const slow = () => new Promise<string>(resolve => setTimeout(() => resolve('done'), 10_000));
    const first = queue.serial(slow);
    const second = queue.serial(slow);
    const third = vi.fn(async () => 'late');
    const waiting = queue.serial(third).catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(15_000);

    expect(await waiting).toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(first).resolves.toBe('done');
    await expect(second).resolves.toBe('done');
    expect(third).not.toHaveBeenCalled();
  });

  it('refuses to store the result of an admission whose turn expired', async () => {
    const queue = createAdmissionQueue();
    let release = () => {};
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    let stored: 'stored' | 'refused' | undefined;
    const late = queue
      .serial(async () => {
        await held;
        try {
          queue.assertTurn();
          stored = 'stored';
        } catch {
          stored = 'refused';
        }
      })
      .catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(await late).toBeInstanceOf(Error);
    release();
    await vi.advanceTimersByTimeAsync(0);

    expect(stored).toBe('refused');
    await expect(queue.serial(async () => queue.assertTurn())).resolves.toBeUndefined();
    expect(() => queue.assertTurn()).toThrow();
  });
});

describe('build repository authority', () => {
  function target(initial: BuildScmCell) {
    let cell = initial;
    const writes: Array<BuildScmGrant | 'retired'> = [];
    return {
      issue: {} as never,
      assertActive: () => {},
      read: () => cell,
      write: (value: BuildScmGrant | 'retired') => {
        cell = value;
        writes.push(value);
      },
      cell: () => cell,
      writes: () => writes,
    };
  }
  const scm = createBuildScm({ env: {}, transaction: write => write(), now: Date.now });

  it.each([undefined, 'pending'] as const)(
    'refuses to retire a grant that was never issued (%s)',
    initial => {
      const build = target(initial);
      expect(() => scm.retire(build)).toThrow(BuildInactiveError);
      expect(build.cell()).toBe(initial);
    }
  );

  it('stores a renewal only from a current admission', async () => {
    const build = target({} as BuildScmGrant);
    const renewed = { renewed: true } as unknown as BuildScmGrant;
    expect(() => scm.persist(build, renewed)).toThrow();
    await scm.serial(async () => {
      await Promise.resolve();
      scm.persist(build, renewed);
    });
    expect(build.cell()).toBe(renewed);
  });

  it('refuses a late renewal while another admission runs, and stores that one', async () => {
    vi.useFakeTimers();
    try {
      const issued = {} as BuildScmGrant;
      const build = target(issued);
      const queued = createBuildScm({ env: {}, transaction: write => write(), now: Date.now });
      const late = { late: true } as unknown as BuildScmGrant;
      const current = { current: true } as unknown as BuildScmGrant;
      let releaseLate = () => {};
      let releaseCurrent = () => {};
      const lateHeld = new Promise<void>(resolve => {
        releaseLate = resolve;
      });
      const currentHeld = new Promise<void>(resolve => {
        releaseCurrent = resolve;
      });
      let lateOutcome: 'stored' | 'refused' | undefined;
      const expired = queued
        .serial(async () => {
          await lateHeld;
          try {
            queued.persist(build, late);
            lateOutcome = 'stored';
          } catch {
            lateOutcome = 'refused';
          }
        })
        .catch(() => undefined);
      await vi.advanceTimersByTimeAsync(15_000);
      await expired;
      const running = queued.serial(async () => {
        await currentHeld;
        queued.persist(build, current);
      });
      await vi.advanceTimersByTimeAsync(0);

      releaseLate();
      await vi.advanceTimersByTimeAsync(0);
      expect(lateOutcome).toBe('refused');
      expect(build.cell()).toBe(issued);

      releaseCurrent();
      await running;
      expect(build.cell()).toBe(current);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips writing an unchanged grant', async () => {
    const persisted = { preparedAt: 1 } as unknown as BuildScmGrant;
    const build = target(persisted);
    const unchanged = JSON.parse(JSON.stringify(persisted)) as BuildScmGrant;
    await scm.serial(async () => {
      scm.persist(build, unchanged);
    });
    expect(build.writes()).toHaveLength(0);
    expect(build.cell()).toBe(persisted);
  });

  it('writes a renewed grant', async () => {
    const persisted = { preparedAt: 1 } as unknown as BuildScmGrant;
    const renewed = { preparedAt: 2 } as unknown as BuildScmGrant;
    const build = target(persisted);
    await scm.serial(async () => {
      scm.persist(build, renewed);
    });
    expect(build.writes()).toEqual([renewed]);
    expect(build.cell()).toBe(renewed);
  });

  it('still refuses a retired build and an inactive build when the grant is unchanged', async () => {
    const grant = { preparedAt: 1 } as unknown as BuildScmGrant;
    const retired = target('retired');
    await scm.serial(async () => {
      expect(() => scm.persist(retired, JSON.parse(JSON.stringify(grant)))).toThrow(
        BuildInactiveError
      );
    });
    expect(retired.writes()).toHaveLength(0);

    let writes = 0;
    const inactive: BuildScmTarget = {
      issue: {} as never,
      assertActive: () => {
        throw new BuildInactiveError();
      },
      read: () => grant,
      write: () => {
        writes += 1;
      },
    };
    await scm.serial(async () => {
      expect(() => scm.persist(inactive, JSON.parse(JSON.stringify(grant)))).toThrow(
        BuildInactiveError
      );
    });
    expect(writes).toBe(0);
  });

  it('retires an issued grant once and stays retired', () => {
    const build = target({} as BuildScmGrant);
    scm.retire(build);
    scm.retire(build);
    expect(build.cell()).toBe('retired');
  });
});

describe('build repository alias issuance', () => {
  const environmentId = '11111111-1111-4111-8111-111111111111';
  const now = 1_000_000;

  function issuance(repositories: number) {
    let calls = 0;
    let inFlight = 0;
    let peak = 0;
    let active = true;
    let release = () => {};
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    const hooks = { onCall: (_call: number) => {}, stalls: (_call: number) => false };
    const env = {
      GIT_TOKEN_SERVICE: {
        issueGitHubSessionCapability: async () => {
          calls += 1;
          hooks.onCall(calls);
          if (hooks.stalls(calls)) await new Promise<never>(() => {});
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await held;
          inFlight -= 1;
          return {
            success: true as const,
            capability: 'kgh2.synthetic-build',
            source: 'installation' as const,
            installationId: '123',
            appType: 'standard' as const,
          };
        },
      },
    } as never;
    let cell: BuildScmCell = 'pending';
    const target: BuildScmTarget = {
      issue: {
        provider: 'cloudflare-containers',
        owner: {
          environmentId,
          buildId: '22222222-2222-4222-8222-222222222222',
          allocationId: '33333333-3333-4333-8333-333333333333',
          sandboxId: builderCredentialScope(environmentId),
          userId: 'user-1',
        },
        outboundContainerId: 'container-1',
        members: Array.from({ length: repositories }, (_, index) => ({
          identity: { platform: 'github' as const, repoFullName: `acme/repo-${index}` },
          repoFullName: `acme/repo-${index}`,
          leaf: `repo-${index}`,
        })),
        deadlineAt: now + 3_600_000,
      },
      assertActive: () => {
        if (!active) throw new BuildInactiveError();
      },
      read: () => cell,
      write: value => {
        cell = value;
      },
    };
    const scm = createBuildScm({ env, transaction: write => write(), now: () => now });
    return {
      input: (activate: () => Promise<BuildScmTarget> = async () => target) => scm.input(activate),
      target,
      release,
      hooks,
      stop: () => {
        active = false;
      },
      calls: () => calls,
      peak: () => peak,
    };
  }

  it('shares one issuance between overlapping input requests', async () => {
    const h = issuance(20);
    const first = h.input();
    await vi.waitFor(() => expect(h.calls()).toBe(8));
    const second = h.input();
    await new Promise(resolve => setTimeout(resolve, 10));
    h.release();
    const [a, b] = await Promise.all([first, second]);
    expect(b).toEqual(a);
    expect(h.calls()).toBe(20);
    expect(h.peak()).toBeLessThanOrEqual(8);
  });

  it('drops an issuance whose broker call stalls, so a retry starts afresh', async () => {
    vi.useFakeTimers();
    try {
      const h = issuance(1);
      h.hooks.stalls = call => call === 1;
      h.release();
      let first: 'issued' | 'failed' | undefined;
      void h.input().then(
        () => {
          first = 'issued';
        },
        () => {
          first = 'failed';
        }
      );
      await vi.advanceTimersByTimeAsync(30_000);
      expect(first).toBe('failed');
      await expect(h.input()).resolves.toHaveLength(1);
      expect(h.calls()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares the issuance until its grant is stored', async () => {
    const h = issuance(20);
    h.release();
    let activations = 0;
    let releaseRecheck = () => {};
    const recheckHeld = new Promise<void>(resolve => {
      releaseRecheck = resolve;
    });
    // The second activation is the recheck after issuance, as AWS reads actor access then.
    const activate = async () => {
      activations += 1;
      if (activations === 2) await recheckHeld;
      return h.target;
    };
    const first = h.input(activate);
    await vi.waitFor(() => expect(activations).toBe(2));
    const second = h.input(activate);
    await new Promise(resolve => setTimeout(resolve, 10));
    releaseRecheck();
    const [a, b] = await Promise.all([first, second]);
    expect(b).toEqual(a);
    expect(h.calls()).toBe(20);
  });

  it('starts no waiting broker call once the build stops', async () => {
    const h = issuance(20);
    h.hooks.onCall = call => {
      if (call === 5) h.stop();
    };
    h.release();
    await expect(h.input()).rejects.toBeInstanceOf(AggregateError);
    // The first 8 repositories had already started.
    expect(h.calls()).toBe(8);
  });
});
