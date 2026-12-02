import * as SecureStore from 'expo-secure-store';

import { assertProtectedDataAvailable } from '@/lib/protected-data';
import { readStoredValueWithRetry } from './secure-store-read';
import { mobileUtsEnvironment, mobileUtsRecordKey } from './uts-config';
import { MobileUtsError } from './uts-error';
import { mobileGrantRecordSchema } from './uts-record-schema';

type LegacyOwnership = 'untouched' | 'retired' | 'retiring';

export async function readLegacyOwnership(recoverInvalid = false): Promise<LegacyOwnership> {
  const environment = mobileUtsEnvironment();
  if (environment === undefined) {
    return 'untouched';
  }
  const stored = await readStoredValueWithRetry(mobileUtsRecordKey(environment), {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
  assertProtectedDataAvailable();
  if (stored === null) {
    return 'untouched';
  }
  try {
    const record = mobileGrantRecordSchema.parse(JSON.parse(stored));
    if (record.kind === 'revoking' && record.legacyAllowed === true) {
      return 'retiring';
    }
    return 'retired';
  } catch {
    if (recoverInvalid) {
      return 'retired';
    }
    throw new MobileUtsError('stored_grant_invalid');
  }
}
