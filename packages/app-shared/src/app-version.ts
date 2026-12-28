import * as z from 'zod';

/**
 * The `/api/app/min-version` response contract shared by the server producer
 * and the mobile consumer. Both platforms are required strings.
 */
export const AppMinimumVersionsSchema = z.object({
  ios: z.string(),
  android: z.string(),
});

export type AppMinimumVersions = z.infer<typeof AppMinimumVersionsSchema>;

/**
 * The upstream error code the server attaches when it refuses a request that
 * requires an app update, and the exact value the mobile client listens for.
 */
export const APP_UPDATE_REQUIRED_UPSTREAM_CODE = 'app_update_required';

/**
 * Compare two dotted version strings up to three segments (major.minor.patch).
 *
 * A missing segment is 0. A non-numeric segment is also 0 (NaN coerced to 0).
 * Returns true when `current` is below `minimum`; false when equal or above.
 *
 * This cap at three segments is deliberate: its callers compare store minimums
 * (`force-update-policy`, `min-version`), which are always three-segment
 * release versions. For the unbounded comparator used by the feature-flag and
 * Android channel gates, see `compareAppVersions` below.
 */
export function isVersionBelow(current: string, minimum: string): boolean {
  const currentParts = current.split('.').map(Number);
  const minimumParts = minimum.split('.').map(Number);

  for (let i = 0; i < 3; i += 1) {
    const cur = toSegment(currentParts[i]);
    const min = toSegment(minimumParts[i]);
    if (cur < min) {
      return true;
    }
    if (cur > min) {
      return false;
    }
  }
  return false;
}

function toSegment(value: number | undefined): number {
  return value === undefined || Number.isNaN(value) ? 0 : value;
}

/**
 * Compare dotted numeric version strings (`1.10.0` > `1.9.9`, missing
 * segments count as zero). Returns <0, 0, or >0 like `strcmp`.
 *
 * Unlike `isVersionBelow`, this has no three-segment cap, so a longer
 * version cannot silently match a shorter one. Each segment is read as its
 * leading integer: a suffix like `-beta` is truncated away, not compared.
 * Used by the feature-flag and Android channel gates, which classify
 * recorded client builds rather than store minimums.
 */
export function compareAppVersions(a: string, b: string): number {
  const left = a.split('.').map(segment => Number.parseInt(segment, 10) || 0);
  const right = b.split('.').map(segment => Number.parseInt(segment, 10) || 0);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0);
    if (delta !== 0) {
      return delta < 0 ? -1 : 1;
    }
  }
  return 0;
}

/**
 * True when `current` is at or above `min`. An unknown version never clears
 * the gate: a client that cannot prove its age keeps the safe default, so it
 * never receives a value it may not understand.
 */
export function isAppVersionAtLeast(current: string | null | undefined, min: string): boolean {
  if (!current) {
    return false;
  }
  return compareAppVersions(current, min) >= 0;
}

/**
 * The app-info request headers the first-party mobile client sends, and the
 * rules every server surface that reads them shares: request-timing dimensions,
 * the minimum-version gate, and latency ingest. Kept here so producers and
 * consumers cannot drift apart.
 */
export const APP_CLIENT_HEADER = 'x-kilo-client';
export const APP_PLATFORM_HEADER = 'x-kilo-app-platform';
export const APP_VERSION_HEADER = 'x-kilo-app-version';

/** The `x-kilo-client` value the mobile app sends. */
export const MOBILE_CLIENT = 'mobile';

/** Whether an `x-kilo-client` value names the first-party mobile app. */
export function isMobileClient(client: string | null | undefined): boolean {
  return client === MOBILE_CLIENT;
}

/** The platforms `x-kilo-app-platform` names. Any other value is unknown. */
export const KNOWN_PLATFORMS = ['ios', 'android'] as const;
export type KnownPlatform = (typeof KNOWN_PLATFORMS)[number];

export function isKnownPlatform(value: string | null | undefined): value is KnownPlatform {
  return value != null && KNOWN_PLATFORMS.some(platform => platform === value);
}

/** Map a mobile OS name to the wire platform value, defaulting to Android. */
export function appPlatformForOs(os: string): KnownPlatform {
  return os === 'ios' ? 'ios' : 'android';
}

/** The accepted app version shape: dot-separated numbers, e.g. `1.0.4`. */
export const APP_VERSION_PATTERN = /^\d+(\.\d+)*$/;

/** Upper bound on caller-supplied app version headers, e.g. `1.0.13`. */
export const APP_VERSION_MAX_LENGTH = 32;

/**
 * Whether a header value has the app version shape. Length limits belong to the
 * caller that sets one.
 */
export function isAppVersion(value: string | null | undefined): value is string {
  return value != null && APP_VERSION_PATTERN.test(value);
}

/** Header carrying the per-call request id the server logs on its timing line. */
export const REQUEST_ID_HEADER = 'x-kilo-request-id';

/** The accepted request id shape: bounded ASCII slug characters. */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

/** Whether a header value has the request id shape. */
export function isRequestId(value: string | null | undefined): value is string {
  return value != null && REQUEST_ID_PATTERN.test(value);
}
