import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutTeardownActive } from './auth-transition-state';
import {
  type DeliveryVersion,
  journalDeliveryVersions,
  settleDeliveryVersions,
} from './delivery-journal';
import { getManagedAuthOwner, type ManagedAuthOwner } from './managed-owner';
import { MobileUtsError } from './uts-error';
import { type DeliveryRetirementClient } from './uts-reconnect';

const BATCH_SIZE = 100;

export type ActivityRegistration =
  inferRouterOutputs<MobileRouter>['user']['lookupDeliveryRegistrations']['activity'][number];

/** The caller's activity rows for `tokens`, as one exact owned lookup observed them. */
export async function readActivityRegistrations(
  client: DeliveryRetirementClient,
  tokens: readonly string[],
  signal?: AbortSignal
): Promise<ActivityRegistration[]> {
  const rows: ActivityRegistration[] = [];
  for (let offset = 0; offset < tokens.length; offset += BATCH_SIZE) {
    // eslint-disable-next-line no-await-in-loop -- bound the size of each authenticated lookup
    const { activity } = await client.lookupDeliveryRegistrations.query(
      { activityTokens: tokens.slice(offset, offset + BATCH_SIZE) },
      { signal }
    );
    for (const row of activity) {
      rows.push(row);
    }
  }
  return rows;
}

/**
 * Retires each row at the version it was observed at. Answers the rows that
 * remain: a newer registration of the same row keeps it.
 */
export async function retireActivityRegistrations<
  Row extends Pick<ActivityRegistration, 'id' | 'updatedAt'>,
>(client: DeliveryRetirementClient, rows: readonly Row[], signal?: AbortSignal): Promise<Row[]> {
  const pending: Row[] = [];
  for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
    const batch = rows.slice(offset, offset + BATCH_SIZE);
    // eslint-disable-next-line no-await-in-loop -- retire bounded batches of the observed versions
    const result = await client.unregisterActivityToken.mutate(
      { registrations: batch.map(({ id, updatedAt }) => ({ id, updatedAt })) },
      { signal }
    );
    if (!result.success) {
      const remaining =
        'pendingRegistrationIds' in result ? new Set(result.pendingRegistrationIds) : undefined;
      for (const row of batch) {
        if (remaining === undefined || remaining.has(row.id)) {
          pending.push(row);
        }
      }
    }
  }
  return pending;
}

/**
 * The account a delivery retire runs for, captured once with its auth epoch
 * when the work starts. `assertCurrent` throws once that account no longer
 * owns this process: a sign-out, a sign-in, or another account.
 */
export type DeliveryOwner = { userId: string; assertCurrent: () => void };

function fencedOwner(
  userId: string,
  epoch: number,
  owns: (current: ManagedAuthOwner) => boolean
): DeliveryOwner {
  return {
    userId,
    assertCurrent() {
      if (!isCurrentAuthEpoch(epoch) || isSignOutTeardownActive() || !owns(getManagedAuthOwner())) {
        throw new MobileUtsError('superseded');
      }
    },
  };
}

/** The signed-in account, captured now, or null when no account may retire. */
export function currentDeliveryOwner(): DeliveryOwner | null {
  const owner = getManagedAuthOwner();
  if (owner.kind !== 'account' || isSignOutTeardownActive()) {
    return null;
  }
  return fencedOwner(
    owner.userId,
    owner.epoch,
    current => current.kind === 'account' && current.userId === owner.userId
  );
}

/**
 * The owner a background task retires for: the signed-in account, or in a
 * process where none resolved yet (a cold notification task) the account of
 * the stored bound grant, loaded into this process. Null when neither can
 * retire now; the caller keeps its retry record.
 */
export async function backgroundDeliveryOwner(): Promise<DeliveryOwner | null> {
  const signedIn = currentDeliveryOwner();
  if (
    signedIn !== null ||
    getManagedAuthOwner().kind !== 'unresolved' ||
    isSignOutTeardownActive()
  ) {
    return signedIn;
  }
  let loaded: { userId: string; epoch: number } | null = null;
  try {
    // A cold task loads the grant store only when it has a row to retire.
    const { loadStoredGrantOwner } = await import('./uts-stored-grant-owner');
    loaded = await loadStoredGrantOwner();
  } catch {
    // An unreadable grant store leaves the caller's retry record in place.
  }
  if (loaded === null) {
    return null;
  }
  const { userId } = loaded;
  return fencedOwner(
    userId,
    loaded.epoch,
    current =>
      current.kind === 'unresolved' || (current.kind === 'account' && current.userId === userId)
  );
}

/**
 * Retires the owner's rows for each token, or only `sessionId`'s rows when
 * given, at the versions one owned lookup observed. The versions are journaled
 * for the owner before the retire is sent, and only the ones it completed are
 * dropped, so a retry replays exactly these versions and never a fresher one.
 * Rejects, having sent nothing, when the owner changed, the lookup failed, or
 * the journal cannot hold the versions.
 */
export async function retireOwnedActivityTokens(
  client: DeliveryRetirementClient,
  owner: DeliveryOwner,
  selection: { tokens: readonly string[]; sessionId?: string }
): Promise<void> {
  const { tokens, sessionId } = selection;
  owner.assertCurrent();
  const rows = await readActivityRegistrations(client, tokens);
  const selected = sessionId === undefined ? rows : rows.filter(row => row.sessionId === sessionId);
  if (selected.length === 0) {
    return;
  }
  owner.assertCurrent();
  await journalDeliveryVersions(owner.userId, { activity: selected });
  await retireJournaledVersions(client, owner, { activity: selected });
}

/**
 * Retires versions already journaled for the owner, each at its own version,
 * and drops exactly the ones that landed. A retire that fails keeps its
 * versions owed. Rejects, having sent nothing, when the owner changed.
 */
export async function retireJournaledVersions(
  client: DeliveryRetirementClient,
  owner: DeliveryOwner,
  versions: { expo?: readonly DeliveryVersion[]; activity?: readonly DeliveryVersion[] }
): Promise<void> {
  const expo = versions.expo ?? [];
  const activity = versions.activity ?? [];
  owner.assertCurrent();
  // A retried version that already landed answers success, so a failed call owes every row.
  const [landed, left] = await Promise.all([
    Promise.all(
      expo.map(async registration => {
        const retired = await client.unregisterPushToken
          .mutate({ registration })
          .then(({ success }) => success)
          .catch(() => false);
        return retired;
      })
    ),
    retireActivityRegistrations(client, activity).catch(() => activity),
  ]);
  await settleDeliveryVersions(owner.userId, {
    expo: expo.filter((_, index) => landed[index]),
    activity: activity.filter(row => !left.includes(row)),
  }).catch(() => undefined);
}
