import { AccessibilityInfo, Alert, Linking, Platform } from 'react-native';
import * as Haptics from 'expo-haptics';
import { ExpoSpeechRecognitionModule } from 'expo-speech-recognition';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { impactHaptic } from '@/lib/haptics';

import {
  type VoiceInputControllerSnapshot,
  type VoiceInputStartOptions,
} from './voice-input-controller';
import {
  resolveVoiceInputFeedbackPresentation,
  shouldAnnounceListeningTransition,
} from './voice-input-feedback';
import {
  clearVoiceRecognitionLocalesCache,
  isVoiceInputLanguageInstalledOnDevice,
  resolveVoiceInputSessionLanguageTag,
  voiceInputLanguageDisplayName,
} from './voice-input-language';
import {
  classifyVoiceInputError,
  shouldAbortVoiceInput,
  type VoiceInputFeedback,
  type VoiceInputLifecycleInput,
  type VoiceInputStatus,
} from './voice-input-state';
import { resolveVoiceInputRouting } from './voice-input-recognition-mode';
import { readVoiceNetworkConsent, writeVoiceNetworkConsent } from './voice-network-consent';
import { resolveOwnerVoiceInputView } from './voice-input-view-state';
import { isGatewayTranscriptionEnabled } from './gateway/gateway-transcription-preference';
import { resolveVoiceInputEngineName, type VoiceInputEngineName } from './voice-input-engine-mode';

type VoiceInputControllerLike = {
  abort: (owner?: string) => Promise<boolean>;
  getSnapshot: () => VoiceInputControllerSnapshot;
  refreshAvailability: (engine?: VoiceInputEngineName) => void;
  start: (options: VoiceInputStartOptions) => Promise<boolean>;
  stop: (owner: string) => Promise<boolean>;
  subscribe: (listener: (snapshot: VoiceInputControllerSnapshot) => void) => () => void;
  supportsOnDevice: (engine?: VoiceInputEngineName) => boolean;
};

export type VoiceInputActions = {
  abort: () => Promise<boolean>;
  settleBeforeSubmit: () => Promise<boolean>;
  toggle: () => Promise<void>;
};

type VoiceInputActionsConfig = {
  controller: VoiceInputControllerLike;
  getDisabled: () => boolean;
  getDraft: () => string;
  getLanguageTag?: () => string | null;
  getOnTranscript: () => (transcript: string) => void;
  getOwner: () => string;
  getUserId: () => string | undefined;
  // Whether the surface that raised an alert is still mounted.
  isOwnerAlive: () => boolean;
  openTranscriptionModelPicker: () => void;
};

/**
 * Navigation the feedback alert needs, supplied by the surface that owns the
 * voice input.
 *
 * An alert outlives the render that raised it, so its action button must not
 * reach for the module-level `router` from `expo-router`. That object is a
 * shell that the navigation container rebinds when it mounts and unbinds to a
 * throwing stub when it unmounts, so a press after an Activity recreation can
 * throw while the bridge is between roots. A router taken from `useRouter()`
 * instead belongs to the root that rendered this surface, so a press from a
 * surface that is gone writes into that gone root and opens nothing.
 */
type VoiceInputFeedbackNavigation = {
  openTranscriptionModelPicker: () => void;
};

function announceVoiceInputListening(): void {
  impactHaptic(Haptics.ImpactFeedbackStyle.Light);
  AccessibilityInfo.announceForAccessibility(i18n.t('voiceInput.listening'));
}

export function runVoiceInputListeningFeedback(
  previousOwnStatus: VoiceInputStatus | null,
  nextOwnStatus: VoiceInputStatus
): void {
  if (shouldAnnounceListeningTransition(previousOwnStatus, nextOwnStatus)) {
    announceVoiceInputListening();
  }
}

/**
 * One stable toast id for every voice-input message. sonner-native updates a
 * visible toast in place when a new toast carries the same id, so two errors
 * in a row never render as two stacked toasts whose copy overlaps. A
 * dismiss-then-add pair would animate both at once (the outgoing toast still
 * on screen as the new one lands), which is why the replacement rides the id,
 * not a dismiss.
 */
const VOICE_INPUT_TOAST_ID = 'voice-input-feedback';

/**
 * Last voice-input feedback, mirrored for surfaces that render it inline.
 * sonner-native toasts are drawn outside the accessibility hierarchy, so a
 * toast-only error is invisible to assistive tech (and to the on-device
 * hierarchy digest the e2 scenario reads). `showFeedback` publishes here as
 * well as showing the toast, and a voice surface renders the message inline
 * via `AccessibleStatus` — a real Text node with a live region.
 */
let currentFeedback: VoiceInputFeedback | null = null;
const feedbackListeners = new Set<(feedback: VoiceInputFeedback | null) => void>();

export function publishVoiceInputFeedback(feedback: VoiceInputFeedback | null): void {
  currentFeedback = feedback;
  for (const listener of feedbackListeners) {
    listener(feedback);
  }
}

export function readVoiceInputFeedback(): VoiceInputFeedback | null {
  return currentFeedback;
}

export function subscribeVoiceInputFeedback(
  listener: (feedback: VoiceInputFeedback | null) => void
): () => void {
  feedbackListeners.add(listener);
  return () => {
    feedbackListeners.delete(listener);
  };
}

export function showFeedback(
  feedback: VoiceInputFeedback,
  navigation: VoiceInputFeedbackNavigation
): void {
  publishVoiceInputFeedback(feedback);
  const presentation = resolveVoiceInputFeedbackPresentation(feedback);
  if (presentation.kind === 'alert') {
    // The alert is the message now; clear the toast channel with it.
    toast.dismiss(VOICE_INPUT_TOAST_ID);
    if (presentation.destination === 'transcription-model-picker') {
      Alert.alert(
        presentation.title,
        presentation.message,
        [
          { text: i18n.t('common.cancel'), style: 'cancel' },
          {
            text: presentation.actionLabel,
            onPress: navigation.openTranscriptionModelPicker,
          },
        ],
        // Android back dismisses, which equals Cancel: nothing opens.
        { cancelable: true }
      );
      return;
    }
    Alert.alert(
      presentation.title,
      presentation.message,
      [
        { text: i18n.t('common.cancel'), style: 'cancel' },
        { text: presentation.actionLabel, onPress: () => void Linking.openSettings() },
      ],
      // Android back dismisses, which equals the no-op Cancel.
      { cancelable: true }
    );
    return;
  }
  // One stable toast id so a later message replaces an earlier one in place:
  // the user reads exactly one voice-input message at a time.
  toast.error(presentation.message, { id: VOICE_INPUT_TOAST_ID });
}

export function shouldAbortVoiceInputForOwner(
  snapshot: VoiceInputControllerSnapshot,
  owner: string,
  input: VoiceInputLifecycleInput
): boolean {
  const view = resolveOwnerVoiceInputView(snapshot, owner);
  return view.isActive && shouldAbortVoiceInput(input);
}

export function createVoiceInputActions(config: VoiceInputActionsConfig): VoiceInputActions {
  const {
    controller,
    getDisabled,
    getDraft,
    getLanguageTag,
    getOnTranscript,
    getOwner,
    getUserId,
    isOwnerAlive,
    openTranscriptionModelPicker,
  } = config;

  // One navigation channel for every message this owner raises, so an alert's
  // action button and the engine's own feedback reach the same root.
  const feedbackNavigation: VoiceInputFeedbackNavigation = { openTranscriptionModelPicker };

  // Invalidates any in-flight async toggle whenever the session is aborted,
  // settled, or superseded by a newer tap.
  let pendingToggleGeneration = 0;

  const abort = (): Promise<boolean> => {
    pendingToggleGeneration += 1;
    return controller.abort(getOwner());
  };

  const settleBeforeSubmit = async (): Promise<boolean> => {
    pendingToggleGeneration += 1;
    const owner = getOwner();
    const result = await controller.stop(owner);
    return result;
  };

  const toggle = async (): Promise<void> => {
    pendingToggleGeneration += 1;
    const generation = pendingToggleGeneration;
    if (!isOwnerAlive() || getDisabled()) {
      return;
    }
    // The recognizer's availability is a live OS answer, not a constant: on iOS
    // `SFSpeechRecognizer.isAvailable` goes false while the service is busy and
    // on Android the platform answer goes false when no recognition service is
    // bound. Every tap re-reads it, so a stale verdict taken when this surface
    // was built can neither hide a working microphone nor send the user into the
    // consent disclosure for a recognizer that cannot start.
    const engine = resolveVoiceInputEngineName(isGatewayTranscriptionEnabled());
    controller.refreshAvailability(engine);
    const owner = getOwner();
    const userId = getUserId();
    const snapshot = controller.getSnapshot();
    const view = resolveOwnerVoiceInputView(snapshot, owner);

    if (view.isActive && snapshot.status === 'transcribing') {
      // The upload can hang; the tap cancels it instead of starting a new one.
      await controller.abort(owner);
      return;
    }

    if (view.isActive && snapshot.status === 'listening') {
      impactHaptic(Haptics.ImpactFeedbackStyle.Medium);
      await controller.stop(owner);
      return;
    }

    if (view.isActive) {
      return;
    }

    if (!view.available) {
      // The microphone stays in place while the recognizer is unavailable, so
      // the tap is the one place the reason can be given: say what is wrong
      // instead of raising a consent question a start could not honour.
      showFeedback(classifyVoiceInputError('service-not-allowed'), feedbackNavigation);
      return;
    }

    // A persisted tag is reconciled against the active engine's list before it
    // starts: a tag saved for the other engine (gateway `zh-Hans` in OS mode)
    // matches no option and would fail with `language-not-supported`.
    const isToggleStillValid = () =>
      generation === pendingToggleGeneration &&
      isOwnerAlive() &&
      !getDisabled() &&
      getUserId() === userId;
    const storedTag = getLanguageTag?.() ?? null;
    const languageTag = await resolveVoiceInputSessionLanguageTag(storedTag, engine, i18n.language);
    if (!isToggleStillValid()) {
      return;
    }

    const startWith = async (requiresOnDeviceRecognition: boolean): Promise<void> => {
      // Capture the draft and prepare the surface's insertion cuts at session start.
      getDraft();
      const startOptions: VoiceInputStartOptions = {
        engine,
        languageTag,
        onDraftChange: getOnTranscript(),
        onFeedback: feedback => {
          showFeedback(feedback, feedbackNavigation);
        },
        owner,
        requiresOnDeviceRecognition,
      };
      await controller.start(startOptions);
    };

    if (engine === 'gateway') {
      // Gateway mode: the switch itself is the consent to send the recording
      // to the Kilo gateway, so no OS network-recognition disclosure applies.
      // The chosen model is resolved by the engine (the stored choice, else
      // the first model the gateway catalogue offers).
      if (!isGatewayTranscriptionEnabled()) {
        return;
      }
      await startWith(false);
      return;
    }

    // Device mode: the OS recogniser runs, so the consent flow below decides
    // the recognition mode.
    const supportsOnDeviceByService = controller.supportsOnDevice(engine);
    const consent = userId ? await readVoiceNetworkConsent(userId) : 'unset';
    if (!isToggleStillValid()) {
      return;
    }
    // One disclosure serves both unanswered and previously declined consent:
    // the microphone is where the answer can change, so a declined record
    // must not turn the button into a dead end. Allow stores the grant and
    // starts network recognition; Not now keeps the refusal and starts
    // nothing.
    const raiseOnlineConsentDisclosure = (): void => {
      // Allow and Not now act only for the surface and account that raised this
      // disclosure.
      const stillBoundToRaisingSurface = (): boolean => isOwnerAlive() && getUserId() === userId;
      Alert.alert(
        i18n.t('voiceInput.onlineTitle'),
        i18n.t('voiceInput.onlineMessage', {
          provider: Platform.OS === 'ios' ? 'Apple' : 'Google',
        }),
        [
          {
            text: i18n.t('common.notNow'),
            style: 'cancel',
            onPress: () => {
              if (!userId || !stillBoundToRaisingSurface()) {
                return;
              }
              void writeVoiceNetworkConsent(userId, 'declined');
            },
          },
          {
            text: i18n.t('voiceInput.allow'),
            onPress: () => {
              void (async () => {
                if (!stillBoundToRaisingSurface()) {
                  return;
                }
                if (userId) {
                  await writeVoiceNetworkConsent(userId, 'granted');
                }
                // The write is async: the session starts only while the
                // disclosure's surface and account still hold.
                if (!stillBoundToRaisingSurface()) {
                  return;
                }
                await startWith(false);
              })();
            },
          },
        ],
        // Android back dismisses without recording a consent answer.
        { cancelable: true }
      );
    };
    // The service-level check alone is not enough: on-device recognition also
    // needs the offline model for the resolved language. `requiresOnDeviceRecognition`
    // without it fails on every attempt (`language-not-supported`) — that is
    // the German-locale bug — so the routing decision refines the service check
    // with the per-language installation state.
    const languageInstalledOnDevice = supportsOnDeviceByService
      ? await isVoiceInputLanguageInstalledOnDevice(languageTag)
      : false;
    if (!isToggleStillValid()) {
      return;
    }
    const routing = resolveVoiceInputRouting({
      engine,
      serviceSupportsOnDevice: supportsOnDeviceByService,
      languageInstalledOnDevice,
      consent,
    });

    if (routing.recognitionMode !== 'blocked') {
      await startWith(routing.requiresOnDeviceRecognition);
      return;
    }
    // routing.recognitionMode === 'blocked'
    if (consent === 'declined' && routing.onDeviceSupport === 'model-missing') {
      // The device can recognize on-device, but the offline model for the
      // resolved language is missing and network transcription was declined.
      // Both ways out stay reachable from the microphone: the download, and the
      // same online disclosure the declined branch raises — the answer to a
      // consent question belongs where the user can change it. Only a service
      // that distinguishes supported from installed locales reaches this
      // branch, and on iOS every supported locale reports as installed, so
      // Android is the only platform that gets here in practice; the download
      // triggers the Android-only `androidTriggerOfflineModelDownload`, and if
      // a service without that capability ever reports a missing model, the
      // download tap degrades through the catch to the same actionable toast.
      const languageName = voiceInputLanguageDisplayName(languageTag);
      Alert.alert(
        i18n.t('voiceInput.languageNotInstalledTitle', { language: languageName }),
        i18n.t('voiceInput.languageNotInstalledMessage', { language: languageName }),
        [
          { text: i18n.t('common.notNow'), style: 'cancel' },
          {
            text: i18n.t('voiceInput.useOnlineTranscription'),
            onPress: raiseOnlineConsentDisclosure,
          },
          {
            text: i18n.t('voiceInput.downloadOfflineModel'),
            onPress: () => {
              void (async () => {
                try {
                  const result =
                    await ExpoSpeechRecognitionModule.androidTriggerOfflineModelDownload({
                      locale: languageTag,
                    });
                  // The gate memoizes the installed-locale list; drop it so
                  // the next toggle re-queries the service instead of
                  // re-offering a download that already ran.
                  clearVoiceRecognitionLocalesCache();
                  if (result.status === 'download_scheduled') {
                    // A scheduled download is the accepted outcome of the
                    // user's tap, not a failure — render it as one.
                    announcingToast.success(i18n.t('voiceInput.offlineModelDownloadScheduled'));
                  }
                } catch {
                  clearVoiceRecognitionLocalesCache();
                  announcingToast.error(i18n.t('voiceInput.unavailableLanguage'));
                }
              })();
            },
          },
        ],
        // Android back dismisses, which equals Not now: no download starts,
        // and the gate re-offers on the next toggle.
        { cancelable: true }
      );
      return;
    }
    // Consent is unanswered, or declined on a device that cannot recognize
    // on-device: in both cases the microphone offers the online path instead
    // of staying a dead end, and nothing starts until the user answers.
    raiseOnlineConsentDisclosure();
  };

  return { abort, settleBeforeSubmit, toggle };
}
