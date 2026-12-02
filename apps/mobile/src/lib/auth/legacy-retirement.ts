import * as SecureStore from 'expo-secure-store';
import { z } from 'zod';

import { assertProtectedDataAvailable } from '@/lib/protected-data';
import { readStoredValueWithRetry } from './secure-store-read';
import { mobileUtsEnvironment, mobileUtsRecordKey } from './uts-config';

const retirementSchema = z.object({
  kind: z.enum(['grant', 'revoking', 'retired']),
  legacyRetired: z.literal(true).optional(),
});

export async function getRetiredLegacyRecordKey(): Promise<string | null> {
  const environment = mobileUtsEnvironment();
  if (environment === undefined) {
    return null;
  }
  const key = mobileUtsRecordKey(environment);
  const stored = await readStoredValueWithRetry(key, {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
  assertProtectedDataAvailable();
  if (stored === null) {
    return null;
  }
  const record = retirementSchema.parse(JSON.parse(stored));
  return record.kind === 'retired' || record.legacyRetired === true ? key : null;
}
