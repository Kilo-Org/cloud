import { ModelError } from '@kilocode/harness-sdk';

import { LocalModelError, type LocalModelProblem, localModelProblemKey } from './local-model-error';
import { NATIVE_MODEL_REASONS, type NativeAvailability } from './native-model-contract';

type NativeModelProvider = 'apple' | 'android';

type NativeReasonEntry = {
  readonly problem: LocalModelProblem;
  /** Platform sentences that differ from the canonical problem's copy. */
  readonly providerKeys?: Partial<Record<NativeModelProvider, string>>;
};

/**
 * Provider-specific entries in the one native-reason classification table for
 * both send-time failures and the on-device settings row. Every reason in the
 * canonical contract gets an entry; provider-specific copy overrides live
 * beside it. `models_unreadable` is the failed check: the saved list could not
 * be read, so the generic empty-library copy would misdescribe it.
 */
const NATIVE_REASON_OVERRIDES = {
  model_download_required: { problem: 'downloadRequired' },
  model_downloading: { problem: 'downloading' },
  model_not_ready: { problem: 'preparing' },
  system_update_required: { problem: 'updateRequired' },
  aicore_incompatible: { problem: 'updateRequired' },
  apple_intelligence_disabled: { problem: 'settingsOff' },
  device_not_eligible: { problem: 'ineligible' },
  battery_quota_exceeded: { problem: 'quotaExhausted' },
  check_failed: { problem: 'checkFailed' },
  models_unreadable: { problem: 'checkFailed' },
  unsupported_os: {
    problem: 'unavailable',
    providerKeys: {
      apple: 'modelChat.localModels.reasons.unsupportedOs',
      android: 'modelChat.localModels.reasons.androidUnsupportedOs',
    },
  },
  model_unavailable: {
    problem: 'unavailable',
    providerKeys: {
      android: 'modelChat.localModels.reasons.androidModelUnavailable',
    },
  },
  busy: { problem: 'busy' },
  background_use_blocked: { problem: 'background' },
} as const satisfies Record<string, NativeReasonEntry>;

const NATIVE_REASONS: Readonly<Record<string, NativeReasonEntry>> = Object.fromEntries(
  NATIVE_MODEL_REASONS.map((reason): [string, NativeReasonEntry] => [
    reason,
    Object.hasOwn(NATIVE_REASON_OVERRIDES, reason)
      ? NATIVE_REASON_OVERRIDES[reason as keyof typeof NATIVE_REASON_OVERRIDES]
      : { problem: 'failed' },
  ])
);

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
  if (availability.status === 'available') {
    return { kind: 'available' };
  }
  if (availability.status === 'downloadable') {
    return { kind: 'problem', problem: 'downloadRequired' };
  }
  if (availability.status === 'downloading') {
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
