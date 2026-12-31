import * as z from 'zod';

/** Shared `@expo/app-integrity` error domains, codes, parsing, and DeviceCheck mappings. */
export const DEVICE_CHECK_DOMAIN = 'DCErrorDomain';
export const EXPO_APP_INTEGRITY_DOMAIN = 'expo_app_integrity';
export const EXPO_APP_INTEGRITY_UNKNOWN_CODE = 'ERR_APP_INTEGRITY_UNKNOWN';
export const APP_ATTEST_INVALID_KEY_CODE = 'ERR_APP_INTEGRITY_INVALID_KEY';
export const APP_ATTEST_INVALID_INPUT_CODE = 'ERR_APP_INTEGRITY_INVALID_INPUT';
export const PLAY_INTEGRITY_PROVIDER_INVALID_CODE = 'ERR_APP_INTEGRITY_PROVIDER_INVALID';

/** The `DCError.code` value behind each Expo integrity code that names one. */
export const DEVICE_CHECK_ERROR_CODES = {
  ERR_APP_INTEGRITY_SYSTEM_FAILURE: 0,
  ERR_APP_INTEGRITY_FEATURE_UNSUPPORTED: 1,
  ERR_APP_INTEGRITY_INVALID_INPUT: 2,
  ERR_APP_INTEGRITY_INVALID_KEY: 3,
  ERR_APP_INTEGRITY_SERVER_UNAVAILABLE: 4,
} as const satisfies Record<string, number>;

const CODES: ReadonlyMap<string, number> = new Map(Object.entries(DEVICE_CHECK_ERROR_CODES));
const integrityErrorSchema = z.object({ code: z.string() });

export function deviceCheckCodeFor(integrityCode: string): number | undefined {
  return CODES.get(integrityCode);
}
export function readIntegrityErrorCode(error: unknown): string | undefined {
  const parsed = integrityErrorSchema.safeParse(error);
  return parsed.success ? parsed.data.code : undefined;
}
export function isIntegrityErrorCode(error: unknown, code: string): boolean {
  return readIntegrityErrorCode(error) === code;
}
