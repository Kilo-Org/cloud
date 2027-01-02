import { z } from 'zod';

import { deleteAccountMetadata, writeAccountMetadata } from '@/lib/auth/account-metadata-write';
import { readStoredValueForUpdate, writeStoredValueSafe } from '@/lib/auth/secure-store-value';
import { SYSTEM_SEARCH_KNOWN_ORGANIZATIONS_KEY } from '@/lib/storage-keys';

/**
 * Durable mirror of the organization ids whose titles may still be in the App
 * Intents session catalog. The native catalog survives a relaunch while the
 * query cache may not, so a stored list lets the next launch still recognize a
 * lost membership and clear the catalog even with no cached session or finding
 * queries left to compare. The account boundary deletes the key with the other
 * account-scoped state.
 */
const storedKnownOrganizationsSchema = z.object({
  version: z.literal(1),
  organizations: z.array(z.string().min(1)),
});

export async function loadKnownSystemSearchOrganizations(): Promise<readonly string[]> {
  const read = await readStoredValueForUpdate(SYSTEM_SEARCH_KNOWN_ORGANIZATIONS_KEY);
  if (read.status === 'unreadable') {
    throw new Error('The stored organization evidence is unreadable.');
  }
  const raw = read.value;
  if (raw === null) {
    return [];
  }
  try {
    const parsed = storedKnownOrganizationsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.organizations : [];
  } catch {
    return [];
  }
}

export async function saveKnownSystemSearchOrganizations(
  organizations: readonly string[]
): Promise<void> {
  const serialized = JSON.stringify({
    version: 1,
    organizations: [...new Set(organizations)],
  });
  await writeAccountMetadata(SYSTEM_SEARCH_KNOWN_ORGANIZATIONS_KEY, async () => {
    await writeStoredValueSafe(SYSTEM_SEARCH_KNOWN_ORGANIZATIONS_KEY, serialized);
  });
}

export async function clearKnownSystemSearchOrganizations(): Promise<void> {
  await deleteAccountMetadata(SYSTEM_SEARCH_KNOWN_ORGANIZATIONS_KEY);
}
