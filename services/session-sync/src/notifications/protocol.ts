import { z } from 'zod';

import { NOTIFICATION_SOCKET_CONTRACT } from '@kilocode/worker-utils/cloud-agent-session-sync';

import {
  positionSchema,
  sessionIDSchema,
  sessionStatusSchema,
  sessionTitleSchema,
  tenantSchema,
} from '../protocol';

export { NOTIFICATION_SOCKET_CONTRACT };

/** Upper bound for update events carried by one notification RPC. */
export const MAX_NOTIFICATION_BATCH_EVENTS = 256;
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
export const sessionNotificationBatchSchema = z
  .array(sessionNotificationSchema)
  .min(1)
  .max(MAX_NOTIFICATION_BATCH_EVENTS);
