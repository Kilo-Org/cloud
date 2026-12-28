import {
  STS_UTS_DISCORD_STREAM_ISSUE,
  STS_UTS_DISCORD_STREAM_REDEEM,
  STS_UTS_DISCORD_STREAM_REGISTER,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { UTS_SANDBOX_WORKLOAD } from './sandbox';
import { SubjectSchema } from './subjects';

export const DISCORD_RUN_STREAM_PATHS = {
  '/internal/discord-stream/register': STS_UTS_DISCORD_STREAM_REGISTER.scope,
  '/internal/discord-stream/issue': STS_UTS_DISCORD_STREAM_ISSUE.scope,
  '/internal/discord-stream/redeem': STS_UTS_DISCORD_STREAM_REDEEM.scope,
} as const;

export const DISCORD_RUN_STREAM_WORKLOADS = {
  '/internal/discord-stream/register': UTS_SANDBOX_WORKLOAD,
  '/internal/discord-stream/issue': 'web',
  '/internal/discord-stream/redeem': UTS_SANDBOX_WORKLOAD,
} as const satisfies Record<keyof typeof DISCORD_RUN_STREAM_PATHS, string>;

const DISCORD_RUN_STREAM_WORKLOAD_BY_SCOPE: ReadonlyMap<string, string> = new Map(
  Object.entries(DISCORD_RUN_STREAM_PATHS).map(([path, scope]) => [
    scope,
    DISCORD_RUN_STREAM_WORKLOADS[path as keyof typeof DISCORD_RUN_STREAM_PATHS],
  ])
);

export function discordRunStreamWorkloadForScope(scope: string): string | undefined {
  return DISCORD_RUN_STREAM_WORKLOAD_BY_SCOPE.get(scope);
}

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
export const DISCORD_RUN_STREAM_TICKET_PREFIX = 'ds1.';

const escapedDiscordRunStreamTicketPrefix = DISCORD_RUN_STREAM_TICKET_PREFIX.replace(
  /[.*+?^${}()|[\]\\]/g,
  '\\$&'
);

export const discordStreamReference = z.strictObject({ reference: z.uuid() });
export const discordStreamTicket = z.strictObject({
  ticket: z.string().regex(new RegExp(`^${escapedDiscordRunStreamTicketPrefix}[A-Za-z0-9_-]{43}$`)),
});
export const discordStreamRedemption = discordStreamTarget
  .pick({ runId: true })
  .extend(discordStreamTicket.shape);
