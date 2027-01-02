/* eslint-disable max-lines -- the toggle consent-gating suite shares the createVoiceInputActions harness. */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, TestRenderer } from '@/test/renderer';

import {
  type VoiceInputControllerSnapshot,
  type VoiceInputStartOptions,
} from './voice-input-controller';
import { createVoiceInputActions, shouldAbortVoiceInputForOwner } from './use-voice-input-actions';
import { __resetVoiceInputLanguageTagCacheForTests } from './voice-input-language';
import { useVoiceRecognitionLanguages } from './use-voice-recognition-languages';

const hapticsMock = vi.hoisted(() => ({
  impactAsync: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

const accessibilityMock = vi.hoisted(() => ({
  announceForAccessibility: vi.fn(),
}));

const alertMock = vi.hoisted(() => ({
  alert: vi.fn(),
}));

const linkingMock = vi.hoisted(() => ({
  openSettings: vi.fn(),
}));

// Mutable so tests can pin the platform: one implementation serves both, and
// these tests pin the same behavior on each.
const platformMock = vi.hoisted(() => ({ OS: 'ios' }));

const toastMock = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  dismiss: vi.fn(),
  success: vi.fn(),
}));

const localizationMock = vi.hoisted(() => ({
  getLocales: vi.fn<() => { languageTag: string }[]>(() => [{ languageTag: 'en-US' }]),
}));

const getSupportedLocalesMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ locales: string[]; installedLocales: string[] }>>().mockResolvedValue({
    locales: ['en-US', 'nl-NL'],
    installedLocales: ['en-US'],
  })
);

const gatewayPreferenceMock = vi.hoisted(() => ({
  isGatewayTranscriptionEnabled: vi.fn<() => boolean>(() => false),
  readGatewayTranscriptionModel: vi.fn<() => { id: string; name: string } | null>(() => null),
}));

const triggerOfflineModelDownloadMock = vi.hoisted(() =>
  vi
    .fn<(options: { locale: string }) => Promise<{ status: string; message: string }>>()
    .mockResolvedValue({ status: 'download_success', message: '' })
);

vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium' },
  impactAsync: hapticsMock.impactAsync,
}));

vi.mock('expo-localization', () => ({
  getLocales: localizationMock.getLocales,
}));

vi.mock('./gateway/gateway-transcription-preference', () => gatewayPreferenceMock);

vi.mock('expo-speech-recognition', () => ({
  ExpoSpeechRecognitionModule: {
    getSupportedLocales: getSupportedLocalesMock,
    androidTriggerOfflineModelDownload: triggerOfflineModelDownloadMock,
  },
}));

vi.mock('sonner-native', () => ({
  toast: toastMock,
}));

vi.mock('react-native', () => ({
  AccessibilityInfo: accessibilityMock,
  Alert: alertMock,
  AppState: { addEventListener: vi.fn() },
  Linking: linkingMock,
  Platform: platformMock,
}));

const mockController = vi.hoisted(() => {
  type Subscriber = (snapshot: VoiceInputControllerSnapshot) => void;
  const subscribers = new Set<Subscriber>();
  let snapshot: VoiceInputControllerSnapshot = {
    availability: 'available',
    owner: null,
    status: 'idle',
  };

  return {
    abort: vi.fn<(owner?: string) => Promise<boolean>>().mockResolvedValue(true),
    getSnapshot: vi.fn<() => VoiceInputControllerSnapshot>(() => snapshot),
    setSnapshot(next: VoiceInputControllerSnapshot): void {
      snapshot = next;
      for (const subscriber of subscribers) {
        subscriber(next);
      }
    },
    start: vi.fn<(options: VoiceInputStartOptions) => Promise<boolean>>().mockResolvedValue(true),
    stop: vi.fn<(owner: string) => Promise<boolean>>().mockResolvedValue(true),
    refreshAvailability: vi.fn<() => void>(),
    subscribe: vi.fn<(listener: Subscriber) => () => void>(listener => {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    }),
    supportsOnDevice: vi.fn<() => boolean>(() => true),
  };
});

const voiceNetworkConsentMock = vi.hoisted(() => ({
  readVoiceNetworkConsent: vi.fn<(userId: string) => Promise<'granted' | 'declined' | 'unset'>>(),
  writeVoiceNetworkConsent:
    vi.fn<(userId: string, value: 'granted' | 'declined') => Promise<boolean>>(),
}));

vi.mock('./native-voice-input', () => ({
  voiceInputController: mockController,
}));

vi.mock('./voice-network-consent', () => voiceNetworkConsentMock);

type ActionHarness = {
  actions: {
    abort: () => Promise<boolean>;
    settleBeforeSubmit: () => Promise<boolean>;
    toggle: () => Promise<void>;
  };
  disabled: ReturnType<typeof vi.fn>;
  draft: ReturnType<typeof vi.fn>;
  onTranscript: ReturnType<typeof vi.fn>;
  openTranscriptionModelPicker: ReturnType<typeof vi.fn>;
  owner: string;
  setDisabled: (disabled: boolean) => void;
  setOwnerAlive: (alive: boolean) => void;
  setUserId: (next: string | undefined) => void;
};

function buildActions(
  overrides: {
    disabled?: boolean;
    draft?: string;
    languageTag?: string | null;
    owner?: string;
    userId?: string;
  } = {}
): ActionHarness {
  const owner = overrides.owner ?? 'owner-A';
  const draft = vi.fn<() => string>(() => overrides.draft ?? 'draft text');
  const onTranscript = vi.fn<(nextTranscript: string) => void>();
  const disabledState = { current: overrides.disabled ?? false };
  const disabled = vi.fn<() => boolean>(() => disabledState.current);
  // Mutable so a test can change the account while an alert is open.
  const account = { current: overrides.userId };
  const userId = vi.fn<() => string | undefined>(() => account.current);
  const ownerAlive = { current: true };
  const openTranscriptionModelPicker = vi.fn<() => void>();
  const languageTag = overrides.languageTag;

  const actions = createVoiceInputActions({
    controller: mockController,
    getDisabled: disabled,
    getDraft: draft,
    getLanguageTag: languageTag === undefined ? undefined : () => languageTag,
    getOnTranscript: () => onTranscript,
    getOwner: () => owner,
    getUserId: userId,
    isOwnerAlive: () => ownerAlive.current,
    openTranscriptionModelPicker,
  });

  return {
    actions,
    disabled,
    draft,
    onTranscript,
    openTranscriptionModelPicker,
    owner,
    setDisabled: (next: boolean) => {
      disabledState.current = next;
    },
    setOwnerAlive: (alive: boolean) => {
      ownerAlive.current = alive;
    },
    setUserId: (next: string | undefined) => {
      account.current = next;
    },
  };
}

async function flushPendingTasks(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setImmediate(() => {
    resolve(undefined);
  });
  await promise;
}

function VoiceRecognitionLanguagesConsumer() {
  useVoiceRecognitionLanguages();
  return null;
}

async function mountVoiceRecognitionLanguagesConsumer(): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(createElement(VoiceRecognitionLanguagesConsumer));
    await Promise.resolve();
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  await flushPendingTasks();
  return renderer;
}

function idleSnapshot(): VoiceInputControllerSnapshot {
  return { availability: 'available', owner: null, status: 'idle' };
}

function activeSnapshot(
  owner: string,
  status: VoiceInputControllerSnapshot['status']
): VoiceInputControllerSnapshot {
  return { availability: 'available', owner, status };
}

describe('useVoiceInput integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockController.setSnapshot(idleSnapshot());
    mockController.supportsOnDevice.mockReturnValue(true);
    mockController.refreshAvailability.mockReset();
    voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');
    localizationMock.getLocales.mockReturnValue([{ languageTag: 'en-US' }]);
    getSupportedLocalesMock.mockResolvedValue({
      locales: ['en-US', 'nl-NL'],
      installedLocales: ['en-US'],
    });
    gatewayPreferenceMock.isGatewayTranscriptionEnabled.mockReturnValue(false);
    gatewayPreferenceMock.readGatewayTranscriptionModel.mockReturnValue(null);
    __resetVoiceInputLanguageTagCacheForTests();
  });

  afterEach(async () => {
    await i18n.changeLanguage('en');
    platformMock.OS = 'ios';
    vi.clearAllMocks();
  });

  describe('createVoiceInputActions', () => {
    describe('settleBeforeSubmit', () => {
      it('delegates stop(owner) when the public snapshot is idle so a pending start is cancelled', async () => {
        const { actions } = buildActions();
        mockController.setSnapshot(idleSnapshot());
        mockController.stop.mockResolvedValueOnce(true);

        const result = await actions.settleBeforeSubmit();

        expect(result).toBe(true);
        expect(mockController.stop).toHaveBeenCalledWith(expect.any(String));
      });

      it('delegates stop(owner) and returns the controllers result when this owner is active', async () => {
        const { actions, owner } = buildActions();
        mockController.setSnapshot(activeSnapshot(owner, 'listening'));
        mockController.stop.mockResolvedValueOnce(true);

        const result = await actions.settleBeforeSubmit();

        expect(mockController.stop).toHaveBeenCalledWith(owner);
        expect(result).toBe(true);
      });
    });

    describe('toggle', () => {
      it('starts when idle, preparing the draft and passing transcript callbacks', async () => {
        const { actions, draft, onTranscript, openTranscriptionModelPicker, owner } = buildActions({
          draft: 'hello',
        });
        mockController.setSnapshot(idleSnapshot());
        localizationMock.getLocales.mockReturnValue([{ languageTag: 'nl-NL' }]);

        await actions.toggle();

        expect(mockController.start).toHaveBeenCalledTimes(1);
        const startOptions = mockController.start.mock.calls[0]?.[0];
        if (!startOptions) {
          throw new Error('controller.start was not called');
        }
        expect(draft).toHaveBeenCalledTimes(1);
        expect(startOptions.languageTag).toBe('en-US');
        expect(startOptions.owner).toBe(owner);
        expect(startOptions.onDraftChange).toBe(onTranscript);
        // The engine's feedback is delivered through the owner's bound
        // navigation, so an alert raised long after this render still knows
        // which root owns it.
        startOptions.onFeedback({
          action: 'open-transcription-settings',
          availability: 'available',
          message: "This transcription model isn't available. Pick another one in Preferences.",
          retryable: false,
        });
        const chooseModel = alertMock.alert.mock.calls.at(-1)?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        chooseModel?.find(button => button.text === 'Choose a model')?.onPress?.();
        expect(openTranscriptionModelPicker).toHaveBeenCalledTimes(1);
      });

      it('uses the persisted language choice instead of resolving the app language', async () => {
        const { actions } = buildActions({ languageTag: 'nl-NL', userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('granted');

        await actions.toggle();

        expect(mockController.start).toHaveBeenCalledTimes(1);
        const startOptions = mockController.start.mock.calls[0]?.[0];
        if (!startOptions) {
          throw new Error('controller.start was not called');
        }
        expect(startOptions.languageTag).toBe('nl-NL');
      });

      it('reconciles a gateway language tag onto the device locale before starting', async () => {
        const { actions } = buildActions({ languageTag: 'zh-Hans', userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('granted');
        getSupportedLocalesMock.mockResolvedValue({
          locales: ['zh-CN', 'en-US'],
          installedLocales: ['zh-CN'],
        });

        await actions.toggle();

        expect(mockController.start).toHaveBeenCalledTimes(1);
        expect(mockController.start.mock.calls[0]?.[0]?.languageTag).toBe('zh-CN');
      });

      it('reconciles a device locale onto the app language in gateway mode without a device fetch', async () => {
        const { actions } = buildActions({ languageTag: 'de-DE', userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        gatewayPreferenceMock.isGatewayTranscriptionEnabled.mockReturnValue(true);

        await actions.toggle();

        expect(mockController.start).toHaveBeenCalledTimes(1);
        expect(mockController.start.mock.calls[0]?.[0]?.languageTag).toBe('de');
        expect(getSupportedLocalesMock).not.toHaveBeenCalled();
      });

      it('resolves the app/device language when no language choice is persisted', async () => {
        const { actions } = buildActions({ languageTag: null });
        mockController.setSnapshot(idleSnapshot());
        localizationMock.getLocales.mockReturnValue([{ languageTag: 'en-US' }]);

        await actions.toggle();

        expect(mockController.start).toHaveBeenCalledTimes(1);
        const startOptions = mockController.start.mock.calls[0]?.[0];
        if (!startOptions) {
          throw new Error('controller.start was not called');
        }
        expect(startOptions.languageTag).toBe('en-US');
      });

      it('resolves an en-DE device locale to en-US when the supported list contains en-AU and en-US', async () => {
        const { actions } = buildActions();
        mockController.setSnapshot(idleSnapshot());
        localizationMock.getLocales.mockReturnValue([{ languageTag: 'en-DE' }]);
        getSupportedLocalesMock.mockResolvedValue({
          locales: ['en-AU', 'en-US'],
          installedLocales: ['en-US'],
        });

        await actions.toggle();

        const startOptions = mockController.start.mock.calls[0]?.[0];
        if (!startOptions) {
          throw new Error('controller.start was not called');
        }
        expect(startOptions.languageTag).toBe('en-US');
      });

      it('emits a medium haptic and stops when already listening', async () => {
        const { actions, owner } = buildActions();
        mockController.setSnapshot(activeSnapshot(owner, 'listening'));

        await actions.toggle();

        expect(hapticsMock.impactAsync).toHaveBeenCalledWith('medium');
        expect(mockController.stop).toHaveBeenCalledWith(owner);
      });

      it('does nothing while starting or stopping', async () => {
        const { actions, owner } = buildActions();
        mockController.setSnapshot(activeSnapshot(owner, 'starting'));

        await actions.toggle();

        expect(hapticsMock.impactAsync).not.toHaveBeenCalled();
        expect(mockController.stop).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
      });

      it('does nothing when disabled', async () => {
        const { actions } = buildActions({ disabled: true });
        mockController.setSnapshot(idleSnapshot());

        await actions.toggle();

        expect(mockController.start).not.toHaveBeenCalled();
      });

      it('gateway mode: starts without the consent disclosure and ignores any stored model', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        gatewayPreferenceMock.isGatewayTranscriptionEnabled.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');

        await actions.toggle();

        // The gateway engine resolves the model itself (the stored choice,
        // else the first catalogue entry), so the action layer starts the
        // session without a model precondition.
        expect(mockController.start).toHaveBeenCalledTimes(1);
        expect(mockController.start.mock.calls[0]?.[0]?.requiresOnDeviceRecognition).toBe(false);
        expect(alertMock.alert).not.toHaveBeenCalled();
        expect(toastMock.error).not.toHaveBeenCalled();
        expect(voiceNetworkConsentMock.readVoiceNetworkConsent).not.toHaveBeenCalled();
      });

      it('gateway mode while listening: stops the session through the controller', async () => {
        const { actions, owner } = buildActions();
        mockController.setSnapshot(activeSnapshot(owner, 'listening'));
        gatewayPreferenceMock.isGatewayTranscriptionEnabled.mockReturnValue(true);

        await actions.toggle();

        expect(hapticsMock.impactAsync).toHaveBeenCalledWith('medium');
        expect(mockController.stop).toHaveBeenCalledWith(owner);
        expect(mockController.start).not.toHaveBeenCalled();
      });

      it('gateway mode while transcribing: aborts the hung upload instead of starting', async () => {
        const { actions, owner } = buildActions();
        mockController.setSnapshot(activeSnapshot(owner, 'transcribing'));
        gatewayPreferenceMock.isGatewayTranscriptionEnabled.mockReturnValue(true);

        await actions.toggle();

        expect(mockController.abort).toHaveBeenCalledWith(owner);
        expect(mockController.start).not.toHaveBeenCalled();
        expect(mockController.stop).not.toHaveBeenCalled();
      });

      it('device mode: keeps the OS consent flow', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');

        await actions.toggle();

        expect(mockController.start).not.toHaveBeenCalled();
        expect(alertMock.alert).toHaveBeenCalledTimes(1);
      });

      it('starts with on-device recognition when on-device is supported regardless of consent', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');

        await actions.toggle();

        expect(mockController.start).toHaveBeenCalledTimes(1);
        expect(mockController.start.mock.calls[0]?.[0]?.requiresOnDeviceRecognition).toBe(true);
        expect(alertMock.alert).not.toHaveBeenCalled();
        expect(toastMock.error).not.toHaveBeenCalled();
      });

      it('starts with network recognition when on-device is unsupported and consent is granted', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('granted');

        await actions.toggle();

        expect(mockController.start).toHaveBeenCalledTimes(1);
        expect(mockController.start.mock.calls[0]?.[0]?.requiresOnDeviceRecognition).toBe(false);
      });

      it('raises the disclosure again and does not start when consent is declined on a device without on-device recognition', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');

        await actions.toggle();

        expect(mockController.start).not.toHaveBeenCalled();
        expect(alertMock.alert).toHaveBeenCalledTimes(1);
        expect(alertMock.alert).toHaveBeenCalledWith(
          'Speech is processed online',
          expect.stringContaining('This device cannot transcribe offline'),
          expect.any(Array),
          { cancelable: true }
        );
        expect(toastMock.error).not.toHaveBeenCalled();
      });

      it('persists granted and starts network recognition when the declined disclosure Allow action is pressed', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');
        voiceNetworkConsentMock.writeVoiceNetworkConsent.mockResolvedValue(true);

        await actions.toggle();

        const buttons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const allow = buttons?.find(button => button.text === 'Allow');
        allow?.onPress?.();
        await flushPendingTasks();

        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).toHaveBeenCalledWith(
          'user-1',
          'granted'
        );
        expect(mockController.start).toHaveBeenCalledTimes(1);
        expect(mockController.start.mock.calls[0]?.[0]?.requiresOnDeviceRecognition).toBe(false);
      });

      it('keeps the refusal without starting when the declined disclosure Not now action is pressed', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');

        await actions.toggle();

        const buttons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const notNow = buttons?.find(button => button.text === 'Not now');
        notNow?.onPress?.();

        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).toHaveBeenCalledWith(
          'user-1',
          'declined'
        );
        expect(mockController.start).not.toHaveBeenCalled();
      });

      it('keeps voice input available after Not now and re-offers the disclosure on the next tap', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');

        await actions.toggle();

        const firstButtons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        firstButtons?.find(button => button.text === 'Not now')?.onPress?.();

        // The refusal is recorded, nothing starts, and the recognizer stays
        // available: the microphone is still there for the next tap.
        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).toHaveBeenCalledWith(
          'user-1',
          'declined'
        );
        expect(mockController.start).not.toHaveBeenCalled();
        expect(mockController.getSnapshot().availability).toBe('available');

        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');
        await actions.toggle();

        // The declined record does not turn the microphone into a dead end.
        expect(alertMock.alert).toHaveBeenCalledTimes(2);
        expect(mockController.start).not.toHaveBeenCalled();
      });

      it('re-probes the recognizer on every tap and explains an unavailable one instead of asking for consent', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('granted');
        mockController.refreshAvailability.mockImplementation(() => {
          mockController.setSnapshot({ availability: 'unavailable', owner: null, status: 'idle' });
        });

        await actions.toggle();

        expect(mockController.refreshAvailability).toHaveBeenCalledTimes(1);
        expect(mockController.start).not.toHaveBeenCalled();
        expect(voiceNetworkConsentMock.readVoiceNetworkConsent).not.toHaveBeenCalled();
        expect(alertMock.alert).not.toHaveBeenCalled();
        expect(toastMock.error).toHaveBeenCalledWith(
          "Voice input isn't available on this device.",
          { id: 'voice-input-feedback' }
        );
      });

      it('starts on the next tap once the recognizer answers available again', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('granted');
        mockController.refreshAvailability.mockImplementationOnce(() => {
          mockController.setSnapshot({ availability: 'unavailable', owner: null, status: 'idle' });
        });

        await actions.toggle();
        expect(mockController.start).not.toHaveBeenCalled();

        mockController.refreshAvailability.mockImplementationOnce(() => {
          mockController.setSnapshot({ availability: 'available', owner: null, status: 'idle' });
        });
        await actions.toggle();

        expect(mockController.start).toHaveBeenCalledTimes(1);
      });

      it('raises the disclosure and does not start when consent is unset', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');

        await actions.toggle();

        expect(mockController.start).not.toHaveBeenCalled();
        expect(alertMock.alert).toHaveBeenCalledTimes(1);
        expect(alertMock.alert).toHaveBeenCalledWith(
          'Speech is processed online',
          expect.stringContaining('This device cannot transcribe offline'),
          expect.any(Array),
          { cancelable: true }
        );
        expect(toastMock.error).not.toHaveBeenCalled();
      });

      it('persists granted and starts when the disclosure Allow action is pressed', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');
        voiceNetworkConsentMock.writeVoiceNetworkConsent.mockResolvedValue(true);

        await actions.toggle();

        const buttons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const allow = buttons?.find(button => button.text === 'Allow');
        allow?.onPress?.();
        await flushPendingTasks();

        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).toHaveBeenCalledWith(
          'user-1',
          'granted'
        );
        expect(mockController.start).toHaveBeenCalledTimes(1);
        expect(mockController.start.mock.calls[0]?.[0]?.requiresOnDeviceRecognition).toBe(false);
      });

      it('persists declined without starting when the disclosure Not now action is pressed', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');

        await actions.toggle();

        const buttons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const notNow = buttons?.find(button => button.text === 'Not now');
        notNow?.onPress?.();

        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).toHaveBeenCalledWith(
          'user-1',
          'declined'
        );
        expect(mockController.start).not.toHaveBeenCalled();
      });

      it('records consent only for the account that raised the disclosure', async () => {
        const { actions, setUserId } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');

        await actions.toggle();

        setUserId('user-2');
        const buttons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const allow = buttons?.find(button => button.text === 'Allow');
        allow?.onPress?.();
        await flushPendingTasks();

        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
      });

      it('records a decline only for the account that raised the disclosure', async () => {
        const { actions, setUserId } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');

        await actions.toggle();

        setUserId('user-2');
        const buttons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const notNow = buttons?.find(button => button.text === 'Not now');
        notNow?.onPress?.();

        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
      });

      it('acts only while the surface that raised the disclosure is mounted', async () => {
        const { actions, setOwnerAlive } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');

        await actions.toggle();

        setOwnerAlive(false);
        const buttons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const allow = buttons?.find(button => button.text === 'Allow');
        allow?.onPress?.();
        await flushPendingTasks();

        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
      });

      it('binds the granted write and the start to the account that raised the disclosure', async () => {
        const { actions, setUserId } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');
        const { promise: writeSettled, resolve: settleWrite } = Promise.withResolvers<boolean>();
        voiceNetworkConsentMock.writeVoiceNetworkConsent.mockReturnValueOnce(writeSettled);

        await actions.toggle();

        const buttons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const allow = buttons?.find(button => button.text === 'Allow');
        allow?.onPress?.();
        // The write is pending when the account changes.
        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).toHaveBeenCalledWith(
          'user-1',
          'granted'
        );
        setUserId('user-2');
        settleWrite(true);
        await flushPendingTasks();

        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).toHaveBeenCalledTimes(1);
        expect(mockController.start).not.toHaveBeenCalled();
      });

      it('falls back to network recognition in the device language when German has no on-device model', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('granted');
        localizationMock.getLocales.mockReturnValue([{ languageTag: 'de-DE' }]);
        getSupportedLocalesMock.mockResolvedValue({
          locales: ['de-DE', 'en-US'],
          installedLocales: ['en-US'],
        });
        await i18n.changeLanguage('de');

        await actions.toggle();

        const startOptions = mockController.start.mock.calls[0]?.[0];
        if (!startOptions) {
          throw new Error('controller.start was not called');
        }
        expect(startOptions.languageTag).toBe('de-DE');
        expect(startOptions.requiresOnDeviceRecognition).toBe(false);
      });

      it('raises the network disclosure when German has no on-device model and consent is unset, then starts network on Allow', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');
        localizationMock.getLocales.mockReturnValue([{ languageTag: 'de-DE' }]);
        getSupportedLocalesMock.mockResolvedValue({
          locales: ['de-DE', 'en-US'],
          installedLocales: ['en-US'],
        });
        await i18n.changeLanguage('de');

        await actions.toggle();

        expect(mockController.start).not.toHaveBeenCalled();
        expect(alertMock.alert).toHaveBeenCalledWith(
          i18n.t('voiceInput.onlineTitle'),
          i18n.t('voiceInput.onlineMessage', { provider: 'Apple' }),
          expect.any(Array),
          { cancelable: true }
        );

        const buttons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const allow = buttons?.find(button => button.text === i18n.t('voiceInput.allow'));
        allow?.onPress?.();
        await flushPendingTasks();

        expect(mockController.start).toHaveBeenCalledTimes(1);
        const startOptions = mockController.start.mock.calls[0]?.[0];
        expect(startOptions?.languageTag).toBe('de-DE');
        expect(startOptions?.requiresOnDeviceRecognition).toBe(false);
      });

      it('offers the offline model download when German has no on-device model and consent is declined', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');
        platformMock.OS = 'android';
        localizationMock.getLocales.mockReturnValue([{ languageTag: 'de-DE' }]);
        getSupportedLocalesMock.mockResolvedValue({
          locales: ['de-DE', 'en-US'],
          installedLocales: ['en-US'],
        });
        await i18n.changeLanguage('de');

        await actions.toggle();

        expect(mockController.start).not.toHaveBeenCalled();
        expect(toastMock.error).not.toHaveBeenCalled();
        expect(alertMock.alert).toHaveBeenCalledWith(
          i18n.t('voiceInput.languageNotInstalledTitle', { language: 'Deutsch' }),
          i18n.t('voiceInput.languageNotInstalledMessage', { language: 'Deutsch' }),
          expect.any(Array),
          { cancelable: true }
        );

        const buttons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const download = buttons?.find(
          button => button.text === i18n.t('voiceInput.downloadOfflineModel')
        );
        download?.onPress?.();
        await flushPendingTasks();

        expect(triggerOfflineModelDownloadMock).toHaveBeenCalledWith({ locale: 'de-DE' });
        expect(mockController.start).not.toHaveBeenCalled();
      });

      it('offers the online transcription choice beside the download when German has no on-device model and consent is declined', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');
        platformMock.OS = 'android';
        localizationMock.getLocales.mockReturnValue([{ languageTag: 'de-DE' }]);
        getSupportedLocalesMock.mockResolvedValue({
          locales: ['de-DE', 'en-US'],
          installedLocales: ['en-US'],
        });
        await i18n.changeLanguage('de');

        await actions.toggle();

        const buttons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; style?: string; onPress?: () => void }[]
          | undefined;
        expect(buttons?.map(button => button.text)).toEqual([
          i18n.t('common.notNow'),
          i18n.t('voiceInput.useOnlineTranscription'),
          i18n.t('voiceInput.downloadOfflineModel'),
        ]);
        expect(buttons?.[0]?.style).toBe('cancel');
        expect(mockController.start).not.toHaveBeenCalled();
        expect(triggerOfflineModelDownloadMock).not.toHaveBeenCalled();
      });

      it('raises the online disclosure from the missing-model alert and starts network recognition on Allow', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');
        voiceNetworkConsentMock.writeVoiceNetworkConsent.mockResolvedValue(true);
        platformMock.OS = 'android';
        localizationMock.getLocales.mockReturnValue([{ languageTag: 'de-DE' }]);
        getSupportedLocalesMock.mockResolvedValue({
          locales: ['de-DE', 'en-US'],
          installedLocales: ['en-US'],
        });
        await i18n.changeLanguage('de');

        await actions.toggle();

        const missingModelButtons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const onlineChoice = missingModelButtons?.find(
          button => button.text === i18n.t('voiceInput.useOnlineTranscription')
        );
        onlineChoice?.onPress?.();
        await flushPendingTasks();

        // The disclosure asks; nothing has started or been recorded yet.
        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
        expect(alertMock.alert).toHaveBeenCalledTimes(2);
        expect(alertMock.alert.mock.calls[1]?.[0]).toBe(i18n.t('voiceInput.onlineTitle'));

        const disclosureButtons = alertMock.alert.mock.calls[1]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const allow = disclosureButtons?.find(button => button.text === i18n.t('voiceInput.allow'));
        allow?.onPress?.();
        await flushPendingTasks();

        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).toHaveBeenCalledWith(
          'user-1',
          'granted'
        );
        expect(mockController.start).toHaveBeenCalledTimes(1);
        expect(mockController.start.mock.calls[0]?.[0]?.requiresOnDeviceRecognition).toBe(false);
        expect(mockController.start.mock.calls[0]?.[0]?.languageTag).toBe('de-DE');
        expect(triggerOfflineModelDownloadMock).not.toHaveBeenCalled();
      });

      it('keeps the refusal and starts nothing when the missing-model alert keeps online transcription off', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');
        platformMock.OS = 'android';
        localizationMock.getLocales.mockReturnValue([{ languageTag: 'de-DE' }]);
        getSupportedLocalesMock.mockResolvedValue({
          locales: ['de-DE', 'en-US'],
          installedLocales: ['en-US'],
        });
        await i18n.changeLanguage('de');

        await actions.toggle();

        const missingModelButtons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const onlineChoice = missingModelButtons?.find(
          button => button.text === i18n.t('voiceInput.useOnlineTranscription')
        );
        onlineChoice?.onPress?.();
        await flushPendingTasks();

        const disclosureButtons = alertMock.alert.mock.calls[1]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const notNow = disclosureButtons?.find(button => button.text === i18n.t('common.notNow'));
        notNow?.onPress?.();
        await flushPendingTasks();

        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).toHaveBeenCalledWith(
          'user-1',
          'declined'
        );
        expect(mockController.start).not.toHaveBeenCalled();
      });

      it('offers the same download remediation on iOS as on Android when the offline model is missing', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');
        platformMock.OS = 'ios';
        localizationMock.getLocales.mockReturnValue([{ languageTag: 'de-DE' }]);
        getSupportedLocalesMock.mockResolvedValue({
          locales: ['de-DE', 'en-US'],
          installedLocales: ['en-US'],
        });
        await i18n.changeLanguage('de');

        await actions.toggle();

        expect(mockController.start).not.toHaveBeenCalled();
        expect(toastMock.error).not.toHaveBeenCalled();
        expect(alertMock.alert).toHaveBeenCalledWith(
          i18n.t('voiceInput.languageNotInstalledTitle', { language: 'Deutsch' }),
          i18n.t('voiceInput.languageNotInstalledMessage', { language: 'Deutsch' }),
          expect.any(Array),
          { cancelable: true }
        );

        const buttons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const download = buttons?.find(
          button => button.text === i18n.t('voiceInput.downloadOfflineModel')
        );
        download?.onPress?.();
        await flushPendingTasks();

        expect(triggerOfflineModelDownloadMock).toHaveBeenCalledWith({ locale: 'de-DE' });
        expect(mockController.start).not.toHaveBeenCalled();
      });

      it('tells the user the download is queued when the system schedules the offline model download', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');
        platformMock.OS = 'android';
        localizationMock.getLocales.mockReturnValue([{ languageTag: 'de-DE' }]);
        getSupportedLocalesMock.mockResolvedValue({
          locales: ['de-DE', 'en-US'],
          installedLocales: ['en-US'],
        });
        await i18n.changeLanguage('de');
        triggerOfflineModelDownloadMock.mockResolvedValueOnce({
          status: 'download_scheduled',
          message: '',
        });
        const consumer = await mountVoiceRecognitionLanguagesConsumer();
        try {
          await actions.toggle();

          const buttons = alertMock.alert.mock.calls[0]?.[2] as
            | { text: string; onPress?: () => void }[]
            | undefined;
          const download = buttons?.find(
            button => button.text === i18n.t('voiceInput.downloadOfflineModel')
          );
          download?.onPress?.();
          await flushPendingTasks();

          expect(toastMock.success).toHaveBeenCalledWith(
            i18n.t('voiceInput.offlineModelDownloadScheduled'),
            undefined
          );
          expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledWith(
            i18n.t('voiceInput.offlineModelDownloadScheduled')
          );
          expect(mockController.start).not.toHaveBeenCalled();
          // Scheduling must not eagerly re-probe and cache the pre-download
          // installed list for the session even with a mounted consumer.
          expect(getSupportedLocalesMock).toHaveBeenCalledTimes(1);
        } finally {
          consumer.unmount();
        }
      });

      it('re-queries the installed list after a scheduled download completes', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');
        platformMock.OS = 'android';
        localizationMock.getLocales.mockReturnValue([{ languageTag: 'de-DE' }]);
        getSupportedLocalesMock.mockResolvedValue({
          locales: ['de-DE', 'en-US'],
          installedLocales: ['en-US'],
        });
        await i18n.changeLanguage('de');
        triggerOfflineModelDownloadMock.mockResolvedValueOnce({
          status: 'download_scheduled',
          message: '',
        });
        const consumer = await mountVoiceRecognitionLanguagesConsumer();
        try {
          await actions.toggle();

          const buttons = alertMock.alert.mock.calls[0]?.[2] as
            | { text: string; onPress?: () => void }[]
            | undefined;
          const download = buttons?.find(
            button => button.text === i18n.t('voiceInput.downloadOfflineModel')
          );
          download?.onPress?.();
          await flushPendingTasks();

          getSupportedLocalesMock.mockResolvedValueOnce({
            locales: ['de-DE', 'en-US'],
            installedLocales: ['de-DE', 'en-US'],
          });
          alertMock.alert.mockClear();

          await actions.toggle();

          expect(alertMock.alert).not.toHaveBeenCalled();
          expect(mockController.start).toHaveBeenCalledTimes(1);
          expect(mockController.start.mock.calls[0]?.[0]?.requiresOnDeviceRecognition).toBe(true);
        } finally {
          consumer.unmount();
        }
      });

      it('reaches on-device recognition on the next tap after a completed model download', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');
        platformMock.OS = 'android';
        localizationMock.getLocales.mockReturnValue([{ languageTag: 'de-DE' }]);
        getSupportedLocalesMock.mockResolvedValueOnce({
          locales: ['de-DE', 'en-US'],
          installedLocales: ['en-US'],
        });
        await i18n.changeLanguage('de');
        triggerOfflineModelDownloadMock.mockResolvedValueOnce({
          status: 'download_success',
          message: '',
        });

        await actions.toggle();

        const firstAlert = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const download = firstAlert?.find(
          button => button.text === i18n.t('voiceInput.downloadOfflineModel')
        );
        download?.onPress?.();
        await flushPendingTasks();

        // The model is installed now; the gate must re-query the service
        // instead of trusting the memoized pre-download list.
        getSupportedLocalesMock.mockResolvedValueOnce({
          locales: ['de-DE', 'en-US'],
          installedLocales: ['de-DE', 'en-US'],
        });
        alertMock.alert.mockClear();

        await actions.toggle();

        expect(alertMock.alert).not.toHaveBeenCalled();
        expect(mockController.start).toHaveBeenCalledTimes(1);
        expect(mockController.start.mock.calls[0]?.[0]?.requiresOnDeviceRecognition).toBe(true);
        expect(mockController.start.mock.calls[0]?.[0]?.languageTag).toBe('de-DE');
      });

      it('falls back to an actionable toast when the offline model download trigger fails', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');
        platformMock.OS = 'android';
        localizationMock.getLocales.mockReturnValue([{ languageTag: 'de-DE' }]);
        getSupportedLocalesMock.mockResolvedValue({
          locales: ['de-DE', 'en-US'],
          installedLocales: ['en-US'],
        });
        await i18n.changeLanguage('de');
        triggerOfflineModelDownloadMock.mockRejectedValueOnce(new Error('download failed'));

        await actions.toggle();

        const buttons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        const download = buttons?.find(
          button => button.text === i18n.t('voiceInput.downloadOfflineModel')
        );
        download?.onPress?.();
        await flushPendingTasks();

        expect(toastMock.error).toHaveBeenCalledWith(
          i18n.t('voiceInput.unavailableLanguage'),
          undefined
        );
        expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledWith(
          i18n.t('voiceInput.unavailableLanguage')
        );
      });

      it('keeps on-device recognition when the service exposes no per-language data', async () => {
        const { actions } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('declined');
        getSupportedLocalesMock.mockRejectedValueOnce(new Error('not supported'));
        await i18n.changeLanguage('de');

        await actions.toggle();

        expect(mockController.start).toHaveBeenCalledTimes(1);
        expect(mockController.start.mock.calls[0]?.[0]?.requiresOnDeviceRecognition).toBe(true);
      });
    });

    describe('pending pre-start lookups', () => {
      function deferredLocales(): PromiseWithResolvers<{
        locales: string[];
        installedLocales: string[];
      }> {
        return Promise.withResolvers<{
          locales: string[];
          installedLocales: string[];
        }>();
      }

      it('does not start after the surface unmounts during the locale lookup', async () => {
        const { actions, setOwnerAlive, draft } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        const pendingLocales = deferredLocales();
        getSupportedLocalesMock.mockReturnValueOnce(pendingLocales.promise);

        const pendingToggle = actions.toggle();
        setOwnerAlive(false);
        pendingLocales.resolve({
          locales: ['en-US'],
          installedLocales: ['en-US'],
        });
        await pendingToggle;

        expect(draft).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
        expect(voiceNetworkConsentMock.readVoiceNetworkConsent).not.toHaveBeenCalled();
        expect(alertMock.alert).not.toHaveBeenCalled();
      });

      it('does not start after abort() during the locale lookup', async () => {
        const { actions, draft } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        const pendingLocales = deferredLocales();
        getSupportedLocalesMock.mockReturnValueOnce(pendingLocales.promise);

        const pendingToggle = actions.toggle();
        await actions.abort();
        pendingLocales.resolve({
          locales: ['en-US'],
          installedLocales: ['en-US'],
        });
        await pendingToggle;

        expect(draft).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
        expect(voiceNetworkConsentMock.readVoiceNetworkConsent).not.toHaveBeenCalled();
        expect(alertMock.alert).not.toHaveBeenCalled();
      });

      it('does not start after settleBeforeSubmit() during the locale lookup', async () => {
        const { actions, draft } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        const pendingLocales = deferredLocales();
        getSupportedLocalesMock.mockReturnValueOnce(pendingLocales.promise);

        const pendingToggle = actions.toggle();
        await actions.settleBeforeSubmit();
        pendingLocales.resolve({
          locales: ['en-US'],
          installedLocales: ['en-US'],
        });
        await pendingToggle;

        expect(draft).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
        expect(voiceNetworkConsentMock.readVoiceNetworkConsent).not.toHaveBeenCalled();
        expect(alertMock.alert).not.toHaveBeenCalled();
      });

      it('does not start after disabled changes during the locale lookup', async () => {
        const { actions, draft, setDisabled } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        const pendingLocales = deferredLocales();
        getSupportedLocalesMock.mockReturnValueOnce(pendingLocales.promise);

        const pendingToggle = actions.toggle();
        setDisabled(true);
        pendingLocales.resolve({
          locales: ['en-US'],
          installedLocales: ['en-US'],
        });
        await pendingToggle;

        expect(draft).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
        expect(voiceNetworkConsentMock.readVoiceNetworkConsent).not.toHaveBeenCalled();
        expect(alertMock.alert).not.toHaveBeenCalled();
      });

      it('does not start after the account changes during the locale lookup', async () => {
        const { actions, draft, setUserId } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        const pendingLocales = deferredLocales();
        getSupportedLocalesMock.mockReturnValueOnce(pendingLocales.promise);

        const pendingToggle = actions.toggle();
        setUserId('user-2');
        pendingLocales.resolve({
          locales: ['en-US'],
          installedLocales: ['en-US'],
        });
        await pendingToggle;

        expect(draft).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
        expect(voiceNetworkConsentMock.readVoiceNetworkConsent).not.toHaveBeenCalled();
        expect(alertMock.alert).not.toHaveBeenCalled();
      });

      it('gateway mode: does not start after the surface unmounts across the locale yield', async () => {
        const { actions, draft, setOwnerAlive } = buildActions({
          languageTag: 'de-DE',
          userId: 'user-1',
        });
        mockController.setSnapshot(idleSnapshot());
        gatewayPreferenceMock.isGatewayTranscriptionEnabled.mockReturnValue(true);

        const pendingToggle = actions.toggle();
        setOwnerAlive(false);
        await pendingToggle;

        expect(draft).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
        expect(voiceNetworkConsentMock.readVoiceNetworkConsent).not.toHaveBeenCalled();
        expect(alertMock.alert).not.toHaveBeenCalled();
      });

      it('gateway mode: does not start after abort() across the locale yield', async () => {
        const { actions, draft } = buildActions({
          languageTag: 'de-DE',
          userId: 'user-1',
        });
        mockController.setSnapshot(idleSnapshot());
        gatewayPreferenceMock.isGatewayTranscriptionEnabled.mockReturnValue(true);

        const pendingToggle = actions.toggle();
        await actions.abort();
        await pendingToggle;

        expect(draft).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
        expect(voiceNetworkConsentMock.readVoiceNetworkConsent).not.toHaveBeenCalled();
        expect(alertMock.alert).not.toHaveBeenCalled();
      });

      it('does not show consent or start after abort() during the consent read', async () => {
        const { actions, draft } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        const pendingConsent = Promise.withResolvers<'granted' | 'declined' | 'unset'>();
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockReturnValueOnce(pendingConsent.promise);

        const pendingToggle = actions.toggle();
        await flushPendingTasks();
        expect(voiceNetworkConsentMock.readVoiceNetworkConsent).toHaveBeenCalledTimes(1);
        await actions.abort();
        pendingConsent.resolve('unset');
        await pendingToggle;

        expect(draft).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
        expect(alertMock.alert).not.toHaveBeenCalled();
        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).not.toHaveBeenCalled();
      });

      it('does not start after the surface unmounts during the installed-locale check', async () => {
        const { actions, draft, setOwnerAlive } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(true);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('granted');
        getSupportedLocalesMock.mockRejectedValueOnce(new Error('temporarily unavailable'));
        const pendingLocales = deferredLocales();
        getSupportedLocalesMock.mockReturnValueOnce(pendingLocales.promise);

        const pendingToggle = actions.toggle();
        await flushPendingTasks();
        expect(getSupportedLocalesMock).toHaveBeenCalledTimes(2);
        setOwnerAlive(false);
        pendingLocales.resolve({
          locales: ['en-US'],
          installedLocales: ['en-US'],
        });
        await pendingToggle;

        expect(draft).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
        expect(alertMock.alert).not.toHaveBeenCalled();
      });

      it('does not start from a deferred consent Allow after abort() during the consent write', async () => {
        const { actions, draft } = buildActions({ userId: 'user-1' });
        mockController.setSnapshot(idleSnapshot());
        mockController.supportsOnDevice.mockReturnValue(false);
        voiceNetworkConsentMock.readVoiceNetworkConsent.mockResolvedValue('unset');
        const pendingWrite = Promise.withResolvers<boolean>();
        voiceNetworkConsentMock.writeVoiceNetworkConsent.mockReturnValueOnce(pendingWrite.promise);

        await actions.toggle();
        const buttons = alertMock.alert.mock.calls[0]?.[2] as
          | { text: string; onPress?: () => void }[]
          | undefined;
        buttons?.find(button => button.text === 'Allow')?.onPress?.();
        await actions.abort();
        pendingWrite.resolve(true);
        await flushPendingTasks();

        expect(voiceNetworkConsentMock.writeVoiceNetworkConsent).toHaveBeenCalledWith(
          'user-1',
          'granted'
        );
        expect(draft).not.toHaveBeenCalled();
        expect(mockController.start).not.toHaveBeenCalled();
      });
    });

    describe('abort', () => {
      it('delegates abort(owner) to the controller', async () => {
        const { actions, owner } = buildActions();

        await actions.abort();

        expect(mockController.abort).toHaveBeenCalledWith(owner);
      });
    });
  });

  describe('shouldAbortVoiceInputForOwner', () => {
    it('returns true only when this owner is active and shouldAbortVoiceInput says true', () => {
      const owner = 'owner-A';
      const otherOwner = 'owner-B';

      expect(
        shouldAbortVoiceInputForOwner(activeSnapshot(owner, 'listening'), owner, {
          appState: 'active',
          disabled: false,
        })
      ).toBe(false);

      expect(
        shouldAbortVoiceInputForOwner(activeSnapshot(owner, 'listening'), owner, {
          appState: 'active',
          disabled: true,
        })
      ).toBe(true);

      expect(
        shouldAbortVoiceInputForOwner(activeSnapshot(owner, 'listening'), owner, {
          appState: 'background',
          disabled: false,
        })
      ).toBe(true);

      expect(
        shouldAbortVoiceInputForOwner(activeSnapshot(otherOwner, 'listening'), owner, {
          appState: 'background',
          disabled: false,
        })
      ).toBe(false);

      expect(
        shouldAbortVoiceInputForOwner(idleSnapshot(), owner, {
          appState: 'active',
          disabled: false,
        })
      ).toBe(false);
    });
  });
});
