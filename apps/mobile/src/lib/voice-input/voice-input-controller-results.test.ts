import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import { createVoiceInputController } from './voice-input-controller';
import {
  createVoiceInputNativeHarness,
  deferredPermission,
  makeStartOptions,
  recordFeedback,
  type VoiceInputNativeHarness,
} from './voice-input-controller-test-helpers';

type ManualFrames = {
  cancel: Mock<(id: number) => void>;
  flush: () => void;
  pendingCount: () => number;
};

function stubManualFrames(): ManualFrames {
  const callbacks = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  const cancel = vi.fn((id: number) => {
    callbacks.delete(id);
  });
  // oxlint-disable-next-line promise/prefer-await-to-callbacks -- requestAnimationFrame is callback-based by design
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => {
    const id = nextId;
    nextId += 1;
    callbacks.set(id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', cancel);
  return {
    cancel,
    flush: () => {
      const due = [...callbacks.entries()];
      callbacks.clear();
      for (const [, callback] of due) {
        // oxlint-disable-next-line promise/prefer-await-to-callbacks -- the test invokes a queued animation frame synchronously
        callback(0);
      }
    },
    pendingCount: () => callbacks.size,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('createVoiceInputController - events and serialization', () => {
  const build = (overrides: Partial<VoiceInputNativeHarness['controls']> = {}) => {
    const harness = createVoiceInputNativeHarness(overrides);
    const controller = createVoiceInputController(harness.native);
    return { harness, controller };
  };

  describe('lifecycle events', () => {
    it('moves to listening when the native start event fires for the current session', async () => {
      const { harness, controller } = build();
      const result = await controller.start(makeStartOptions());
      expect(result).toBe(true);
      harness.emit('start', null);
      expect(controller.getSnapshot().status).toBe('listening');
    });

    it('emits the cumulative transcript for each result without merging the base draft', async () => {
      const frames = stubManualFrames();
      const { harness, controller } = build();
      const drafts: string[] = [];
      const started = await controller.start(
        makeStartOptions({
          onDraftChange: (d): void => {
            drafts.push(d);
          },
        })
      );
      expect(started).toBe(true);
      harness.emit('start', null);

      harness.emitResult('hel', false);
      frames.flush();
      expect(drafts.at(-1)).toBe('hel');
      harness.emitResult('hello', true);
      expect(drafts.at(-1)).toBe('hello');
      harness.emitResult('there', false);
      frames.flush();
      expect(drafts.at(-1)).toBe('hello there');
    });

    it('joins final segments with spaces and places the live interim last', async () => {
      const frames = stubManualFrames();
      const { harness, controller } = build();
      const drafts: string[] = [];
      await controller.start(
        makeStartOptions({
          onDraftChange: (d): void => {
            drafts.push(d);
          },
        })
      );
      harness.emit('start', null);

      harness.emitResult('first', true);
      harness.emitResult('second', true);
      harness.emitResult('interim', false);
      frames.flush();

      expect(drafts).toEqual(['first', 'first second', 'first second interim']);
    });

    it('coalesces a burst of interim results to the latest draft per frame', async () => {
      const frames = stubManualFrames();
      const { harness, controller } = build();
      const drafts: string[] = [];
      await controller.start(
        makeStartOptions({
          onDraftChange: (d): void => {
            drafts.push(d);
          },
        })
      );
      harness.emit('start', null);

      harness.emitResult('h', false);
      harness.emitResult('he', false);
      harness.emitResult('hello', false);
      expect(drafts).toEqual([]);
      expect(frames.pendingCount()).toBe(1);

      frames.flush();
      expect(drafts).toEqual(['hello']);
    });

    it('skips unchanged and whitespace-only interim results without scheduling a frame', async () => {
      const frames = stubManualFrames();
      const { harness, controller } = build();
      const drafts: string[] = [];
      await controller.start(
        makeStartOptions({
          onDraftChange: (d): void => {
            drafts.push(d);
          },
        })
      );
      harness.emit('start', null);

      harness.emitResult('   ', false);
      harness.emitResult('\t\n', false);
      expect(frames.pendingCount()).toBe(0);
      frames.flush();
      expect(drafts).toEqual([]);

      harness.emitResult('hello', false);
      frames.flush();
      expect(drafts).toEqual(['hello']);

      harness.emitResult('hello', false);
      harness.emitResult('  hello  ', false);
      expect(frames.pendingCount()).toBe(0);
      frames.flush();
      expect(drafts).toEqual(['hello']);
    });

    it('emits the reverted draft when a whitespace-only interim clears a non-empty interim', async () => {
      const frames = stubManualFrames();
      const { harness, controller } = build();
      const drafts: string[] = [];
      await controller.start(
        makeStartOptions({
          onDraftChange: (d): void => {
            drafts.push(d);
          },
        })
      );
      harness.emit('start', null);

      harness.emitResult('hello', false);
      frames.flush();
      expect(drafts).toEqual(['hello']);

      harness.emitResult('   ', false);
      expect(frames.pendingCount()).toBe(1);
      frames.flush();
      expect(drafts).toEqual(['hello', '']);
    });

    it('applies final results synchronously and cancels pending interim work', async () => {
      const frames = stubManualFrames();
      const { harness, controller } = build();
      const drafts: string[] = [];
      await controller.start(
        makeStartOptions({
          onDraftChange: (d): void => {
            drafts.push(d);
          },
        })
      );
      harness.emit('start', null);

      harness.emitResult('drafting', false);
      expect(drafts).toEqual([]);
      expect(frames.pendingCount()).toBe(1);

      harness.emitResult('final', true);
      expect(drafts).toEqual(['final']);
      expect(frames.pendingCount()).toBe(0);
      expect(frames.cancel).toHaveBeenCalledTimes(1);

      frames.flush();
      expect(drafts).toEqual(['final']);
    });

    it('never lets an already-queued interim frame overwrite a later final result', async () => {
      const callbacks: FrameRequestCallback[] = [];
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- requestAnimationFrame is callback-based by design
      vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => {
        callbacks.push(callback);
        return callbacks.length;
      });
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const { harness, controller } = build();
      const drafts: string[] = [];
      await controller.start(
        makeStartOptions({
          onDraftChange: (d): void => {
            drafts.push(d);
          },
        })
      );
      harness.emit('start', null);

      harness.emitResult('old', false);
      harness.emitResult('final', true);
      for (const callback of callbacks) {
        // oxlint-disable-next-line promise/prefer-await-to-callbacks -- the test invokes a queued animation frame synchronously
        callback(0);
      }
      expect(drafts).toEqual(['final']);
    });

    it('flushes a pending interim draft synchronously before end terminalizes', async () => {
      const frames = stubManualFrames();
      const { harness, controller } = build();
      const drafts: string[] = [];
      const statuses: string[] = [];
      await controller.start(
        makeStartOptions({
          onDraftChange: (d): void => {
            drafts.push(d);
            statuses.push(controller.getSnapshot().status);
          },
        })
      );
      harness.emit('start', null);

      harness.emitResult('pending', false);
      expect(drafts).toEqual([]);

      harness.emit('end', null);
      expect(drafts).toEqual(['pending']);
      expect(statuses).toEqual(['listening']);
      expect(controller.getSnapshot().status).toBe('idle');
      frames.flush();
      expect(drafts).toEqual(['pending']);
    });

    it('drops a pending interim draft when the session is aborting', async () => {
      const frames = stubManualFrames();
      const { harness, controller } = build();
      const drafts: string[] = [];
      await controller.start(
        makeStartOptions({
          owner: 'A',
          onDraftChange: (d): void => {
            drafts.push(d);
          },
        })
      );
      harness.emit('start', null);

      harness.emitResult('stale', false);
      const abortPromise = controller.abort('A');
      frames.flush();
      harness.emit('end', null);
      await expect(abortPromise).resolves.toBe(true);
      expect(drafts).toEqual([]);
    });

    it('cancels pending interim work when the listener subscription is removed', async () => {
      const frames = stubManualFrames();
      const { harness, controller } = build();
      const drafts: string[] = [];
      await controller.start(
        makeStartOptions({
          onDraftChange: (d): void => {
            drafts.push(d);
          },
        })
      );
      harness.emit('start', null);

      harness.emitResult('stale', false);
      expect(frames.pendingCount()).toBe(1);
      controller.dispose();
      expect(frames.pendingCount()).toBe(0);
      expect(frames.cancel).toHaveBeenCalledTimes(1);
      frames.flush();
      expect(drafts).toEqual([]);
    });

    it('falls back to a bounded timer when requestAnimationFrame is unavailable', async () => {
      vi.useFakeTimers();
      vi.stubGlobal('requestAnimationFrame', undefined);
      vi.stubGlobal('cancelAnimationFrame', undefined);
      const { harness, controller } = build();
      const drafts: string[] = [];
      await controller.start(
        makeStartOptions({
          onDraftChange: (d): void => {
            drafts.push(d);
          },
        })
      );
      harness.emit('start', null);

      harness.emitResult('hello', false);
      await vi.advanceTimersByTimeAsync(15);
      expect(drafts).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(drafts).toEqual(['hello']);
    });

    it('cancels the fallback timer when the session is disposed', async () => {
      vi.useFakeTimers();
      vi.stubGlobal('requestAnimationFrame', undefined);
      vi.stubGlobal('cancelAnimationFrame', undefined);
      const { harness, controller } = build();
      const drafts: string[] = [];
      await controller.start(
        makeStartOptions({
          onDraftChange: (d): void => {
            drafts.push(d);
          },
        })
      );
      harness.emit('start', null);

      harness.emitResult('stale', false);
      controller.dispose();
      await vi.advanceTimersByTimeAsync(100);
      expect(drafts).toEqual([]);
    });

    it('ignores empty results and empty transcripts', async () => {
      const { harness, controller } = build();
      const drafts: string[] = [];
      await controller.start(
        makeStartOptions({
          onDraftChange: (d): void => {
            drafts.push(d);
          },
        })
      );
      harness.emit('start', null);

      harness.emit('result', { isFinal: false, results: [] });
      harness.emit('result', {
        isFinal: false,
        results: [{ transcript: '', confidence: 0, segments: [] }],
      });
      expect(drafts).toEqual([]);
    });

    it('reports the no-speech feedback on nomatch, and ignores subsequent nomatch events', async () => {
      const { harness, controller } = build();
      const fb = recordFeedback();
      await controller.start(makeStartOptions({ onFeedback: fb.onFeedback }));
      harness.emit('start', null);

      harness.emit('nomatch', null);
      harness.emit('nomatch', null);

      expect(fb.feedback).toEqual([
        {
          action: 'none',
          availability: 'available',
          message: 'No speech detected. Tap the microphone to try again.',
          retryable: true,
        },
      ]);
    });

    it('reports the mapped feedback on error, and reports only the first error', async () => {
      const { harness, controller } = build();
      const fb = recordFeedback();
      await controller.start(makeStartOptions({ onFeedback: fb.onFeedback }));
      harness.emit('start', null);

      harness.emit('error', { error: 'network', message: 'offline' });
      harness.emit('error', { error: 'busy', message: 'busy' });

      expect(fb.feedback).toEqual([
        {
          action: 'none',
          availability: 'available',
          message: 'Voice input needs a connection right now. Try again.',
          retryable: true,
        },
      ]);
    });

    it('is silent on an expected abort error', async () => {
      const { harness, controller } = build();
      const fb = recordFeedback();
      await controller.start(makeStartOptions({ onFeedback: fb.onFeedback }));
      harness.emit('start', null);
      const abortPromise = controller.abort('owner1');
      harness.emit('error', { error: 'aborted', message: 'aborted' });
      harness.emit('end', null);
      await abortPromise;
      expect(fb.feedback).toEqual([]);
    });

    it('maps a non-expected aborted error through the classifier', async () => {
      const { harness, controller } = build();
      const fb = recordFeedback();
      await controller.start(makeStartOptions({ onFeedback: fb.onFeedback }));
      harness.emit('start', null);

      harness.emit('error', { error: 'aborted', message: 'aborted' });

      expect(fb.feedback).toEqual([
        {
          action: 'none',
          availability: 'available',
          message: 'Voice input stopped. Tap the microphone to try again.',
          retryable: true,
        },
      ]);
    });

    it('maps an unknown native error code to a generic retryable feedback without throwing', async () => {
      const { harness, controller } = build();
      const fb = recordFeedback();
      await controller.start(makeStartOptions({ onFeedback: fb.onFeedback }));
      harness.emit('start', null);

      harness.emit('error', {
        error: 'future-native-error',
        message: 'future',
      });

      expect(fb.feedback).toEqual([
        {
          action: 'none',
          availability: 'available',
          message: 'Voice input stopped. Tap the microphone to try again.',
          retryable: true,
        },
      ]);
    });

    it('permanently flips availability to unavailable when a service-not-allowed feedback is reported', async () => {
      const { harness, controller } = build();
      const fb = recordFeedback();
      await controller.start(makeStartOptions({ onFeedback: fb.onFeedback }));
      harness.emit('start', null);
      expect(controller.getSnapshot().availability).toBe('available');

      harness.emit('error', { error: 'service-not-allowed', message: 'no service' });
      expect(controller.getSnapshot().availability).toBe('unavailable');
      expect(fb.feedback).toEqual([
        {
          action: 'none',
          availability: 'unavailable',
          message: "Voice input isn't available on this device.",
          retryable: false,
        },
      ]);
    });

    it('keeps availability available when a language-not-supported error is reported', async () => {
      const { harness, controller } = build();
      const fb = recordFeedback();
      await controller.start(makeStartOptions({ onFeedback: fb.onFeedback }));
      harness.emit('start', null);
      expect(controller.getSnapshot().availability).toBe('available');

      harness.emit('error', { error: 'language-not-supported', message: 'unsupported lang' });
      expect(controller.getSnapshot().availability).toBe('available');
      expect(fb.feedback).toEqual([
        {
          action: 'none',
          availability: 'available',
          message:
            "Voice input isn't available for this device language. Install its offline speech files or use another app language.",
          retryable: false,
        },
      ]);
    });
  });

  describe('start serialization', () => {
    it('waits for the previous session to end before checking permission for the new owner', async () => {
      const { harness, controller } = build();
      const started = await controller.start(makeStartOptions({ owner: 'A' }));
      expect(started).toBe(true);
      harness.emit('start', null);
      expect(harness.mocks.start).toHaveBeenCalledTimes(1);

      const bDeferred = deferredPermission();
      harness.mocks.getPermissions = vi.fn(async () => {
        const permission = await bDeferred.promise;
        return permission;
      });
      harness.mocks.requestPermissions = vi.fn(async () => {
        const permission = await bDeferred.promise;
        return permission;
      });

      const second = controller.start(makeStartOptions({ owner: 'B' }));
      // Let the first microtask flush: start should have entered and initiated abort on A.
      await Promise.resolve();
      expect(harness.mocks.abort).toHaveBeenCalledTimes(1);
      expect(controller.getSnapshot().owner).toBe('A');
      expect(controller.getSnapshot().status).toBe('stopping');

      // B's permission must not be requested before A ends.
      expect(harness.mocks.getPermissions).not.toHaveBeenCalled();

      // A ends -> B can now request permission and complete startup.
      harness.emit('end', null);
      bDeferred.resolve({ granted: true, canAskAgain: true, restricted: false });
      await expect(second).resolves.toBe(true);
      expect(harness.mocks.getPermissions).toHaveBeenCalledTimes(1);
      expect(harness.mocks.start).toHaveBeenCalledTimes(2);
      expect(controller.getSnapshot().owner).toBe('B');
      expect(controller.getSnapshot().status).toBe('starting');
    });

    it('does not call native.start if dispose() races with a pending getPermissions', async () => {
      const { harness, controller } = build();
      const deferred = deferredPermission();
      harness.mocks.getPermissions = vi.fn(async () => {
        const permission = await deferred.promise;
        return permission;
      });
      harness.mocks.requestPermissions = vi.fn(async () => {
        const permission = await deferred.promise;
        return permission;
      });

      const started = controller.start(makeStartOptions({ owner: 'A' }));
      await Promise.resolve();
      // getPermissions is now in flight, waiting on the deferred.
      // The controller has no session yet; dispose should still resolve and the
      // pending permission should not trigger native.start.
      controller.dispose();
      deferred.resolve({ granted: true, canAskAgain: true, restricted: false });
      await expect(started).resolves.toBe(false);
      expect(harness.mocks.start).not.toHaveBeenCalled();
      expect(controller.getSnapshot().status).toBe('idle');
      expect(controller.getSnapshot().owner).toBeNull();
    });

    it('dispose resolves any active terminal promise and removes all listeners', async () => {
      const { harness, controller } = build();
      const started = await controller.start(makeStartOptions({ owner: 'A' }));
      expect(started).toBe(true);
      harness.emit('start', null);

      controller.dispose();
      expect(harness.listenerCount('start')).toBe(0);
      expect(harness.listenerCount('result')).toBe(0);
      expect(harness.listenerCount('nomatch')).toBe(0);
      expect(harness.listenerCount('error')).toBe(0);
      expect(harness.listenerCount('end')).toBe(0);
      expect(controller.getSnapshot().status).toBe('idle');
      expect(controller.getSnapshot().owner).toBeNull();
    });
  });
});
