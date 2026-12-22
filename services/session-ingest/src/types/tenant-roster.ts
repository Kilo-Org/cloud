import { scopedInterruptCommandSchema } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';

export const interruptTargetSchema = scopedInterruptCommandSchema.extend({
  instanceId: z.uuid(),
});
export type InterruptTarget = z.infer<typeof interruptTargetSchema>;

export const rosterGrantSchema = z.strictObject({
  sub: z.string().min(1),
  sid: z.uuid(),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  kid: z.string().min(1).optional(),
  organizationId: z.uuid().nullable(),
});

export const interruptTicketSchema = z.strictObject({
  secret: z.uuid(),
  expiresAt: z.number().int().positive(),
  grant: rosterGrantSchema,
  target: interruptTargetSchema,
});
export type InterruptTicket = z.infer<typeof interruptTicketSchema>;
export type InterruptDispatch = Omit<InterruptTicket, 'secret'>;
