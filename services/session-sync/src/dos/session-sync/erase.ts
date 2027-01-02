import { inArray } from 'drizzle-orm';

import { blobs, entities, receipts, sessionStatus } from '../../db/sqlite-schema';
import type { SessionNotification } from '../../notifications/protocol';
import type { Principal, SessionState } from '../../protocol';
import {
  isHosted,
  load,
  requireHosted,
  requireLocal,
  toState,
  update,
  visible,
  type Db,
  type Meta,
} from './session';
import { SWEEP_MARGIN_MS } from './blob';
import { snapshot } from './notifications';

export type Tombstone = {
  state: SessionState;
  meta: Meta;
  created: boolean;
  notification?: SessionNotification;
};

/** The deletion authority: a CLI delete owns only local sessions, the broker only hosted ones. */
export type TombstoneKind = 'local' | 'hosted';

/**
 * Records the permanent tombstone and removes portable content. Ready blob
 * rows become immediate cleanup claims; unfinished attempts keep their deadline.
 * Only completed R2 cleanup removes blob rows. Repeated deletion is idempotent.
 * Ownership is proved before the session type, so a non-owner cannot learn the
 * type of a session from the refusal code.
 */
export function tombstone(
  db: Db,
  principal: Principal,
  sessionID: string,
  now: number,
  kind?: TombstoneKind
): Tombstone {
  const meta = visible(db, principal, sessionID);
  if (kind === 'local') requireLocal(meta);
  else if (kind === 'hosted') requireHosted(meta);
  if (meta.deleted_at !== null) {
    // A repeated delete still removes any title an older tombstone kept.
    if (meta.title_override !== null || meta.generated_title !== null) {
      update(db, { title_override: null, generated_title: null });
      const scrubbed = load(db);
      if (!scrubbed) throw new Error('The tombstoned session row is missing');
      return { state: toState(db, scrubbed), meta: scrubbed, created: false };
    }
    return { state: toState(db, meta), meta, created: false };
  }

  // Unqualified deletes let SQLite clear each trigger-free table without row-by-row
  // deletion or secondary-index maintenance.
  // eslint-disable-next-line drizzle/enforce-delete-with-where
  db.delete(entities).run();
  // eslint-disable-next-line drizzle/enforce-delete-with-where
  db.delete(receipts).run();
  // eslint-disable-next-line drizzle/enforce-delete-with-where
  db.delete(sessionStatus).run();
  // Preserve every physical key until cleanup completes. A committed upload
  // has finished its PUT, so its object is eligible for immediate cleanup.
  db.update(blobs)
    .set({ state: 'cleaning', deadline: now - SWEEP_MARGIN_MS })
    .where(inArray(blobs.state, ['ready', 'unreferenced']))
    .run();
  update(db, {
    entity_count: 0,
    inline_bytes: 0,
    blob_bytes: 0,
    // A permanent tombstone keeps no user-visible title from any path.
    title_override: null,
    generated_title: null,
    updated_at: now,
    deleted_at: now,
    // A hosted tombstone fences the producer lease immediately: an in-flight runtime cannot
    // acknowledge a write, or adopt the now-empty source slot, after deletion.
    ...(isHosted(meta)
      ? {
          source_id: null,
          hosted_allocation_id: null,
          producer_epoch: meta.producer_epoch + 1,
        }
      : {}),
  });

  // The returned row is the persisted tombstone, including the fence fields and `updated_at`,
  // because callers derive the compact summary from it.
  const deleted = load(db);
  if (!deleted) throw new Error('The tombstoned session row is missing');
  return {
    state: toState(db, deleted),
    meta: deleted,
    created: true,
    notification: snapshot(db, 'session.deleted', now),
  };
}
