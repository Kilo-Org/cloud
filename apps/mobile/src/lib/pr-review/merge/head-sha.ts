const HEAD_SHA_PATTERN = /^[0-9a-f]{6,64}$/i;

/** Narrow a value to the hex form a provider accepts as a head SHA. */
export function isValidHeadSha(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && HEAD_SHA_PATTERN.test(value);
}

/** Canonical lowercase spelling used when comparing or submitting a head SHA. */
export function normalizeHeadSha(value: string): string {
  return value.toLowerCase();
}
