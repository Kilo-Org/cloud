import { ModelError } from '@kilocode/harness-sdk';

import { LocalModelError, type LocalModelProblem, localModelProblemKey } from './local-model-error';
import { NATIVE_MODEL_REASONS, NATIVE_MODEL_STATUSES } from './native-model-contract';

type NativeModelProvider = 'apple' | 'android';

type NativeAvailabilityLike = {
  readonly status: 'available' | 'unavailable' | 'downloadable' | 'downloading';
  readonly reason?: string;
};

type NativeReasonEntry = {
  readonly problem: LocalModelProblem;
  /** Platform sentences that differ from the canonical problem's copy. */
  readonly providerKeys?: Partial<Record<NativeModelProvider, string>>;
};

/**
 * The one native-reason classification table for both send-time failures and
 * the on-device settings row. Every stable native code maps to one problem
 * class; provider-specific copy overrides live beside it. `models_unreadable`
 * is the failed check: the saved list could not be read, so the generic
 * empty-library copy would misdescribe it.
 */
const NATIVE_REASONS = {
  [NATIVE_MODEL_REASONS.modelDownloadRequired]: { problem: 'downloadRequired' },
  [NATIVE_MODEL_REASONS.modelDownloading]: { problem: 'downloading' },
  [NATIVE_MODEL_REASONS.modelNotReady]: { problem: 'preparing' },
  [NATIVE_MODEL_REASONS.systemUpdateRequired]: { problem: 'updateRequired' },
  [NATIVE_MODEL_REASONS.aicoreIncompatible]: { problem: 'updateRequired' },
  [NATIVE_MODEL_REASONS.appleIntelligenceDisabled]: { problem: 'settingsOff' },
  [NATIVE_MODEL_REASONS.deviceNotEligible]: { problem: 'ineligible' },
  [NATIVE_MODEL_REASONS.batteryQuotaExceeded]: { problem: 'quotaExhausted' },
  [NATIVE_MODEL_REASONS.checkFailed]: { problem: 'checkFailed' },
  [NATIVE_MODEL_REASONS.modelsUnreadable]: { problem: 'checkFailed' },
  [NATIVE_MODEL_REASONS.unsupportedOs]: {
    problem: 'unavailable',
    providerKeys: {
      apple: 'modelChat.localModels.reasons.unsupportedOs',
      android: 'modelChat.localModels.reasons.androidUnsupportedOs',
    },
  },
  [NATIVE_MODEL_REASONS.modelUnavailable]: {
    problem: 'unavailable',
    providerKeys: {
      android: 'modelChat.localModels.reasons.androidModelUnavailable',
    },
  },
  [NATIVE_MODEL_REASONS.busy]: { problem: 'busy' },
  [NATIVE_MODEL_REASONS.backgroundUseBlocked]: { problem: 'background' },
} as const satisfies Record<string, NativeReasonEntry>;

function reasonEntry(reason: string | undefined): NativeReasonEntry | undefined {
  if (reason === undefined || !Object.hasOwn(NATIVE_REASONS, reason)) {
    return undefined;
  }
  return NATIVE_REASONS[reason as keyof typeof NATIVE_REASONS];
}

/** An undocumented code is a failure: copy that explains nothing is worse than the generic one. */
function problemOf(reason: string | undefined): LocalModelProblem {
  return reasonEntry(reason)?.problem ?? 'failed';
}

type NativeAvailabilityResolution =
  | { readonly kind: 'available' }
  | {
      readonly kind: 'problem';
      readonly problem: LocalModelProblem;
      /** The stable reason that picked the problem, absent when status or absence did. */
      readonly reason?: string;
    }
  | { readonly kind: 'unknown'; readonly reason: string };

/**
 * A model the system can still fetch is explained by its status, whatever
 * reason rides along; an unavailable answer with no reason has no more
 * specific explanation than its problem class.
 */
function resolveNativeAvailability(
  availability: NativeAvailabilityLike
): NativeAvailabilityResolution {
  if (availability.status === NATIVE_MODEL_STATUSES.available) {
    return { kind: 'available' };
  }
  if (availability.status === NATIVE_MODEL_STATUSES.downloadable) {
    return { kind: 'problem', problem: 'downloadRequired' };
  }
  if (availability.status === NATIVE_MODEL_STATUSES.downloading) {
    return { kind: 'problem', problem: 'downloading' };
  }
  const { reason } = availability;
  if (reason === undefined) {
    return { kind: 'problem', problem: 'unavailable' };
  }
  const entry = reasonEntry(reason);
  return entry === undefined
    ? { kind: 'unknown', reason }
    : { kind: 'problem', problem: entry.problem, reason };
}

export function nativeModelFailure(reason: string | undefined, started: boolean): ModelError {
  return new ModelError({
    reason: started ? 'stream' : 'unsupported',
    cause: new LocalModelError(problemOf(reason)),
  });
}

function failureProblem(resolution: NativeAvailabilityResolution): LocalModelProblem {
  if (resolution.kind === 'problem') {
    return resolution.problem;
  }
  return resolution.kind === 'unknown' ? 'failed' : 'unavailable';
}

/** The send-time refusal for a restricted availability answer. */
export function nativeAvailabilityFailure(availability: NativeAvailabilityLike): ModelError {
  const problem = failureProblem(resolveNativeAvailability(availability));
  return new ModelError({
    reason: 'unsupported',
    cause: new LocalModelError(problem),
  });
}

/**
 * The settings-row copy key for an availability answer. Provider overrides
 * take precedence where platform sentences differ; an undocumented code keeps
 * the row's unknown copy.
 */
export function nativeAvailabilityKey(
  availability: NativeAvailabilityLike,
  provider: NativeModelProvider
): string | undefined {
  const resolution = resolveNativeAvailability(availability);
  if (resolution.kind === 'available') {
    return undefined;
  }
  if (resolution.kind === 'unknown') {
    return 'modelChat.localModels.reasons.unknown';
  }
  const entry = resolution.reason === undefined ? undefined : reasonEntry(resolution.reason);
  return entry?.providerKeys?.[provider] ?? localModelProblemKey(resolution.problem);
}
