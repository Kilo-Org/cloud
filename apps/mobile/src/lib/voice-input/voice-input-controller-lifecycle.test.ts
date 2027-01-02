import { describe, expect, it } from 'vitest';

import { createVoiceInputController } from './voice-input-controller';
import {
  createVoiceInputNativeHarness,
  makeStartOptions,
  type VoiceInputNativeHarness,
} from './voice-input-controller-test-helpers';
import { type VoiceInputFeedback } from './voice-input-state';

async function isPending<T>(promise: Promise<T>): Promise<boolean> {
  const sentinel = Symbol('pending');
  const result = await Promise.race([promise, Promise.resolve(sentinel)]);
  return result === sentinel;
}

function capture<T>(): { items: T[]; push: (value: T) => void } {
  const items: T[] = [];
  const push = (value: T): void => {
    items.push(value);
  };
  return { items, push };
}

type Controller = ReturnType<typeof createVoiceInputController>;

async function startActive(
  harness: VoiceInputNativeHarness,
  controller: Controller,
  options = makeStartOptions()
): Promise<void> {
  await controller.start(options);
  harness.emit('start', null);
}

const clientErrorFeedback: VoiceInputFeedback = {
  action: 'none',
  availability: 'available',
  message: 'Voice input stopped. Tap the microphone to try again.',
  retryable: true,
};

describe('createVoiceInputController - lifecycle', () => {
  const build = (overrides: Partial<VoiceInputNativeHarness['controls']> = {}) => {
    const harness = createVoiceInputNativeHarness(overrides);
    const controller = createVoiceInputController(harness.native);
    return { harness, controller };
  };
  describe('subscribe', () => {
    it('notifies for starting, listening, stopping, and idle transitions', async () => {
      const { harness, controller } = build();
      const observed: string[] = [];
      controller.subscribe(snap => {
        observed.push(snap.status);
      });
      await expect(controller.start(makeStartOptions({ owner: 'A' }))).resolves.toBe(true);
      harness.emit('start', null);
      const stopped = controller.stop('A');
      harness.emit('end', null);
      await expect(stopped).resolves.toBe(true);
      expect(observed).toEqual(
        expect.arrayContaining(['starting', 'listening', 'stopping', 'idle'])
      );
    });
    it('unsubscribe stops further notifications', async () => {
      const { harness, controller } = build();
      const observed: string[] = [];
      const unsubscribe = controller.subscribe(snap => {
        observed.push(snap.status);
      });
      unsubscribe();
      await controller.start(makeStartOptions());
      harness.emit('start', null);
      expect(observed).toEqual([]);
    });
  });
  describe('end and terminalization', () => {
    it('clears the owner, sets idle, and resolves the terminal promise with success', async () => {
      const { harness, controller } = build();
      await startActive(harness, controller);
      const stopPromise = controller.stop('owner1');
      harness.emit('end', null);
      await expect(stopPromise).resolves.toBe(true);
      expect(controller.getSnapshot().owner).toBeNull();
      expect(controller.getSnapshot().status).toBe('idle');
    });
    it('resolves the terminal promise with false when a failure was reported before end', async () => {
      const { harness, controller } = build();
      await startActive(harness, controller);
      const stopPromise = controller.stop('owner1');
      harness.emit('error', { error: 'no-speech', message: 'no speech' });
      harness.emit('end', null);
      await expect(stopPromise).resolves.toBe(false);
      expect(controller.getSnapshot().status).toBe('idle');
    });
    it('ignores duplicate or late events after terminalization', async () => {
      const { harness, controller } = build();
      const drafts = capture<string>();
      const feedback = capture<VoiceInputFeedback>();
      await startActive(
        harness,
        controller,
        makeStartOptions({ owner: 'A', onDraftChange: drafts.push, onFeedback: feedback.push })
      );
      harness.emitResult('hello', false);
      harness.emit('end', null);
      await controller.stop('A');
      drafts.items.length = 0;
      feedback.items.length = 0;
      harness.emitResult('late', false);
      harness.emit('error', { error: 'no-speech', message: 'late' });
      harness.emit('end', null);
      expect(drafts.items).toEqual([]);
      expect(feedback.items).toEqual([]);
      expect(controller.getSnapshot().status).toBe('idle');
    });
  });
  describe('stop', () => {
    it('returns true when there is no active session', async () => {
      const { harness, controller } = build();
      await expect(controller.stop('A')).resolves.toBe(true);
      expect(harness.mocks.stop).not.toHaveBeenCalled();
    });
    it('returns true for a non-owner call and leaves the active session alone', async () => {
      const { harness, controller } = build();
      await startActive(harness, controller, makeStartOptions({ owner: 'A' }));
      await expect(controller.stop('B')).resolves.toBe(true);
      expect(harness.mocks.stop).not.toHaveBeenCalled();
      expect(controller.getSnapshot().owner).toBe('A');
      expect(controller.getSnapshot().status).toBe('listening');
    });
    it('owner stop calls native.stop once, sets stopping, and resolves only after end', async () => {
      const { harness, controller } = build();
      await startActive(harness, controller, makeStartOptions({ owner: 'A' }));
      const stopPromise = controller.stop('A');
      expect(harness.mocks.stop).toHaveBeenCalledTimes(1);
      expect(controller.getSnapshot().status).toBe('stopping');
      expect(await isPending(stopPromise)).toBe(true);
      harness.emit('end', null);
      await expect(stopPromise).resolves.toBe(true);
    });
    it('keeps stopping when a late native start arrives after stop until end settles the session', async () => {
      const { harness, controller } = build();
      const observed: string[] = [];
      controller.subscribe(snap => {
        observed.push(snap.status);
      });
      await controller.start(makeStartOptions({ owner: 'A' }));
      const stopPromise = controller.stop('A');
      expect(controller.getSnapshot().status).toBe('stopping');
      harness.emit('start', null);
      expect(controller.getSnapshot().status).toBe('stopping');
      expect(observed).not.toContain('listening');
      expect(await isPending(stopPromise)).toBe(true);
      harness.emit('end', null);
      await expect(stopPromise).resolves.toBe(true);
      expect(controller.getSnapshot().status).toBe('idle');
    });
    it('records a late start during stopping so stop-during-preparation can report transcribing', async () => {
      const { harness, controller } = build();
      await controller.start(makeStartOptions({ owner: 'A' }));
      const stopPromise = controller.stop('A');
      harness.emit('start', null);
      expect(controller.getSnapshot().status).toBe('stopping');
      harness.emit('transcribing', null);
      expect(controller.getSnapshot().status).toBe('transcribing');
      harness.emit('end', null);
      await expect(stopPromise).resolves.toBe(true);
    });
    it('continues to process result events before end so the draft is updated', async () => {
      const { harness, controller } = build();
      const drafts = capture<string>();
      await startActive(harness, controller, makeStartOptions({ onDraftChange: drafts.push }));
      const stopPromise = controller.stop('owner1');
      harness.emitResult('final word', true);
      expect(drafts.items.at(-1)).toBe('final word');
      harness.emit('end', null);
      await expect(stopPromise).resolves.toBe(true);
    });
    it('keeps abort suppression when stop follows abort before end', async () => {
      const { harness, controller } = build();
      const drafts = capture<string>();
      const feedback = capture<VoiceInputFeedback>();
      await startActive(
        harness,
        controller,
        makeStartOptions({ owner: 'A', onDraftChange: drafts.push, onFeedback: feedback.push })
      );
      const abortPromise = controller.abort('A');
      const stopPromise = controller.stop('A');
      expect(controller.getSnapshot().status).toBe('stopping');
      harness.emitResult('stale', false);
      harness.emit('nomatch', null);
      harness.emit('error', { error: 'aborted', message: 'aborted' });
      expect(drafts.items).toEqual([]);
      expect(feedback.items).toEqual([]);
      harness.emit('end', null);
      await expect(abortPromise).resolves.toBe(true);
      await expect(stopPromise).resolves.toBe(true);
      expect(controller.getSnapshot().status).toBe('idle');
    });
    it('suppresses events and reports only the client error when native.stop emits lifecycle events and throws', async () => {
      const { harness, controller } = build();
      const drafts = capture<string>();
      const feedback = capture<VoiceInputFeedback>();
      await controller.start(
        makeStartOptions({ owner: 'A', onDraftChange: drafts.push, onFeedback: feedback.push })
      );
      harness.mocks.stop = ((): void => {
        harness.emit('start', null);
        harness.emit('transcribing', null);
        harness.emit('progress', null);
        throw new Error('boom');
      }) as typeof harness.mocks.stop;
      harness.mocks.abort.mockImplementation((): void => {
        harness.emitResult('stale', false);
        harness.emit('nomatch', null);
        harness.emit('error', { error: 'aborted', message: 'aborted' });
      });
      await expect(controller.stop('A')).resolves.toBe(false);
      expect(harness.mocks.abort).toHaveBeenCalledTimes(1);
      expect(drafts.items).toEqual([]);
      expect(feedback.items).toEqual([clientErrorFeedback]);
      expect(controller.getSnapshot().status).toBe('idle');
    });
    it('reports client, terminalizes safely, and resolves false when native.stop throws', async () => {
      const { harness, controller } = build();
      harness.mocks.stop = ((): void => {
        throw new Error('boom');
      }) as typeof harness.mocks.stop;
      const feedback = capture<VoiceInputFeedback>();
      await startActive(harness, controller, makeStartOptions({ onFeedback: feedback.push }));
      await expect(controller.stop('owner1')).resolves.toBe(false);
      expect(feedback.items).toEqual([clientErrorFeedback]);
      expect(controller.getSnapshot().owner).toBeNull();
      expect(controller.getSnapshot().status).toBe('idle');
    });
  });
  describe('abort', () => {
    it('returns true when there is no active session', async () => {
      const { harness, controller } = build();
      await expect(controller.abort()).resolves.toBe(true);
      expect(harness.mocks.abort).not.toHaveBeenCalled();
    });
    it('returns true for a specified non-owner call', async () => {
      const { harness, controller } = build();
      await startActive(harness, controller, makeStartOptions({ owner: 'A' }));
      await expect(controller.abort('B')).resolves.toBe(true);
      expect(harness.mocks.abort).not.toHaveBeenCalled();
      expect(controller.getSnapshot().owner).toBe('A');
    });
    it('active abort sets expectedAbort and stopping, calls native.abort once, and resolves after end', async () => {
      const { harness, controller } = build();
      await startActive(harness, controller, makeStartOptions({ owner: 'A' }));
      const abortPromise = controller.abort('A');
      expect(harness.mocks.abort).toHaveBeenCalledTimes(1);
      expect(controller.getSnapshot().status).toBe('stopping');
      expect(await isPending(abortPromise)).toBe(true);
      harness.emit('error', { error: 'aborted', message: 'aborted' });
      harness.emit('end', null);
      await expect(abortPromise).resolves.toBe(true);
    });
    it('terminalizes safely and resolves false when native.abort throws', async () => {
      const { harness, controller } = build();
      harness.mocks.abort = ((): void => {
        throw new Error('boom');
      }) as typeof harness.mocks.abort;
      await startActive(harness, controller, makeStartOptions({ owner: 'A' }));
      await expect(controller.abort('A')).resolves.toBe(false);
      expect(controller.getSnapshot().owner).toBeNull();
      expect(controller.getSnapshot().status).toBe('idle');
    });
  });
  describe('abortEngine', () => {
    const buildEngines = () => {
      const os = createVoiceInputNativeHarness();
      const gateway = createVoiceInputNativeHarness();
      const controller = createVoiceInputController(
        { os: os.native, gateway: gateway.native },
        () => 'os'
      );
      return { gateway, os, controller };
    };

    it.each(['listening', 'transcribing'] as const)(
      'aborts an active gateway session in the %s phase',
      async phase => {
        const { gateway, os, controller } = buildEngines();
        await controller.start(makeStartOptions({ engine: 'gateway' }));
        gateway.emit('start', null);
        if (phase === 'transcribing') {
          gateway.emit('transcribing', null);
        }

        controller.abortEngine('gateway');

        expect(gateway.mocks.abort).toHaveBeenCalledTimes(1);
        expect(os.mocks.abort).not.toHaveBeenCalled();
        expect(controller.getSnapshot().status).toBe('stopping');
        gateway.emit('end', null);
        expect(controller.getSnapshot().status).toBe('idle');
      }
    );

    it('aborts an active gateway session in the stopping phase', async () => {
      const { gateway, os, controller } = buildEngines();
      await controller.start(makeStartOptions({ engine: 'gateway' }));
      gateway.emit('start', null);
      const stopping = controller.stop('owner1');
      expect(controller.getSnapshot().status).toBe('stopping');

      controller.abortEngine('gateway');

      expect(gateway.mocks.abort).toHaveBeenCalledTimes(1);
      expect(os.mocks.abort).not.toHaveBeenCalled();
      gateway.emit('end', null);
      await expect(stopping).resolves.toBe(true);
      expect(controller.getSnapshot().status).toBe('idle');
    });

    it('terminalizes synchronously when gateway abort emits end', async () => {
      const { gateway, controller } = buildEngines();
      await controller.start(makeStartOptions({ engine: 'gateway' }));
      gateway.emit('start', null);
      gateway.mocks.abort.mockImplementationOnce((): void => {
        gateway.emit('end', null);
      });

      controller.abortEngine('gateway');

      expect(gateway.mocks.abort).toHaveBeenCalledTimes(1);
      expect(controller.getSnapshot()).toMatchObject({ owner: null, status: 'idle' });
    });

    it('leaves an active OS session untouched', async () => {
      const { gateway, os, controller } = buildEngines();
      await controller.start(makeStartOptions({ engine: 'os' }));
      os.emit('start', null);

      controller.abortEngine('gateway');

      expect(gateway.mocks.abort).not.toHaveBeenCalled();
      expect(os.mocks.abort).not.toHaveBeenCalled();
      expect(controller.getSnapshot()).toMatchObject({ owner: 'owner1', status: 'listening' });
    });
  });
  describe('dispose', () => {
    it('removes every permanent native listener and clears subscribers', () => {
      const { harness, controller } = build();
      controller.subscribe((): void => undefined);
      controller.dispose();
      expect(harness.listenerCount('start')).toBe(0);
      expect(harness.listenerCount('result')).toBe(0);
      expect(harness.listenerCount('nomatch')).toBe(0);
      expect(harness.listenerCount('error')).toBe(0);
      expect(harness.listenerCount('end')).toBe(0);
    });
    it('initiates an expected abort when active, terminalizes safely, and resolves', async () => {
      const { harness, controller } = build();
      const feedback = capture<VoiceInputFeedback>();
      await startActive(
        harness,
        controller,
        makeStartOptions({ owner: 'A', onFeedback: feedback.push })
      );
      controller.dispose();
      expect(harness.mocks.abort).toHaveBeenCalledTimes(1);
      expect(feedback.items).toEqual([]);
      expect(controller.getSnapshot().owner).toBeNull();
      expect(controller.getSnapshot().status).toBe('idle');
    });
    it('resolves even when the native module never emits end after abort', async () => {
      const { harness, controller } = build();
      await startActive(harness, controller, makeStartOptions({ owner: 'A' }));
      controller.dispose();
      expect(controller.getSnapshot().status).toBe('idle');
    });
  });
});
