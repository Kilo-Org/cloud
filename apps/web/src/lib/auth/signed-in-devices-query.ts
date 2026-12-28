import type { DeviceGrant } from '@kilocode/uts-contracts';

export type SignedInDevicesQueryData =
  | { status: 'empty' }
  | { status: 'ready'; devices: DeviceGrant[] }
  | { status: 'retryable'; message: string }
  | { status: 'failed'; message: string }
  | { status: 'stale' };

export type SignedInDevicesLoad =
  | { status: 'sign_in' }
  | { status: 'loading' }
  | SignedInDevicesQueryData;

export const SIGNED_IN_DEVICES_QUERY_KEY = 'uts-signed-in-devices';
export const SIGNED_IN_DEVICES_STALE_TIME_MS = 60_000;
export const SIGNED_IN_DEVICES_GC_TIME_MS = 5 * 60_000;
export const SIGNED_IN_DEVICES_PREFETCH_TIMEOUT_MS = 1_500;

/** The stable, session-scoped query key shared by server prefetch and the client card. */
export function signedInDevicesQueryKey(sessionRef: string | null) {
  return [SIGNED_IN_DEVICES_QUERY_KEY, sessionRef] as const;
}

/** Matches every cached signed-in devices list regardless of session reference. */
export function signedInDevicesRootQueryKey() {
  return [SIGNED_IN_DEVICES_QUERY_KEY] as const;
}

export function isSuccessfulSignedInDevicesData(
  data: SignedInDevicesLoad | undefined
): data is Extract<SignedInDevicesQueryData, { status: 'empty' | 'ready' }> {
  return data?.status === 'empty' || data?.status === 'ready';
}

/** Successful lists are bounded-fresh; error and transient states stay fresh for no time. */
export function signedInDevicesStaleTime(data: SignedInDevicesLoad | undefined): number {
  return isSuccessfulSignedInDevicesData(data) ? SIGNED_IN_DEVICES_STALE_TIME_MS : 0;
}
