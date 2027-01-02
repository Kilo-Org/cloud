import 'server-only';
import { z } from 'zod';
import type { ClaudeBillingConnectionRow } from '@kilocode/db/schema';
import { KiloOrganizationIdSchema } from '@kilocode/usage-contracts';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  claudeBillingEffectiveConnection,
  getGrantedClaudeBillingConnection,
  type ClaudeBillingOwner,
} from './store';
import { claudeBillingOwnerMatches } from './owner';
import {
  claudeBillingPayerStateOwnerKey,
  getOrLoadClaudeBillingPayerState,
  readClaudeBillingPayerStateCache,
  type ClaudeBillingPayerState,
} from './payer-state-cache';
import {
  claudeBillingPayerStateInvalidationTag,
  isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh,
  readClaudeBillingPayerStateInvalidationMarkers,
} from './payer-state-invalidation';
import type { ConnectionConnector } from '../connector';

export type { ClaudeBillingPayerState } from './payer-state-cache';

/**
 * The owner a pending link completes, and the owner the web app's internal
 * payer-state route reads. Parsing ignores fields it does not name.
 */
export const ClaudeBillingOwnerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('personal'), kiloUserId: z.string().min(1) }),
  z.object({ kind: z.literal('organization'), organizationId: KiloOrganizationIdSchema }),
]) satisfies z.ZodType<ClaudeBillingOwner>;

export function claudeBillingPayerState(
  row: ClaudeBillingConnectionRow | null,
  connector?: ConnectionConnector
): ClaudeBillingPayerState | null {
  return row
    ? {
        status: row.status,
        user_profile_id: row.user_profile_id,
        connected_at: row.connected_at ? new Date(row.connected_at).toISOString() : null,
        kilo_user_id: row.kilo_user_id,
        organization_id: row.organization_id,
        created_by: row.created_by,
        has_refusal: row.last_refusal_code !== null || row.last_refusal_at !== null,
        ...(connector ? { connector } : {}),
      }
    : null;
}

function isConnectedPayerState(state: ClaudeBillingPayerState | null): boolean {
  return state?.status === 'connected';
}

const UNVERIFIED_INVALIDATION_TAG = 'unverified';

function hasActiveInvalidationMarkers(markers: {
  owner: string | null;
  all: string | null;
}): boolean {
  return markers.owner !== null || markers.all !== null;
}

async function loadClaudeBillingPayerState(
  owner: ClaudeBillingOwner
): Promise<ClaudeBillingPayerState | null> {
  const granted = await getGrantedClaudeBillingConnection(owner, readDb);
  if (!granted) return null;
  const connection = claudeBillingEffectiveConnection(granted);
  return claudeBillingOwnerMatches(connection, owner)
    ? claudeBillingPayerState(connection, granted.connector)
    : null;
}

/**
 * The owner's Claude payer state, read from the replica (`readDb`) in every
 * region like the gateway's other route and payer settings. Replica lag can delay
 * a link, unlink or status change by a moment, which is accepted. A failed read
 * rejects, and the router refuses the request retryably instead of treating it
 * as no link. Resolved states (including `null` for no link) are cached briefly
 * with single-flight coalescing; billing mutations invalidate the cache locally
 * and publish a marker other instances observe before serving a cached connected
 * state.
 */
export async function getClaudeBillingPayerState(
  owner: ClaudeBillingOwner
): Promise<ClaudeBillingPayerState | null> {
  const ownerKey = claudeBillingPayerStateOwnerKey(owner);

  const cached = readClaudeBillingPayerStateCache(ownerKey);
  if (cached.hit) {
    // Cached non-connected states cannot authorize a charge and need no remote check.
    if (!isConnectedPayerState(cached.state)) return cached.state;
    const markers = await readClaudeBillingPayerStateInvalidationMarkers(ownerKey);
    if (markers === null) {
      // A failed marker read cannot validate the cached entry, and its result
      // must not be cached under a guessed tag either.
      return await getOrLoadClaudeBillingPayerState(
        ownerKey,
        async () => ({
          state: await loadClaudeBillingPayerState(owner),
          tag: UNVERIFIED_INVALIDATION_TAG,
          cache: false,
        }),
        {
          expectedTag: UNVERIFIED_INVALIDATION_TAG,
          isTagAtLeastAsFresh: isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh,
        }
      );
    }
    const tag = claudeBillingPayerStateInvalidationTag(markers);
    return await getOrLoadClaudeBillingPayerState(
      ownerKey,
      async () => {
        const state = await loadClaudeBillingPayerState(owner);
        return {
          state,
          tag,
          cache: !isConnectedPayerState(state) || !hasActiveInvalidationMarkers(markers),
        };
      },
      {
        expectedTag: tag,
        isTagAtLeastAsFresh: isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh,
      }
    );
  }

  return await getOrLoadClaudeBillingPayerState(
    ownerKey,
    async setStartTag => {
      // Start the marker read before the database read and let both in flight
      // together. A connected state loaded while a marker is active (or after a
      // failed marker read) is returned but never cached, so a lagging replica
      // read cannot be stamped with the current marker and reused for the TTL.
      const markersPromise = readClaudeBillingPayerStateInvalidationMarkers(ownerKey);
      const statePromise = loadClaudeBillingPayerState(owner);
      statePromise.catch(() => undefined);
      const markers = await markersPromise;
      if (markers === null) {
        setStartTag(UNVERIFIED_INVALIDATION_TAG);
        const state = await statePromise;
        return { state, tag: UNVERIFIED_INVALIDATION_TAG, cache: false };
      }
      const tag = claudeBillingPayerStateInvalidationTag(markers);
      // The database read started before these markers were observed, so only
      // advertise the tag when no marker is present. A caller holding an active
      // marker must start its own load instead of joining a read that may
      // predate the marker.
      setStartTag(hasActiveInvalidationMarkers(markers) ? null : tag);
      const state = await statePromise;
      return {
        state,
        tag,
        cache: !isConnectedPayerState(state) || !hasActiveInvalidationMarkers(markers),
      };
    },
    { isTagAtLeastAsFresh: isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh }
  );
}
