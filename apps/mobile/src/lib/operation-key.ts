// The per-intent operation key for every ledgered mutation (P1-A-08). The RAW
// server markers and their predicate live in `@/lib/operation-markers`, which
// stays free of React and native imports; this module only owns the hook.

import * as Crypto from 'expo-crypto';
import { useRef } from 'react';

// Every retained entry belongs to an intent whose outcome is still unknown
// (success and terminal failure rotate it away), so none may be evicted to
// make room: dropping one and minting a replacement would let the server
// execute its retry twice. Admission is bounded instead, and a new intent is
// refused once the map is full.
export const MAX_HOISTED_KEYS = 64;

/**
 * Hoists one operation key per intent fingerprint. `getKey(fingerprint)` is
 * stable across retries of the same fingerprint and keeps concurrent intents
 * (e.g. replies on two discussion threads at once) in separate slots, so one
 * intent can never overwrite or rotate another's key. `null` means the map is
 * full of unresolved intents and refused this new one; the caller must not
 * send the write, since a fresh key would lose its dedupe identity.
 * `rotateKey(fingerprint)` ends just that intent after a success or a terminal
 * failure; without a fingerprint it ends the most recently requested intent,
 * preserving the single-intent caller's behavior.
 */
export function useHoistedOperationKey() {
  const keysRef = useRef(new Map<string, string>());
  const lastFingerprintRef = useRef<string | null>(null);
  const getKey = (fingerprint: string): string | null => {
    const existing = keysRef.current.get(fingerprint);
    if (existing !== undefined) {
      lastFingerprintRef.current = fingerprint;
      return existing;
    }
    if (keysRef.current.size >= MAX_HOISTED_KEYS) {
      return null;
    }
    const key = Crypto.randomUUID();
    keysRef.current.set(fingerprint, key);
    lastFingerprintRef.current = fingerprint;
    return key;
  };
  const rotateKey = (fingerprint?: string) => {
    const target = fingerprint ?? lastFingerprintRef.current;
    if (target === null) {
      return;
    }
    keysRef.current.delete(target);
    if (lastFingerprintRef.current === target) {
      lastFingerprintRef.current = null;
    }
  };
  return { getKey, rotateKey };
}
