import { type ExpoSpeechRecognitionErrorCode } from 'expo-speech-recognition';

import { i18n } from '@/i18n';

import { type GatewayVoiceInputErrorCode } from './gateway/gateway-transcription-client';

export type VoiceInputStatus = 'idle' | 'starting' | 'listening' | 'transcribing' | 'stopping';
export type VoiceInputAvailability = 'available' | 'unavailable';

export type VoiceInputErrorCode = ExpoSpeechRecognitionErrorCode | GatewayVoiceInputErrorCode;

export type VoiceInputFeedback = {
  action: 'none' | 'open-settings' | 'open-transcription-settings';
  availability: VoiceInputAvailability;
  message: string;
  retryable: boolean;
};

export type VoiceTranscriptState = {
  finalSegments: string[];
  interim: string;
  transcript: string;
};

type VoiceInputPermission = {
  granted: boolean;
  canAskAgain: boolean;
  restricted?: boolean;
};

export type VoiceInputLifecycleInput = {
  appState: 'active' | 'background' | 'inactive';
  disabled: boolean;
};

export function createVoiceTranscriptState(): VoiceTranscriptState {
  return { finalSegments: [], interim: '', transcript: '' };
}

const joinedFinalTranscripts = new WeakMap<readonly string[], string>();

function joinedFinalTranscript(finalSegments: readonly string[]): string {
  const cached = joinedFinalTranscripts.get(finalSegments);
  if (cached !== undefined) {
    return cached;
  }
  const joined = finalSegments.join(' ');
  joinedFinalTranscripts.set(finalSegments, joined);
  return joined;
}

function renderTranscript(finalSegments: readonly string[], interim: string): string {
  const finals = joinedFinalTranscript(finalSegments);
  if (!interim) {
    return finals;
  }
  return finals ? `${finals} ${interim}` : interim;
}

function normalizeSegment(transcript: string): string {
  return transcript.trim();
}

export function applyVoiceRecognitionResult(
  state: VoiceTranscriptState,
  result: { isFinal: boolean; transcript: string }
): VoiceTranscriptState {
  const normalized = normalizeSegment(result.transcript);

  if (result.isFinal) {
    if (normalized.length === 0 && state.interim === '') {
      return state;
    }
    const finalSegments =
      normalized.length === 0 ? state.finalSegments : [...state.finalSegments, normalized];
    return {
      finalSegments,
      interim: '',
      transcript: renderTranscript(finalSegments, ''),
    };
  }

  if (normalized === state.interim) {
    return state;
  }

  return {
    finalSegments: state.finalSegments,
    interim: normalized,
    transcript: renderTranscript(state.finalSegments, normalized),
  };
}

export function isVoiceTranscriptWhitespace(char: string | undefined): boolean {
  return char === ' ' || char === '\n' || char === '\t' || char === '\r';
}

export function voiceTranscriptSeparator(baseDraft: string): string {
  if (baseDraft.length === 0) {
    return '';
  }
  return isVoiceTranscriptWhitespace(baseDraft.at(-1)) ? '' : ' ';
}

export function appendVoiceTranscript(baseDraft: string, transcript: string): string {
  const trimmedTranscript = transcript.trimStart();
  if (trimmedTranscript.length === 0) {
    return baseDraft;
  }
  return `${baseDraft}${voiceTranscriptSeparator(baseDraft)}${trimmedTranscript}`;
}

export function classifyVoiceInputPermission(
  permission: VoiceInputPermission
): VoiceInputFeedback | null {
  if (permission.granted) {
    return null;
  }
  if (permission.restricted) {
    return {
      action: 'none',
      availability: 'available',
      message: i18n.t('voiceInput.restricted'),
      retryable: false,
    };
  }
  if (permission.canAskAgain) {
    return {
      action: 'none',
      availability: 'available',
      message: i18n.t('voiceInput.micRequired'),
      retryable: true,
    };
  }
  return {
    action: 'open-settings',
    availability: 'available',
    message: i18n.t('voiceInput.micOff'),
    retryable: false,
  };
}

type VoiceInputErrorFeedbackSpec = {
  action?: VoiceInputFeedback['action'];
  availability?: VoiceInputAvailability;
  messageKey: string;
  retryable?: boolean;
};

const VOICE_INPUT_STOPPED_ERROR: VoiceInputErrorFeedbackSpec = {
  messageKey: 'voiceInput.stopped',
  retryable: true,
};

const VOICE_INPUT_ERROR_FEEDBACK = {
  'no-speech': { messageKey: 'voiceInput.noSpeech', retryable: true },
  'speech-timeout': { messageKey: 'voiceInput.noSpeech', retryable: true },
  network: { messageKey: 'voiceInput.needsConnection', retryable: true },
  'gateway-unreachable': { messageKey: 'voiceInput.gatewayUnreachable', retryable: true },
  'gateway-timeout': { messageKey: 'voiceInput.gatewayTimeout', retryable: true },
  'gateway-model-unavailable': {
    action: 'open-transcription-settings',
    messageKey: 'voiceInput.gatewayModelUnavailable',
    retryable: false,
  },
  'gateway-auth': { messageKey: 'voiceInput.gatewaySignInRequired', retryable: false },
  'gateway-no-model': {
    action: 'open-transcription-settings',
    messageKey: 'voiceInput.gatewayNoModel',
    retryable: false,
  },
  'gateway-server': VOICE_INPUT_STOPPED_ERROR,
  'gateway-invalid-response': VOICE_INPUT_STOPPED_ERROR,
  busy: { messageKey: 'voiceInput.busy', retryable: true },
  'audio-capture': VOICE_INPUT_STOPPED_ERROR,
  interrupted: VOICE_INPUT_STOPPED_ERROR,
  client: VOICE_INPUT_STOPPED_ERROR,
  unknown: VOICE_INPUT_STOPPED_ERROR,
  'bad-grammar': VOICE_INPUT_STOPPED_ERROR,
  aborted: VOICE_INPUT_STOPPED_ERROR,
  'not-allowed': {
    action: 'open-settings',
    messageKey: 'voiceInput.micOff',
    retryable: false,
  },
  'service-not-allowed': {
    availability: 'unavailable',
    messageKey: 'voiceInput.unavailableDevice',
    retryable: false,
  },
  'language-not-supported': { messageKey: 'voiceInput.unavailableLanguage', retryable: false },
  'too-many-requests': VOICE_INPUT_STOPPED_ERROR,
} as const satisfies Record<VoiceInputErrorCode, VoiceInputErrorFeedbackSpec>;

function renderVoiceInputErrorFeedback(spec: VoiceInputErrorFeedbackSpec): VoiceInputFeedback {
  return {
    action: spec.action ?? 'none',
    availability: spec.availability ?? 'available',
    message: i18n.t(spec.messageKey),
    retryable: spec.retryable ?? true,
  };
}

export function classifyVoiceInputError(code: string): VoiceInputFeedback {
  const spec = Object.hasOwn(VOICE_INPUT_ERROR_FEEDBACK, code)
    ? VOICE_INPUT_ERROR_FEEDBACK[code as VoiceInputErrorCode]
    : VOICE_INPUT_STOPPED_ERROR;
  return renderVoiceInputErrorFeedback(spec);
}

export function shouldAbortVoiceInput(input: VoiceInputLifecycleInput): boolean {
  return input.disabled || input.appState !== 'active';
}
