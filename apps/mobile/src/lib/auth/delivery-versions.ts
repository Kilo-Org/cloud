import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { currentAuthEpoch, isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutTeardownActive } from './auth-transition-state';
import { journalDeliveryVersions } from './delivery-journal';
import { getManagedAuthOwner } from './managed-owner';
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
 * Who a delivery retire runs for, fenced to the auth epoch it started in. A
 * null `userId` is the account of the stored grant: a process with no signed-in
 * owner yet (a cold background task) retires with that grant's credential.
 */
export type DeliveryOwner = { userId: string | null; assertCurrent: () => void };

/** The retiring owner, or null when no account may retire now. */
export function currentDeliveryOwner(): DeliveryOwner | null {
  const owner = getManagedAuthOwner();
  if (owner.kind === 'signedOut' || isSignOutTeardownActive()) {
    return null;
  }
  const epoch = currentAuthEpoch();
  return {
    userId: owner.kind === 'account' ? owner.userId : null,
    assertCurrent() {
      const current = getManagedAuthOwner();
      if (
        !isCurrentAuthEpoch(epoch) ||
        isSignOutTeardownActive() ||
        current.kind !== owner.kind ||
        (owner.kind === 'account' && current.kind === 'account' && current.userId !== owner.userId)
      ) {
        throw new MobileUtsError('superseded');
      }
    },
  };
}

/**
 * Retires the owner's rows for each token, or only `sessionId`'s rows when
 * given, at the versions one owned lookup observed. A row the retire left (a
 * newer registration kept it, or the call failed) is journaled at its observed
 * version, so a retry never resolves a fresher one. Answers the tokens still
 * owed with no journaled version. Throws when the lookup fails or the owner
 * changed before the retire.
 */
export async function retireOwnedActivityTokens(
  client: DeliveryRetirementClient,
  owner: DeliveryOwner,
  selection: { tokens: readonly string[]; sessionId?: string }
): Promise<Set<string>> {
  const { tokens, sessionId } = selection;
  const rows = await readActivityRegistrations(client, tokens);
  const selected = sessionId === undefined ? rows : rows.filter(row => row.sessionId === sessionId);
  if (selected.length === 0) {
    return new Set();
  }
  owner.assertCurrent();
  // A retried version that already landed answers success, so a failed call owes every row.
  const left = await retireActivityRegistrations(client, selected).catch(() => selected);
  if (left.length === 0) {
    return new Set();
  }
  const journaled = await journalDeliveryVersions(owner.userId, { activity: left }).catch(
    () => false
  );
  return journaled ? new Set() : new Set(left.map(row => row.token));
}

/**
 * Retires the owner's push row for `token` at the version one owned lookup
 * observed; a row the retire left is journaled at that version. Answers
 * whether nothing is owed without a journaled version. Throws when the lookup
 * fails or the owner changed before the retire.
 */
export async function retireOwnedPushToken(
  client: DeliveryRetirementClient,
  owner: DeliveryOwner,
  token: string
): Promise<boolean> {
  const { expo } = await client.lookupDeliveryRegistrations.query({ expoToken: token });
  if (expo === null) {
    return true;
  }
  owner.assertCurrent();
  const retired = await client.unregisterPushToken
    .mutate({ registration: expo })
    .then(({ success }) => success)
    .catch(() => false);
  if (retired) {
    return true;
  }
  const journaled = await journalDeliveryVersions(owner.userId, { expo }).catch(() => false);
  return journaled;
}
