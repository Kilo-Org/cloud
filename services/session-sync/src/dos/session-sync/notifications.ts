import type { HostedProducer } from '@kilocode/worker-utils/cloud-agent-session-sync';
import { eq } from 'drizzle-orm';
import type { z } from 'zod';

import { sessionStatus } from '../../db/sqlite-schema';
import type { SessionNotification } from '../../notifications/protocol';
import type { statusRequestSchema, Principal, SessionStatus } from '../../protocol';
import {
  KEY,
  load,
  raise,
  readStatus,
  resolveTitle,
  update,
  writable,
  type Db,
  type Meta,
  type TitleCache,
} from './session';

export function setStatus(
  db: Db,
  principal: Principal,
  sessionID: string,
  request: z.infer<typeof statusRequestSchema>,
  now: number,
  producer?: HostedProducer
): { status: SessionStatus; notification?: SessionNotification } {
  const meta = writable(db, principal, sessionID, producer, 'setStatus');
  if (meta.source_id !== request.sourceID)
    raise('source_conflict', 'The session source does not match');
  const previous = readStatus(db);
  const version = previous?.version ?? 0;
  // A lost response can retry the same transition, but an older transition cannot replace a newer one.
  if (previous && request.after === version - 1 && request.status === previous.value) {
    return { status: previous };
  }
  if (request.after !== version) {
    raise('position_conflict', 'The session status version changed', { version });
  }
  if (previous?.value === request.status) return { status: previous };
  const status = { value: request.status, version: version + 1, updatedAt: now };
  db.insert(sessionStatus)
    .values({ key: KEY, value: status.value, version: status.version, updated_at: now })
    .onConflictDoUpdate({
      target: sessionStatus.key,
      set: {
        value: status.value,
        version: status.version,
        updated_at: now,
      },
    })
    .run();
  update(db, { updated_at: now, last_write_at: now, last_activity_at: now });
  return {
    status,
    notification: snapshot(
      db,
      'session.status.updated',
      now,
      { ...meta, updated_at: now, last_write_at: now, last_activity_at: now },
      status
    ),
  };
}

/**
 * Hosted status authority: the Cloud Agent control plane sets the value directly, so the write
 * carries no expected version. A same-status write is a no-op and emits nothing; a changed value
 * increments the version exactly as a producer write does.
 */
export function setHostedStatus(
  db: Db,
  meta: Meta,
  value: string | null,
  now: number
): { status: SessionStatus | null; changed: boolean } {
  const previous = readStatus(db);
  if (value === null) {
    if (!previous) return { status: null, changed: false };
    db.delete(sessionStatus).where(eq(sessionStatus.key, KEY)).run();
    return { status: null, changed: true };
  }
  if (previous?.value === value) return { status: previous, changed: false };
  const status = { value, version: (previous?.version ?? 0) + 1, updatedAt: now };
  db.insert(sessionStatus)
    .values({ key: KEY, value: status.value, version: status.version, updated_at: now })
    .onConflictDoUpdate({
      target: sessionStatus.key,
      set: { value: status.value, version: status.version, updated_at: now },
    })
    .run();
  return { status, changed: true };
}

export function snapshot(
  db: Db,
  type: SessionNotification['type'],
  changedAt: number,
  meta: Meta | undefined = load(db),
  status: SessionStatus | null = meta?.deleted_at === null ? readStatus(db) : null,
  titleCache?: TitleCache
): SessionNotification {
  if (!meta) throw new Error('Notification requires a stored session');
  const title = titleCache ? titleCache.resolve(db, meta) : resolveTitle(db, meta);
  return {
    version: 1,
    type,
    session: {
      sessionID: meta.session_id,
      tenant: { type: meta.tenant_type, id: meta.tenant_id },
      revision: meta.revision,
      position: meta.position,
      ...(title === undefined ? {} : { title }),
      status,
      createdAt: meta.created_at,
      updatedAt: meta.updated_at,
      deletedAt: meta.deleted_at,
    },
    changedAt,
  };
}
