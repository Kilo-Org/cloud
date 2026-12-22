import { z } from 'zod';

import {
  positionSchema,
  sessionIDSchema,
  sessionStatusSchema,
  sessionTitleSchema,
  tenantSchema,
} from '../protocol';

/** The single audience/role contract for notification tickets and sockets. */
export const NOTIFICATION_SOCKET_CONTRACT = {
  audience: 'session-notifications',
  role: 'viewer',
} as const;

export const sessionNotificationSchema = z.strictObject({
  version: z.literal(1),
  type: z.enum(['session.created', 'session.updated', 'session.status.updated', 'session.deleted']),
  session: z.strictObject({
    sessionID: sessionIDSchema,
    tenant: tenantSchema,
    revision: positionSchema,
    position: positionSchema,
    title: sessionTitleSchema.nullable().optional(),
    status: sessionStatusSchema.nullable(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
    deletedAt: z.number().int().nullable(),
  }),
  changedAt: z.number().int(),
});
export type SessionNotification = z.infer<typeof sessionNotificationSchema>;
