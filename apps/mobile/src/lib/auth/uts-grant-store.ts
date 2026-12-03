import * as SecureStore from 'expo-secure-store';
import { type infer as Infer } from 'zod';

import { AUTH_TOKEN_KEY, REFRESH_TOKEN_KEY, TOKEN_EXPIRES_AT_KEY } from '@/lib/storage-keys';
import { readStoredValueWithRetry } from './secure-store-read';
import { deleteStoredValue, writeStoredValue } from './secure-store-value';
import { mobileUtsConfig, mobileUtsRecordKey } from './uts-config';
import { MobileUtsError } from './uts-error';
import { revokeMobileGrant } from './uts-protocol';
import { mobileGrantRecordSchema, nativeWidgetKeySchema } from './uts-record-schema';

const storageOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
export type StoredRecord = Infer<typeof mobileGrantRecordSchema>;
export type StoredGrant = Exclude<StoredRecord, { kind: 'retired' }>;

function storeKey(): string {
  return mobileUtsRecordKey(mobileUtsConfig().environment);
}

export async function readRecord() {
  const raw = await readStoredValueWithRetry(storeKey(), storageOptions);
  if (raw === null) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(raw);
    const parsed = mobileGrantRecordSchema.safeParse(value);
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    throw new MobileUtsError('stored_grant_invalid');
  }
  throw new MobileUtsError('stored_grant_invalid');
}

export async function writeRecord(record: StoredRecord): Promise<void> {
  await writeStoredValue(storeKey(), JSON.stringify(record), storageOptions);
}

/**
 * The delivery retirement journal's payload, kept beside the grant but outside
 * it, so revoking or replacing a grant never drops what an account still owes.
 */
function deliveryJournalKey(): string {
  return `mobile.uts.delivery-journal.v1.${mobileUtsConfig().environment}`;
}

export async function readDeliveryJournalValue(): Promise<string | null> {
  const raw = await readStoredValueWithRetry(deliveryJournalKey(), storageOptions);
  return raw;
}

export async function writeDeliveryJournalValue(value: string | null): Promise<void> {
  await (value === null
    ? deleteStoredValue(deliveryJournalKey(), storageOptions)
    : writeStoredValue(deliveryJournalKey(), value, storageOptions));
}

export function cleanupObligation(record: StoredRecord | null) {
  return record?.legacyCleanupPending === true ? { legacyCleanupPending: true as const } : {};
}

export async function resumeLegacyCredentialCleanup(): Promise<void> {
  try {
    const record = await readRecord();
    if (!record?.legacyCleanupPending) {
      return;
    }
    // Native widget refresh keeps its own credential outside the app grant store.
    const { detachLegacyWidgetCredential } = await import('@/lib/glanceable/legacy-widget-cleanup');
    const results = await Promise.allSettled([
      deleteStoredValue(AUTH_TOKEN_KEY, storageOptions),
      deleteStoredValue(REFRESH_TOKEN_KEY, storageOptions),
      deleteStoredValue(TOKEN_EXPIRES_AT_KEY, storageOptions),
      detachLegacyWidgetCredential(),
    ]);
    if (results.every(result => result.status === 'fulfilled')) {
      const { legacyCleanupPending: _, ...clean } = record;
      await writeRecord(clean);
    }
  } catch {
    // The durable marker still owns the unfinished work.
  }
}

export async function retireWidgetSigner(key: string): Promise<void> {
  // Software grants do not load the platform widget bindings during restore or retirement.
  const { deleteUtsWidgetKey } = await import('./uts-widget-key');
  await deleteUtsWidgetKey(key);
}

export async function clearRevokedRecord(record: StoredGrant): Promise<void> {
  const nativeKey = nativeWidgetKeySchema.safeParse(record.key).data;
  const [widget, grant] = await Promise.allSettled([
    nativeKey === undefined ? undefined : retireWidgetSigner(nativeKey),
    revokeMobileGrant(record.refreshToken),
  ]);
  if (widget.status === 'rejected' || grant.status === 'rejected') {
    throw new MobileUtsError('revoke_failed');
  }
  if (record.kind === 'revoking' && record.legacyAllowed === true) {
    await deleteStoredValue(storeKey(), storageOptions);
    return;
  }
  await writeRecord({ kind: 'retired', ...cleanupObligation(record) });
}
