import { z } from 'zod';

export const CLI_RELAY_GRANT_HEADER = 'x-session-ingest-cli-grant';

export const cliRelayGrantSchema = z.object({
  sid: z.string().min(1),
  kid: z.string().min(1),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  personal: z.boolean(),
});

export type CliRelayGrant = z.infer<typeof cliRelayGrantSchema>;
