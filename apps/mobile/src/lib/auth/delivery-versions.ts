import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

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
 * Retires the caller's rows for each token, or only `sessionId`'s rows when
 * given, at the versions one owned lookup observed. Answers the tokens that
 * still name a row. A lookup or retire failure throws.
 */
export async function retireOwnedActivityTokens(
  client: DeliveryRetirementClient,
  tokens: readonly string[],
  sessionId?: string
): Promise<Set<string>> {
  const rows = await readActivityRegistrations(client, tokens);
  const selected =
    sessionId === undefined ? rows : rows.filter(row => row.sessionId === sessionId);
  const pending = await retireActivityRegistrations(client, selected);
  return new Set(pending.map(row => row.token));
}

/**
 * Retires the caller's push row for `token` at the version one owned lookup
 * observed. Answers false when a newer registration kept the row. A lookup or
 * retire failure throws.
 */
export async function retireOwnedPushToken(
  client: DeliveryRetirementClient,
  token: string
): Promise<boolean> {
  const { expo } = await client.lookupDeliveryRegistrations.query({ expoToken: token });
  if (expo === null) {
    return true;
  }
  const { success } = await client.unregisterPushToken.mutate({ registration: expo });
  return success;
}
