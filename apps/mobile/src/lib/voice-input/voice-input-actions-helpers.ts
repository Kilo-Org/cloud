import { AccessibilityInfo, Alert, Linking } from 'react-native';
import * as Haptics from 'expo-haptics';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import { impactHaptic } from '@/lib/haptics';

import {
  type VoiceInputControllerSnapshot,
  type VoiceInputStartOptions,
} from './voice-input-controller';
import { type VoiceInputEngineName } from './voice-input-engine-mode';
import {
  resolveVoiceInputFeedbackPresentation,
  shouldAnnounceListeningTransition,
} from './voice-input-feedback';
import {
  shouldAbortVoiceInput,
  type VoiceInputFeedback,
  type VoiceInputLifecycleInput,
  type VoiceInputStatus,
} from './voice-input-state';
import { resolveOwnerVoiceInputView } from './voice-input-view-state';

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
export type VoiceInputFeedbackNavigation = {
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

export type VoiceInputActions = {
  abort: () => Promise<boolean>;
  settleBeforeSubmit: () => Promise<boolean>;
  toggle: () => Promise<void>;
};

export type VoiceInputControllerLike = {
  abort: (owner?: string) => Promise<boolean>;
  getSnapshot: () => VoiceInputControllerSnapshot;
  refreshAvailability: (engine?: VoiceInputEngineName) => void;
  start: (options: VoiceInputStartOptions) => Promise<boolean>;
  stop: (owner: string) => Promise<boolean>;
  subscribe: (listener: (snapshot: VoiceInputControllerSnapshot) => void) => () => void;
  supportsOnDevice: (engine?: VoiceInputEngineName) => boolean;
};

export type VoiceInputActionsConfig = {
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
