import { ModelError } from '@kilocode/harness-sdk';

import { LocalModelError, type LocalModelProblem, localModelProblemKey } from './local-model-error';
import {
  ON_DEVICE_MODEL_REASONS,
  ON_DEVICE_STATUS,
  type OnDeviceModelReason,
} from './on-device-model-contract';
import { type NativeAvailability } from './native-model-client';

type NativeModelProvider = 'apple' | 'android';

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
  [ON_DEVICE_MODEL_REASONS.model_download_required]: { problem: 'downloadRequired' },
  [ON_DEVICE_MODEL_REASONS.model_downloading]: { problem: 'downloading' },
  [ON_DEVICE_MODEL_REASONS.model_not_ready]: { problem: 'preparing' },
  [ON_DEVICE_MODEL_REASONS.system_update_required]: { problem: 'updateRequired' },
  [ON_DEVICE_MODEL_REASONS.aicore_incompatible]: { problem: 'updateRequired' },
  [ON_DEVICE_MODEL_REASONS.apple_intelligence_disabled]: { problem: 'settingsOff' },
  [ON_DEVICE_MODEL_REASONS.device_not_eligible]: { problem: 'ineligible' },
  [ON_DEVICE_MODEL_REASONS.battery_quota_exceeded]: { problem: 'quotaExhausted' },
  [ON_DEVICE_MODEL_REASONS.check_failed]: { problem: 'checkFailed' },
  [ON_DEVICE_MODEL_REASONS.models_unreadable]: { problem: 'checkFailed' },
  [ON_DEVICE_MODEL_REASONS.unsupported_os]: {
    problem: 'unavailable',
    providerKeys: {
      apple: 'modelChat.localModels.reasons.unsupportedOs',
      android: 'modelChat.localModels.reasons.androidUnsupportedOs',
    },
  },
  [ON_DEVICE_MODEL_REASONS.model_unavailable]: {
    problem: 'unavailable',
    providerKeys: {
      android: 'modelChat.localModels.reasons.androidModelUnavailable',
    },
  },
  [ON_DEVICE_MODEL_REASONS.busy]: { problem: 'busy' },
  [ON_DEVICE_MODEL_REASONS.background_use_blocked]: { problem: 'background' },
} as const satisfies Partial<Record<OnDeviceModelReason, NativeReasonEntry>>;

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
function resolveNativeAvailability(availability: NativeAvailability): NativeAvailabilityResolution {
  if (availability.status === ON_DEVICE_STATUS.available) {
    return { kind: 'available' };
  }
  if (availability.status === ON_DEVICE_STATUS.downloadable) {
    return { kind: 'problem', problem: 'downloadRequired' };
  }
  if (availability.status === ON_DEVICE_STATUS.downloading) {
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
export function nativeAvailabilityFailure(availability: NativeAvailability): ModelError {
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
  availability: NativeAvailability,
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
