import NATIVE_MODEL_CONTRACT from '../../../plugins/native-model-contract.json';

export type NativeAvailabilityStatus = 'available' | 'unavailable' | 'downloadable' | 'downloading';

/** What an on-device provider says about itself. Reasons are stable codes, never raw text. */
export type NativeAvailability = {
  readonly status: NativeAvailabilityStatus;
  readonly reason?: string;
  readonly modelId: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  /** The most input tokens a request may use. Absent means unknown, never zero. */
  readonly maxInputTokens?: number;
  readonly systemInstructions: boolean;
  readonly tokenCounting?: boolean;
  /** The model reads image parts. Absent means it reads none. */
  readonly images?: boolean;
  /** The most images one request can carry. Absent means no fixed limit. */
  readonly maxImages?: number;
  /** True when the module runs the harness tool loop. Absent means text only. */
  readonly tools?: boolean;
  /** True when the module accepts request accounting identity on resumed tool results. */
  readonly accounting?: boolean;
};

type AvailabilityKey = keyof NativeAvailability;
type AvailabilityKeys = readonly AvailabilityKey[];
type OptionalBooleanDefaults = Readonly<Partial<Record<AvailabilityKey, boolean>>>;

const AVAILABILITY = NATIVE_MODEL_CONTRACT.availability;

function keysOf(value: readonly string[]): AvailabilityKeys {
  return value as AvailabilityKeys;
}

function statusesOf(value: readonly string[]): readonly NativeAvailabilityStatus[] {
  return value as readonly NativeAvailabilityStatus[];
}

/** The canonical availability payload keys, in payload order. */
export const NATIVE_AVAILABILITY_KEYS: AvailabilityKeys = keysOf(AVAILABILITY.keys);

/** Keys every availability answer carries, whatever the model state. */
export const NATIVE_AVAILABILITY_REQUIRED_KEYS: AvailabilityKeys = keysOf(AVAILABILITY.required);

/** Keys an unavailable answer carries, including the unknown input budget marker. */
export const NATIVE_AVAILABILITY_UNAVAILABLE_KEYS: AvailabilityKeys = keysOf(
  AVAILABILITY.unavailableKeys
);

export const NATIVE_AVAILABILITY_STATUSES = statusesOf(AVAILABILITY.statuses);

/** Absent booleans in this map compare equal to their canonical default. */
export const NATIVE_OPTIONAL_BOOLEAN_DEFAULTS: OptionalBooleanDefaults =
  AVAILABILITY.optionalBooleanDefaults;

/** Absent booleans outside the defaults map stay distinct: absent never equals false. */
export const NATIVE_STRICT_OPTIONAL_BOOLEANS: AvailabilityKeys = keysOf(
  AVAILABILITY.strictOptionalBooleans
);

/** Absent numbers here stay distinct from zero: unknown is not no budget. */
export const NATIVE_UNKNOWN_NUMBER_KEYS: AvailabilityKeys = keysOf(AVAILABILITY.unknownNumbers);

export const NATIVE_MODEL_REASONS = NATIVE_MODEL_CONTRACT.reasons;

/** The limit-less base shared by an unanswered check and the provider without a model loaded. */
export const NO_AVAILABILITY_LIMITS = {
  modelId: '',
  contextWindow: 0,
  maxOutputTokens: 0,
} as const;

type ComparableValue = string | number | boolean | undefined;

function comparableValue(availability: NativeAvailability, key: AvailabilityKey): ComparableValue {
  return availability[key] ?? NATIVE_OPTIONAL_BOOLEAN_DEFAULTS[key];
}

/**
 * Whether two availability answers describe the same model state. Only canonical
 * keys take part; absent optional booleans use their contract default, while an
 * absent token counting capability or input budget stays distinct from false or zero.
 */
export function sameNativeAvailability(a: NativeAvailability, b: NativeAvailability): boolean {
  return NATIVE_AVAILABILITY_KEYS.every(key => comparableValue(a, key) === comparableValue(b, key));
}
