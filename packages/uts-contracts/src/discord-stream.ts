import { z } from 'zod';
import { SubjectSchema } from './subjects';

export const DISCORD_RUN_STREAM_PATHS = {
  '/internal/discord-stream/register': 'uts:discord-stream.register',
  '/internal/discord-stream/issue': 'uts:discord-stream.issue',
  '/internal/discord-stream/redeem': 'uts:discord-stream.redeem',
} as const;

export const discordStreamTarget = z.strictObject({
  runId: z.uuid(),
  kiloSessionId: z.string().min(1).max(128),
  subject: SubjectSchema,
  organizationId: z.uuid().nullable(),
});
export type DiscordStreamTarget = z.infer<typeof discordStreamTarget>;

export const discordStreamRegistration = discordStreamTarget.extend({
  payerId: SubjectSchema,
  payerOrganizationId: z.uuid().nullable(),
  rootId: z.uuid(),
  deadline: z.number().int().positive().max(253402300799),
});
export const discordStreamReference = z.strictObject({ reference: z.uuid() });
export const discordStreamTicket = z.strictObject({
  ticket: z.string().regex(/^ds1\.[A-Za-z0-9_-]{43}$/),
});
export const discordStreamRedemption = discordStreamTarget
  .pick({ runId: true })
  .extend(discordStreamTicket.shape);
