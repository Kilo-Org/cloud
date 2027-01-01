import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from '@kilocode/db/schema';
import { device_sessions } from '@kilocode/db/schema';
import { getWorkerDb } from '@kilocode/db/client';
import { liveDeviceSessionCondition } from '@kilocode/db/device-session-condition';

import { deviceSessionIdSchema } from './device-session-claims';

export { deviceSessionIdSchema } from './device-session-claims';

export class DeviceSessionLookupError extends Error {
  constructor() {
    super('Device session lookup unavailable');
    this.name = 'DeviceSessionLookupError';
  }
}

export type DeviceSessionDb = Pick<NodePgDatabase<typeof schema>, 'select'>;

/**
 * A device access token is only valid while its session row still exists, is
 * owned by the token's user, and has not been revoked. Missing, foreign and
 * revoked rows are all refused; a query failure is allowed to propagate so
 * callers can keep an infrastructure outage distinct from a bad credential.
 */
export async function isActiveDeviceSession(
  fromDb: DeviceSessionDb,
  deviceSessionId: string,
  userId: string
): Promise<boolean> {
  if (!deviceSessionIdSchema.safeParse(deviceSessionId).success) return false;

  try {
    const rows = await fromDb
      // Hyperdrive does not cache queries that select the stable NOW() function.
      .select({ id: device_sessions.id, checkedAt: sql`NOW()` })
      .from(device_sessions)
      .where(liveDeviceSessionCondition({ deviceSessionId, userId }))
      .limit(1);
    return rows.length === 1;
  } catch {
    throw new DeviceSessionLookupError();
  }
}

export async function findActiveDeviceSession(
  connection: string | DeviceSessionDb,
  deviceSessionId: string,
  userId: string
): Promise<boolean> {
  if (!deviceSessionIdSchema.safeParse(deviceSessionId).success) return false;
  if (typeof connection !== 'string') {
    return isActiveDeviceSession(connection, deviceSessionId, userId);
  }
  let db: DeviceSessionDb;
  try {
    db = getWorkerDb(connection, { connectionTimeoutMillis: 2_000, query_timeout: 2_000 });
  } catch {
    throw new DeviceSessionLookupError();
  }
  return isActiveDeviceSession(db, deviceSessionId, userId);
}

const MAX_ERROR_ATTRIBUTION_LENGTH = 64;

function boundedToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_ERROR_ATTRIBUTION_LENGTH);
}

function errorAttribution(error: unknown): { errorClass: string; errorCode?: string } {
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : undefined;
  const errorClass =
    boundedToken(error instanceof Error ? error.name : undefined) ??
    boundedToken(record?.constructor?.name) ??
    typeof error;
  const errorCode = boundedToken(record?.code);
  return errorCode === undefined ? { errorClass } : { errorClass, errorCode };
}

export function createDeviceSocketAdmission(receiver: 'event-service' | 'session-ingest') {
  const pending = new Set<{ deviceSessionId: string; closed: boolean }>();

  return {
    async admit(
      deviceSessionId: string,
      check: () => Promise<boolean>,
      accept: () => Response,
      refuse: () => Response
    ): Promise<Response> {
      const admission = { deviceSessionId, closed: false };
      pending.add(admission);
      try {
        let active: boolean;
        try {
          active = await check();
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'device_session_check_failed',
              receiver,
              stage: 'socket_admission',
              ...errorAttribution(error),
            })
          );
          return new Response('Service temporarily unavailable', { status: 503 });
        }
        if (!active || admission.closed) {
          console.warn(
            JSON.stringify({ event: 'device_session_revoked', receiver, stage: 'socket_admission' })
          );
          return refuse();
        }
        return accept();
      } finally {
        pending.delete(admission);
      }
    },
    close(deviceSessionId?: string): void {
      for (const admission of pending) {
        if (deviceSessionId === undefined || deviceSessionId === admission.deviceSessionId) {
          admission.closed = true;
        }
      }
    },
  };
}
