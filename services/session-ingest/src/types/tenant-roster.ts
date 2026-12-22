import { rosterSelectionSchema, type RosterSelection } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import { sessionGrantSchema } from './session-grant';

export { rosterSelectionSchema, type RosterSelection };

export const interruptTargetSchema = rosterSelectionSchema.extend({
  command: z.literal('interrupt'),
  instanceId: z.uuid(),
});
export type InterruptTarget = z.infer<typeof interruptTargetSchema>;

export const rosterGrantSchema = sessionGrantSchema
  .extend({
    organizationId: z.uuid().nullable(),
  })
  .strict();

export const interruptTicketSchema = z.strictObject({
  secret: z.uuid(),
  expiresAt: z.number().int().positive(),
  grant: rosterGrantSchema,
  target: interruptTargetSchema,
});
export type InterruptTicket = z.infer<typeof interruptTicketSchema>;
export type InterruptDispatch = Omit<InterruptTicket, 'secret'>;
