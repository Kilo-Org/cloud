// The per-intent operation key for every ledgered mutation (P1-A-08). The RAW
// server markers and their predicate live in `@/lib/operation-markers`, which
// stays free of React and native imports; this module only owns the hook.

import * as Crypto from 'expo-crypto';
import { useRef } from 'react';

// Retryable failures keep their key so a same-intent retry stays deduped; a
// long session with abandoned intents could otherwise grow this map without
// bound, so evict the oldest slot past the cap.
const MAX_HOISTED_KEYS = 64;

/**
 * Hoists one operation key per intent fingerprint. `getKey(fingerprint)` is
 * stable across retries of the same fingerprint and keeps concurrent intents
 * (e.g. replies on two discussion threads at once) in separate slots, so one
 * intent can never overwrite or rotate another's key. `rotateKey(fingerprint)`
 * ends just that intent after a success or a terminal failure; without a
 * fingerprint it ends the most recently requested intent, preserving the
 * single-intent caller's behavior.
 */
export function useHoistedOperationKey() {
  const keysRef = useRef(new Map<string, string>());
  const lastFingerprintRef = useRef<string | null>(null);
  const getKey = (fingerprint: string) => {
    lastFingerprintRef.current = fingerprint;
    const existing = keysRef.current.get(fingerprint);
    if (existing !== undefined) {
      return existing;
    }
    const key = Crypto.randomUUID();
    if (keysRef.current.size >= MAX_HOISTED_KEYS) {
      const oldest = keysRef.current.keys().next().value;
      if (oldest !== undefined) {
        keysRef.current.delete(oldest);
      }
    }
    keysRef.current.set(fingerprint, key);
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
