// The per-intent operation key for every ledgered mutation (P1-A-08). The RAW
// server markers and their predicate live in `@/lib/operation-markers`, which
// stays free of React and native imports; this module owns the shared
// operation-key holder and the React hook.

import * as Crypto from 'expo-crypto';
import { useRef } from 'react';

/** The operation-key holder shared by the in-app hook and the headless runtime. */
export type HoistedOperationKey = {
  getKey: (fingerprint: string) => string;
  rotateKey: () => void;
};

/**
 * Owns one operation key per intent: `getKey(fingerprint)` is stable across
 * retries of the same fingerprint and rotates as soon as the fingerprint
 * changes, so an edited intent never replays the previous one's ledger result.
 * `rotateKey()` ends the intent after a success, a terminal failure, or an
 * account boundary.
 */
export function createHoistedOperationKey(): HoistedOperationKey {
  let current: { fingerprint: string; key: string } | null = null;
  return {
    getKey(fingerprint: string): string {
      if (current !== null && current.fingerprint !== fingerprint) {
        current = null;
      }
      current ??= { fingerprint, key: Crypto.randomUUID() };
      return current.key;
    },
    rotateKey(): void {
      current = null;
    },
  };
}

/**
 * Hoists one operation key per intent. `getKey(fingerprint)` is stable across
 * retries of the same fingerprint and rotates as soon as the fingerprint
 * changes, so an edited intent never replays the previous one's ledger result.
 * `rotateKey()` ends the intent after a success or a terminal failure.
 */
export function useHoistedOperationKey(): HoistedOperationKey {
  const keyRef = useRef<HoistedOperationKey | null>(null);
  keyRef.current ??= createHoistedOperationKey();
  return keyRef.current;
}
