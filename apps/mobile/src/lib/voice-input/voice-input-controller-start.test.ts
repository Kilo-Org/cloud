import { describe, expect, it, vi } from 'vitest';

import {
  createVoiceInputController,
  type VoiceInputControllerSnapshot,
} from './voice-input-controller';
import { type VoiceInputEngineName } from './voice-input-engine-mode';
import {
  createVoiceInputNativeHarness,
  deferredPermission,
  makeStartOptions,
  recordFeedback,
  type VoiceInputNativeHarness,
} from './voice-input-controller-test-helpers';

describe('createVoiceInputController - start and permission', () => {
  const build = (overrides: Partial<VoiceInputNativeHarness['controls']> = {}) => {
    const harness = createVoiceInputNativeHarness(overrides);
    const controller = createVoiceInputController(harness.native);
    return { harness, controller };
  };

  it('reports availability from isRecognitionAvailable()', () => {
    const { controller } = build();
    expect(controller.getSnapshot().availability).toBe('available');

    const unavailableHarness = createVoiceInputNativeHarness({ isAvailable: false });
    const unavailableController = createVoiceInputController(unavailableHarness.native);
    expect(unavailableController.getSnapshot().availability).toBe('unavailable');
  });

  it('starts idle with no owner', () => {
    const { controller } = build();
    expect(controller.getSnapshot().owner).toBeNull();
    expect(controller.getSnapshot().status).toBe('idle');
  });

  it('attaches one listener per lifecycle event for the active session only', async () => {
    const { harness, controller } = build();
    expect(harness.listenerCount('start')).toBe(0);
    await controller.start(makeStartOptions({ owner: 'A' }));
    expect(harness.listenerCount('start')).toBe(1);
    expect(harness.listenerCount('result')).toBe(1);
    expect(harness.listenerCount('nomatch')).toBe(1);
    expect(harness.listenerCount('error')).toBe(1);
    expect(harness.listenerCount('end')).toBe(1);
    harness.emit('end', null);
    expect(harness.listenerCount('start')).toBe(0);
    expect(harness.listenerCount('result')).toBe(0);
    expect(harness.listenerCount('nomatch')).toBe(0);
    expect(harness.listenerCount('error')).toBe(0);
    expect(harness.listenerCount('end')).toBe(0);
  });

  it('pins the start attempt to the engine chosen before an async permission flip', async () => {
    const os = createVoiceInputNativeHarness();
    const gateway = createVoiceInputNativeHarness();
    let preference: VoiceInputEngineName = 'os';
    const controller = createVoiceInputController(
      { os: os.native, gateway: gateway.native },
      () => preference
    );
    const permission = deferredPermission();
    os.mocks.getPermissions.mockImplementationOnce(async () => {
      const result = await permission.promise;
      return result;
    });

    const started = controller.start(makeStartOptions({ owner: 'A' }));
    await vi.waitFor(() => {
      expect(os.mocks.getPermissions).toHaveBeenCalledTimes(1);
    });
    preference = 'gateway';
    permission.resolve({ granted: true, canAskAgain: true });
    await expect(started).resolves.toBe(true);

    expect(os.mocks.start).toHaveBeenCalledTimes(1);
    expect(gateway.mocks.getPermissions).not.toHaveBeenCalled();
    expect(gateway.mocks.start).not.toHaveBeenCalled();
    expect(os.listenerCount('end')).toBe(1);
    expect(gateway.listenerCount('end')).toBe(0);

    const stopped = controller.stop('A');
    expect(os.mocks.stop).toHaveBeenCalledTimes(1);
    expect(gateway.mocks.stop).not.toHaveBeenCalled();
    os.emit('end', null);
    await expect(stopped).resolves.toBe(true);
    expect(os.listenerCount('end')).toBe(0);
    expect(gateway.listenerCount('end')).toBe(0);
  });

  it('pins an explicit attempt engine while idle probes follow the live preference', async () => {
    const os = createVoiceInputNativeHarness({ isAvailable: true, supportsOnDevice: true });
    const gateway = createVoiceInputNativeHarness({ isAvailable: false, supportsOnDevice: false });
    let preference: VoiceInputEngineName = 'os';
    const controller = createVoiceInputController(
      { os: os.native, gateway: gateway.native },
      () => preference
    );

    controller.refreshAvailability();
    expect(controller.getSnapshot().availability).toBe('available');
    expect(controller.supportsOnDevice()).toBe(true);

    preference = 'gateway';
    controller.refreshAvailability();
    expect(controller.getSnapshot().availability).toBe('unavailable');
    expect(controller.supportsOnDevice()).toBe(false);

    expect(os.listenerCount('start')).toBe(0);
    expect(gateway.listenerCount('start')).toBe(0);

    const started = controller.start(makeStartOptions({ owner: 'A', engine: 'os' }));
    await expect(started).resolves.toBe(true);
    expect(os.mocks.start).toHaveBeenCalledTimes(1);
    expect(gateway.mocks.start).not.toHaveBeenCalled();

    const aborted = controller.abort('A');
    expect(os.mocks.abort).toHaveBeenCalledTimes(1);
    expect(gateway.mocks.abort).not.toHaveBeenCalled();
    os.emit('end', null);
    await expect(aborted).resolves.toBe(true);
  });

  it('starts, routes events, stops, and aborts on the live gateway engine', async () => {
    const os = createVoiceInputNativeHarness();
    const gateway = createVoiceInputNativeHarness();
    const preference: VoiceInputEngineName = 'gateway';
    const controller = createVoiceInputController(
      { os: os.native, gateway: gateway.native },
      () => preference
    );
    const drafts: string[] = [];

    await expect(
      controller.start(
        makeStartOptions({
          owner: 'A',
          onDraftChange: (transcript): void => {
            drafts.push(transcript);
          },
        })
      )
    ).resolves.toBe(true);

    expect(gateway.mocks.getPermissions).toHaveBeenCalledTimes(1);
    expect(os.mocks.getPermissions).not.toHaveBeenCalled();
    expect(gateway.mocks.start).toHaveBeenCalledTimes(1);
    expect(os.mocks.start).not.toHaveBeenCalled();
    expect(gateway.listenerCount('start')).toBe(1);
    expect(gateway.listenerCount('result')).toBe(1);
    expect(gateway.listenerCount('end')).toBe(1);
    expect(os.listenerCount('start')).toBe(0);
    expect(os.listenerCount('result')).toBe(0);
    expect(os.listenerCount('end')).toBe(0);

    gateway.emit('start', null);
    expect(controller.getSnapshot().status).toBe('listening');
    os.emitResult('from os', true);
    gateway.emitResult('from gateway', true);
    expect(drafts).toEqual(['from gateway']);

    const stopped = controller.stop('A');
    expect(gateway.mocks.stop).toHaveBeenCalledTimes(1);
    expect(os.mocks.stop).not.toHaveBeenCalled();
    gateway.emit('end', null);
    await expect(stopped).resolves.toBe(true);
    expect(gateway.listenerCount('start')).toBe(0);
    expect(gateway.listenerCount('result')).toBe(0);
    expect(gateway.listenerCount('end')).toBe(0);

    await expect(controller.start(makeStartOptions({ owner: 'A' }))).resolves.toBe(true);
    const aborted = controller.abort('A');
    expect(gateway.mocks.abort).toHaveBeenCalledTimes(1);
    expect(os.mocks.abort).not.toHaveBeenCalled();
    gateway.emit('end', null);
    await expect(aborted).resolves.toBe(true);
    expect(gateway.listenerCount('start')).toBe(0);
    expect(gateway.listenerCount('result')).toBe(0);
    expect(gateway.listenerCount('end')).toBe(0);
  });

  it('ignores late events delivered for a previous session on the same engine', async () => {
    const gateway = createVoiceInputNativeHarness();
    const addListener = gateway.native.addListener.bind(gateway.native);
    gateway.native.addListener = (event, listener) => {
      addListener(event, listener);
      // A native bridge whose removal is a no-op still delivers stale events.
      return { remove: (): void => undefined };
    };
    const controller = createVoiceInputController(gateway.native);
    const drafts: string[] = [];
    const options = makeStartOptions({
      owner: 'A',
      onDraftChange: (transcript): void => {
        drafts.push(transcript);
      },
    });

    await expect(controller.start(options)).resolves.toBe(true);
    gateway.emit('end', null);
    await expect(controller.start(options)).resolves.toBe(true);
    gateway.emit('start', null);
    gateway.emitResult('late', true);

    expect(drafts).toEqual(['late']);
  });

  describe('availability gating', () => {
    it('returns false, reports unavailable feedback, and skips permission/start when unavailable', async () => {
      const { harness, controller } = build({ isAvailable: false });
      const fb = recordFeedback();

      const result = await controller.start({
        languageTag: 'en-US',
        onDraftChange: (): void => undefined,
        onFeedback: fb.onFeedback,
        owner: 'A',
        requiresOnDeviceRecognition: false,
      });

      expect(result).toBe(false);
      expect(fb.feedback).toEqual([
        {
          action: 'none',
          availability: 'unavailable',
          message: "Voice input isn't available on this device.",
          retryable: false,
        },
      ]);
      expect(harness.mocks.getPermissions).not.toHaveBeenCalled();
      expect(harness.mocks.requestPermissions).not.toHaveBeenCalled();
      expect(harness.mocks.start).not.toHaveBeenCalled();
      expect(controller.getSnapshot().status).toBe('idle');
    });
  });

  describe('permission flow', () => {
    it('requests permission only when not granted and canAskAgain', async () => {
      const { harness, controller } = build({
        permissionGranted: false,
        permissionCanAskAgain: true,
      });
      await controller.start(makeStartOptions());
      expect(harness.mocks.getPermissions).toHaveBeenCalledTimes(1);
      expect(harness.mocks.requestPermissions).toHaveBeenCalledTimes(1);
    });

    it('does not request permission when already granted', async () => {
      const { harness, controller } = build({ permissionGranted: true });
      await controller.start(makeStartOptions());
      expect(harness.mocks.getPermissions).toHaveBeenCalledTimes(1);
      expect(harness.mocks.requestPermissions).not.toHaveBeenCalled();
    });

    it('does not request permission when canAskAgain is false and reports open-settings', async () => {
      const { harness, controller } = build({
        permissionGranted: false,
        permissionCanAskAgain: false,
      });
      const fb = recordFeedback();

      const result = await controller.start({
        languageTag: 'en-US',
        onDraftChange: (): void => undefined,
        onFeedback: fb.onFeedback,
        owner: 'A',
        requiresOnDeviceRecognition: false,
      });

      expect(result).toBe(false);
      expect(harness.mocks.requestPermissions).not.toHaveBeenCalled();
      expect(fb.feedback).toEqual([
        {
          action: 'open-settings',
          availability: 'available',
          message: 'Microphone access is off. Enable it in Settings to use voice input.',
          retryable: false,
        },
      ]);
    });

    it('reports retryable feedback when request returns a requestable denial', async () => {
      const { harness, controller } = build();
      const permission = {
        granted: false,
        canAskAgain: true,
        restricted: false,
      };
      harness.mocks.getPermissions = vi.fn(async () => {
        const result = await Promise.resolve(permission);
        return result;
      });
      harness.mocks.requestPermissions = vi.fn(async () => {
        const result = await Promise.resolve(permission);
        return result;
      });
      const fb = recordFeedback();

      const result = await controller.start({
        languageTag: 'en-US',
        onDraftChange: (): void => undefined,
        onFeedback: fb.onFeedback,
        owner: 'A',
        requiresOnDeviceRecognition: false,
      });

      expect(result).toBe(false);
      expect(fb.feedback).toEqual([
        {
          action: 'none',
          availability: 'available',
          message: 'Microphone access is required for voice input.',
          retryable: true,
        },
      ]);
    });

    it('reports restricted feedback when the device reports a content restriction', async () => {
      const { controller } = build({
        permissionGranted: false,
        permissionCanAskAgain: false,
        permissionRestricted: true,
      });
      const fb = recordFeedback();

      const result = await controller.start({
        languageTag: 'en-US',
        onDraftChange: (): void => undefined,
        onFeedback: fb.onFeedback,
        owner: 'A',
        requiresOnDeviceRecognition: false,
      });

      expect(result).toBe(false);
      expect(fb.feedback).toEqual([
        {
          action: 'none',
          availability: 'available',
          message: 'Voice input is restricted on this device.',
          retryable: false,
        },
      ]);
    });

    it('reports client feedback and returns false when getPermissions rejects', async () => {
      const { harness, controller } = build();
      harness.mocks.getPermissions = vi.fn(async () => {
        await Promise.resolve();
        throw new Error('boom');
      });
      const fb = recordFeedback();

      const result = await controller.start({
        languageTag: 'en-US',
        onDraftChange: (): void => undefined,
        onFeedback: fb.onFeedback,
        owner: 'A',
        requiresOnDeviceRecognition: false,
      });

      expect(result).toBe(false);
      expect(fb.feedback).toEqual([
        {
          action: 'none',
          availability: 'available',
          message: 'Voice input stopped. Tap the microphone to try again.',
          retryable: true,
        },
      ]);
      expect(harness.mocks.start).not.toHaveBeenCalled();
    });

    it('reports client feedback and returns false when requestPermissions rejects', async () => {
      const { harness, controller } = build({
        permissionGranted: false,
        permissionCanAskAgain: true,
      });
      harness.mocks.getPermissions = vi.fn(async () => {
        const result = await Promise.resolve({
          granted: false,
          canAskAgain: true,
          restricted: false,
        });
        return result;
      });
      harness.mocks.requestPermissions = vi.fn(async () => {
        await Promise.resolve();
        throw new Error('boom');
      });
      const fb = recordFeedback();

      const result = await controller.start({
        languageTag: 'en-US',
        onDraftChange: (): void => undefined,
        onFeedback: fb.onFeedback,
        owner: 'A',
        requiresOnDeviceRecognition: false,
      });

      expect(result).toBe(false);
      expect(fb.feedback).toEqual([
        {
          action: 'none',
          availability: 'available',
          message: 'Voice input stopped. Tap the microphone to try again.',
          retryable: true,
        },
      ]);
      expect(harness.mocks.start).not.toHaveBeenCalled();
    });
  });

  describe('native.start invocation', () => {
    it('sets owner and starting, notifies subscribers, then calls native.start with the documented options', async () => {
      const { harness, controller } = build();
      const observed: VoiceInputControllerSnapshot[] = [];
      controller.subscribe((snap): void => {
        observed.push(snap);
      });
      const fb = recordFeedback();

      const started = await controller.start({
        languageTag: 'fr-FR',
        onDraftChange: (): void => undefined,
        onFeedback: fb.onFeedback,
        owner: 'A',
        requiresOnDeviceRecognition: false,
      });

      expect(started).toBe(true);
      expect(harness.mocks.start).toHaveBeenCalledTimes(1);
      expect(harness.mocks.start).toHaveBeenCalledWith({
        continuous: true,
        interimResults: true,
        lang: 'fr-FR',
        maxAlternatives: 1,
        requiresOnDeviceRecognition: false,
      });

      const startingSnap = observed.find(snap => snap.status === 'starting');
      expect(startingSnap).toBeDefined();
      if (startingSnap) {
        expect(startingSnap.owner).toBe('A');
        expect(startingSnap.availability).toBe('available');
      }
    });

    it('passes continuous:false when supportsContinuousRecognition returns false', async () => {
      const { harness, controller } = build({ supportsContinuous: false });
      await controller.start(makeStartOptions());
      expect(harness.mocks.start).toHaveBeenCalledWith({
        continuous: false,
        interimResults: true,
        lang: 'en-US',
        maxAlternatives: 1,
        requiresOnDeviceRecognition: false,
      });
    });

    it('catches a synchronous native.start throw, reports client once, terminalizes, and returns false', async () => {
      const { harness, controller } = build();
      harness.mocks.start = vi.fn((): void => {
        throw new Error('boom');
      });
      const fb = recordFeedback();

      const result = await controller.start({
        languageTag: 'en-US',
        onDraftChange: (): void => undefined,
        onFeedback: fb.onFeedback,
        owner: 'A',
        requiresOnDeviceRecognition: false,
      });

      expect(result).toBe(false);
      expect(fb.feedback).toEqual([
        {
          action: 'none',
          availability: 'available',
          message: 'Voice input stopped. Tap the microphone to try again.',
          retryable: true,
        },
      ]);
      expect(controller.getSnapshot().owner).toBeNull();
      expect(controller.getSnapshot().status).toBe('idle');
    });
  });
});
