import { Alert, Platform } from 'react-native';
import * as Haptics from 'expo-haptics';
import { ExpoSpeechRecognitionModule } from 'expo-speech-recognition';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { impactHaptic } from '@/lib/haptics';

import { type VoiceInputStartOptions } from './voice-input-controller';
import {
  publishVoiceInputFeedback,
  readVoiceInputFeedback,
  runVoiceInputListeningFeedback,
  shouldAbortVoiceInputForOwner,
  showFeedback,
  subscribeVoiceInputFeedback,
  type VoiceInputActions,
  type VoiceInputActionsConfig,
  type VoiceInputFeedbackNavigation,
} from './voice-input-actions-helpers';
import {
  clearVoiceRecognitionLocalesCache,
  isVoiceInputLanguageInstalledOnDevice,
  resolveVoiceInputSessionLanguageTag,
  voiceInputLanguageDisplayName,
} from './voice-input-language';
import { classifyVoiceInputError } from './voice-input-state';
import { resolveVoiceInputRouting } from './voice-input-recognition-mode';
import { readVoiceNetworkConsent, writeVoiceNetworkConsent } from './voice-network-consent';
import { resolveOwnerVoiceInputView } from './voice-input-view-state';
import { isGatewayTranscriptionEnabled } from './gateway/gateway-transcription-preference';
import { resolveVoiceInputEngineName } from './voice-input-engine-mode';

export {
  publishVoiceInputFeedback,
  readVoiceInputFeedback,
  runVoiceInputListeningFeedback,
  shouldAbortVoiceInputForOwner,
  showFeedback,
  subscribeVoiceInputFeedback,
  type VoiceInputActions,
};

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
  let attemptGeneration = 0;

  const abort = async (): Promise<boolean> => {
    attemptGeneration += 1;
    const result = await controller.abort(getOwner());
    return result;
  };

  const settleBeforeSubmit = async (): Promise<boolean> => {
    attemptGeneration += 1;
    const owner = getOwner();
    const result = await controller.stop(owner);
    return result;
  };

  const toggle = async (): Promise<void> => {
    if (getDisabled()) {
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

    const userId = getUserId();
    const attempt = attemptGeneration;
    const stillBoundToSurface = (): boolean =>
      attempt === attemptGeneration && isOwnerAlive() && !getDisabled() && getUserId() === userId;

    // A persisted tag is reconciled against the active engine's list before it
    // starts: a tag saved for the other engine (gateway `zh-Hans` in OS mode)
    // matches no option and would fail with `language-not-supported`.
    const storedTag = getLanguageTag?.() ?? null;
    const languageTag = await resolveVoiceInputSessionLanguageTag(storedTag, engine, i18n.language);
    if (!stillBoundToSurface()) {
      return;
    }

    const startWith = async (requiresOnDeviceRecognition: boolean): Promise<void> => {
      if (!stillBoundToSurface()) {
        return;
      }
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
      await startWith(false);
      return;
    }

    // Device mode: the OS recogniser runs, so the consent flow below decides
    // the recognition mode.
    const supportsOnDeviceByService = controller.supportsOnDevice(engine);
    const consent = userId ? await readVoiceNetworkConsent(userId) : 'unset';
    if (!stillBoundToSurface()) {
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
    if (!stillBoundToSurface()) {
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
