/* eslint-disable max-lines -- deterministic state-machine coverage shares one activity harness */
import { describe, expect, it, vi } from 'vitest';

import {
  ACTIVITY_RETRY_BASE_DELAY_MS,
  ACTIVITY_RETRY_MAX_DELAY_MS,
  detachActivity,
  emptyActivityObservation,
  observeActivity,
} from './delivery-activity-observation';
import {
  GLANCEABLE_ACTIVITY_TOKEN_KIND,
  type Registration,
  type RegistrationOutcome,
} from './delivery-registration-types';
import { type GlanceableActivity } from './sink-registry';

function createActivity(options: { tokens?: (string | null)[]; listenFails?: boolean }) {
  const listeners = new Set<(event: { activityId: string; pushToken: string }) => void>();
  const tokens = [...(options.tokens ?? [null])];
  const reads = vi.fn(() => Promise.resolve(tokens.shift() ?? null));
  const addPushTokenListener = vi.fn(
    (listener: (event: { activityId: string; pushToken: string }) => void) => {
      if (options.listenFails === true) {
        throw new Error('push-token listener unsupported');
      }
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    }
  );
  const instance: GlanceableActivity = { getPushToken: reads, addPushTokenListener };
  return { instance, reads, addPushTokenListener, listeners };
}

function createListenable(read: () => Promise<string | null>) {
  const listeners = new Set<(event: { activityId: string; pushToken: string }) => void>();
  const instance: GlanceableActivity = {
    getPushToken: read,
    addPushTokenListener: listener => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
  };
  return {
    instance,
    listeners,
    emit: (pushToken: string) => {
      for (const listener of listeners) {
        listener({ activityId: 'activity-1', pushToken });
      }
    },
  };
}

function createTarget(): Registration {
  return {
    organizationId: null,
    userId: null,
    kind: GLANCEABLE_ACTIVITY_TOKEN_KIND,
    epoch: 1,
    authEpoch: 0,
    token: null,
    registeredToken: null,
    tokens: new Set<string>(),
  };
}

async function drainMicrotasks(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    // eslint-disable-next-line no-await-in-loop -- one microtask per step
    await Promise.resolve();
  }
}

function recordingRegistrar(
  registered: string[],
  outcome: RegistrationOutcome | (() => RegistrationOutcome) = 'success'
) {
  return (_registration: Registration, token: string): Promise<RegistrationOutcome> => {
    registered.push(token);
    return Promise.resolve(typeof outcome === 'function' ? outcome() : outcome);
  };
}

describe('observeActivity', () => {
  it('leaves the card unobserved when the push-token listener throws, so a later observe binds it', async () => {
    const observation = emptyActivityObservation(new Set<string>());
    const target = createTarget();
    const registered: string[] = [];
    const registerToken = recordingRegistrar(registered);
    const failing = createActivity({ tokens: ['first-token'], listenFails: true });

    await observeActivity({
      observation,
      target,
      instance: failing.instance,
      onSuperseded: () => undefined,
      registerToken,
    });

    expect(observation.binding).toBeNull();
    expect(registered).toEqual([]);

    const healthy = createActivity({ tokens: ['second-token'] });
    await observeActivity({
      observation,
      target,
      instance: healthy.instance,
      onSuperseded: () => undefined,
      registerToken,
    });

    expect(observation.binding?.instance).toBe(healthy.instance);
    expect(healthy.listeners.size).toBe(1);
    expect(registered).toEqual(['second-token']);
  });

  it('re-reads the token on a repeated observe after a failed first read once the backoff expires', async () => {
    vi.useFakeTimers();
    try {
      const observation = emptyActivityObservation(new Set<string>());
      const target = createTarget();
      const registered: string[] = [];
      const registerToken = recordingRegistrar(registered);
      let reads = 0;
      const instance = createListenable(() => {
        reads += 1;
        if (reads === 1) {
          return Promise.reject(new Error('native token read failed'));
        }
        return Promise.resolve('late-token');
      });

      await observeActivity({
        observation,
        target,
        instance: instance.instance,
        onSuperseded: () => undefined,
        registerToken,
      });
      expect(registered).toEqual([]);

      await observeActivity({
        observation,
        target,
        instance: instance.instance,
        onSuperseded: () => undefined,
        registerToken,
      });
      expect(reads).toBe(1);

      vi.advanceTimersByTime(ACTIVITY_RETRY_BASE_DELAY_MS);
      await observeActivity({
        observation,
        target,
        instance: instance.instance,
        onSuperseded: () => undefined,
        registerToken,
      });

      expect(reads).toBe(2);
      expect(registered).toEqual(['late-token']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats an empty native token as missing and retries after the backoff', async () => {
    vi.useFakeTimers();
    try {
      const observation = emptyActivityObservation(new Set<string>());
      const target = createTarget();
      const registered: string[] = [];
      const registerToken = recordingRegistrar(registered);
      let reads = 0;
      const instance = createListenable(() => {
        reads += 1;
        return Promise.resolve(reads === 1 ? '' : 'recovered-token');
      });

      await observeActivity({
        observation,
        target,
        instance: instance.instance,
        onSuperseded: () => undefined,
        registerToken,
      });
      expect(observation.binding?.registration.token).toBeNull();
      expect(registered).toEqual([]);
      expect(reads).toBe(1);

      vi.advanceTimersByTime(ACTIVITY_RETRY_BASE_DELAY_MS);
      await observeActivity({
        observation,
        target,
        instance: instance.instance,
        onSuperseded: () => undefined,
        registerToken,
      });
      expect(reads).toBe(2);
      expect(registered).toEqual(['recovered-token']);
      expect(instance.listeners.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('binds the same card again after its listener creation failed once', async () => {
    const observation = emptyActivityObservation(new Set<string>());
    const target = createTarget();
    const registered: string[] = [];
    const registerToken = recordingRegistrar(registered);
    const listeners = new Set<(event: { activityId: string; pushToken: string }) => void>();
    let attempts = 0;
    const instance: GlanceableActivity = {
      getPushToken: () => Promise.resolve('card-token'),
      addPushTokenListener: listener => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('push-token listener unsupported');
        }
        listeners.add(listener);
        return {
          remove: () => {
            listeners.delete(listener);
          },
        };
      },
    };

    // The first observe leaves the card unobserved: nothing is registered and no
    // listener exists to feed it.
    await observeActivity({
      observation,
      target,
      instance,
      onSuperseded: () => undefined,
      registerToken,
    });
    expect(observation.binding).toBeNull();
    expect(listeners.size).toBe(0);
    expect(registered).toEqual([]);

    // The same card, observed again, must bind: no path back to it for the rest of
    // the process is the defect.
    await observeActivity({
      observation,
      target,
      instance,
      onSuperseded: () => undefined,
      registerToken,
    });

    expect(observation.binding?.instance).toBe(instance);
    expect(listeners.size).toBe(1);
    expect(registered).toEqual(['card-token']);
  });

  it('shares one native read across concurrent observations', async () => {
    const observation = emptyActivityObservation(new Set<string>());
    const target = createTarget();
    const registered: string[] = [];
    const registerToken = recordingRegistrar(registered);
    const deferred = Promise.withResolvers<string | null>();
    let reads = 0;
    const activity = createListenable(() => {
      reads += 1;
      return deferred.promise;
    });
    const observe = () =>
      observeActivity({
        observation,
        target,
        instance: activity.instance,
        onSuperseded: () => undefined,
        registerToken,
      });

    const pending = [observe(), observe(), observe()];
    expect(reads).toBe(1);
    deferred.resolve('shared-token');
    await Promise.all(pending);

    expect(reads).toBe(1);
    expect(registered).toEqual(['shared-token']);
  });

  it('backs off null native reads exponentially up to a finite cap', async () => {
    vi.useFakeTimers();
    try {
      const observation = emptyActivityObservation(new Set<string>());
      const target = createTarget();
      const registered: string[] = [];
      const registerToken = recordingRegistrar(registered);
      let reads = 0;
      const activity = createListenable(() => {
        reads += 1;
        return Promise.resolve(null);
      });
      const observe = () =>
        observeActivity({
          observation,
          target,
          instance: activity.instance,
          onSuperseded: () => undefined,
          registerToken,
        });

      await observe();
      expect(reads).toBe(1);
      let delay = ACTIVITY_RETRY_BASE_DELAY_MS;
      for (let attempt = 1; attempt <= 7; attempt += 1) {
        vi.advanceTimersByTime(delay - 1);
        // eslint-disable-next-line no-await-in-loop -- each deadline is asserted in order
        await observe();
        expect(reads).toBe(attempt);
        vi.advanceTimersByTime(1);
        // eslint-disable-next-line no-await-in-loop -- each deadline is asserted in order
        await observe();
        expect(reads).toBe(attempt + 1);
        delay = Math.min(delay * 2, ACTIVITY_RETRY_MAX_DELAY_MS);
      }

      vi.advanceTimersByTime(ACTIVITY_RETRY_MAX_DELAY_MS - 1);
      await observe();
      expect(reads).toBe(8);
      vi.advanceTimersByTime(1);
      await observe();
      expect(reads).toBe(9);
      expect(registered).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resets backoff after a successful read before charging registration failures', async () => {
    vi.useFakeTimers();
    try {
      const observation = emptyActivityObservation(new Set<string>());
      const target = createTarget();
      const registered: string[] = [];
      const registerToken = recordingRegistrar(registered, 'transient-failure');
      let reads = 0;
      let token: string | null = null;
      const activity = createListenable(() => {
        reads += 1;
        return Promise.resolve(token);
      });
      const observe = () =>
        observeActivity({
          observation,
          target,
          instance: activity.instance,
          onSuperseded: () => undefined,
          registerToken,
        });

      await observe();
      expect(reads).toBe(1);
      await observe();
      expect(reads).toBe(1);

      vi.advanceTimersByTime(ACTIVITY_RETRY_BASE_DELAY_MS);
      token = 'read-token';
      await observe();
      expect(reads).toBe(2);
      expect(registered).toEqual(['read-token']);

      await observe();
      expect(registered).toEqual(['read-token']);
      vi.advanceTimersByTime(ACTIVITY_RETRY_BASE_DELAY_MS - 1);
      await observe();
      expect(registered).toEqual(['read-token']);
      vi.advanceTimersByTime(1);
      await observe();
      expect(registered).toEqual(['read-token', 'read-token']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces duplicate token events and backs off repeated failed registrations', async () => {
    vi.useFakeTimers();
    try {
      const observation = emptyActivityObservation(new Set<string>());
      const target = createTarget();
      const registered: string[] = [];
      const registerToken = recordingRegistrar(registered, 'transient-failure');
      const activity = createListenable(() => Promise.resolve(null));
      const observe = () =>
        observeActivity({
          observation,
          target,
          instance: activity.instance,
          onSuperseded: () => undefined,
          registerToken,
        });

      await observe();
      activity.emit('token-a');
      await drainMicrotasks();
      expect(registered).toEqual(['token-a']);

      for (let index = 0; index < 4; index += 1) {
        activity.emit('token-a');
        // eslint-disable-next-line no-await-in-loop -- repeated snapshots stay within the cooldown
        await observe();
      }
      await drainMicrotasks();
      expect(registered).toEqual(['token-a']);

      vi.advanceTimersByTime(ACTIVITY_RETRY_BASE_DELAY_MS - 1);
      activity.emit('token-a');
      await drainMicrotasks();
      expect(registered).toEqual(['token-a']);

      vi.advanceTimersByTime(1);
      activity.emit('token-a');
      await drainMicrotasks();
      expect(registered).toEqual(['token-a', 'token-a']);

      // The second consecutive failure doubled the delay, so a duplicate event
      // before that deadline still waits.
      vi.advanceTimersByTime(ACTIVITY_RETRY_BASE_DELAY_MS * 2 - 1);
      activity.emit('token-a');
      await drainMicrotasks();
      expect(registered).toEqual(['token-a', 'token-a']);
      vi.advanceTimersByTime(1);
      activity.emit('token-a');
      await drainMicrotasks();
      expect(registered).toEqual(['token-a', 'token-a', 'token-a']);

      // A new token is not blocked by the failed token's backoff.
      activity.emit('token-b');
      await drainMicrotasks();
      expect(registered).toEqual(['token-a', 'token-a', 'token-a', 'token-b']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a token event precedence over an outstanding native read', async () => {
    const observation = emptyActivityObservation(new Set<string>());
    const target = createTarget();
    const registered: string[] = [];
    const registerToken = recordingRegistrar(registered);
    const deferred = Promise.withResolvers<string | null>();
    let reads = 0;
    const activity = createListenable(() => {
      reads += 1;
      return deferred.promise;
    });

    const pending = observeActivity({
      observation,
      target,
      instance: activity.instance,
      onSuperseded: () => undefined,
      registerToken,
    });
    expect(reads).toBe(1);

    activity.emit('event-token');
    await drainMicrotasks();
    expect(registered).toEqual(['event-token']);

    deferred.resolve('stale-token');
    await pending;
    expect(registered).toEqual(['event-token']);
    expect(reads).toBe(1);
  });

  it('registers the latest token after an in-flight registration settles', async () => {
    const observation = emptyActivityObservation(new Set<string>());
    const target = createTarget();
    const attempted: string[] = [];
    const first = Promise.withResolvers<RegistrationOutcome>();
    let calls = 0;
    const registerToken = (
      _registration: Registration,
      token: string
    ): Promise<RegistrationOutcome> => {
      calls += 1;
      attempted.push(token);
      return calls === 1 ? first.promise : Promise.resolve('success');
    };
    const activity = createListenable(() => Promise.resolve('old-token'));

    const pending = observeActivity({
      observation,
      target,
      instance: activity.instance,
      onSuperseded: () => undefined,
      registerToken,
    });
    await drainMicrotasks();
    expect(attempted).toEqual(['old-token']);

    activity.emit('new-token');
    await drainMicrotasks();
    expect(attempted).toEqual(['old-token']);

    first.resolve('obsolete');
    await pending;
    await drainMicrotasks();
    expect(attempted).toEqual(['old-token', 'new-token']);
  });

  it('promptly rechecks a cleanup-blocked token on a later native event', async () => {
    vi.useFakeTimers();
    try {
      const observation = emptyActivityObservation(new Set<string>());
      const target = createTarget();
      const registered: string[] = [];
      let outcome: RegistrationOutcome = 'cleanup-blocked';
      const registerToken = (
        _registration: Registration,
        token: string
      ): Promise<RegistrationOutcome> => {
        registered.push(token);
        return Promise.resolve(outcome);
      };
      const activity = createListenable(() => Promise.resolve(null));
      const observe = () =>
        observeActivity({
          observation,
          target,
          instance: activity.instance,
          onSuperseded: () => undefined,
          registerToken,
        });

      await observe();
      activity.emit('blocked-token');
      await drainMicrotasks();
      expect(registered).toEqual(['blocked-token']);

      // A snapshot during the cooldown does not recheck cleanup.
      await observe();
      expect(registered).toEqual(['blocked-token']);

      outcome = 'success';
      activity.emit('blocked-token');
      await drainMicrotasks();
      expect(registered).toEqual(['blocked-token', 'blocked-token']);

      activity.emit('blocked-token');
      await drainMicrotasks();
      expect(registered).toEqual(['blocked-token', 'blocked-token']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a native read that settles after detach', async () => {
    const observation = emptyActivityObservation(new Set<string>());
    const target = createTarget();
    const registered: string[] = [];
    const registerToken = recordingRegistrar(registered);
    const deferred = Promise.withResolvers<string | null>();
    const activity = createListenable(() => deferred.promise);

    const pending = observeActivity({
      observation,
      target,
      instance: activity.instance,
      onSuperseded: () => undefined,
      registerToken,
    });
    detachActivity(observation);
    deferred.resolve('late-token');
    await pending;

    expect(registered).toEqual([]);
    expect(observation.binding).toBeNull();
    expect(activity.listeners.size).toBe(0);
  });

  it('invalidates pending work when a different card replaces the binding', async () => {
    const observation = emptyActivityObservation(new Set<string>());
    const target = createTarget();
    const registered: string[] = [];
    const first = Promise.withResolvers<RegistrationOutcome>();
    let calls = 0;
    const registerToken = (
      _registration: Registration,
      token: string
    ): Promise<RegistrationOutcome> => {
      calls += 1;
      registered.push(token);
      return calls === 1 ? first.promise : Promise.resolve('success');
    };
    let superseded = 0;
    const oldActivity = createListenable(() => Promise.resolve('old-token'));

    const oldPending = observeActivity({
      observation,
      target,
      instance: oldActivity.instance,
      onSuperseded: () => {
        superseded += 1;
      },
      registerToken,
    });
    await drainMicrotasks();
    const oldBinding = observation.binding;
    expect(registered).toEqual(['old-token']);

    const newActivity = createListenable(() => Promise.resolve('new-token'));
    await observeActivity({
      observation,
      target,
      instance: newActivity.instance,
      onSuperseded: () => {
        superseded += 1;
      },
      registerToken,
    });
    expect(superseded).toBe(1);
    expect(oldActivity.listeners.size).toBe(0);
    expect(observation.binding?.instance).toBe(newActivity.instance);
    expect(registered).toEqual(['old-token', 'new-token']);

    first.resolve('success');
    await oldPending;
    await drainMicrotasks();
    expect(oldBinding?.registration.registeredToken).toBeNull();
    expect(registered).toEqual(['old-token', 'new-token']);
    expect(observation.binding?.instance).toBe(newActivity.instance);
  });
});
