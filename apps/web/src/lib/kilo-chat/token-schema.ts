import { z } from 'zod';

export const kiloChatTokenResponseSchema = z.object({
  token: z.string(),
  expiresAt: z.iso.datetime(),
  userId: z.string().min(1),
  /**
   * What this response issued. Absent from the legacy Chat mint, whose wire shape is unchanged
   * (and from a server that predates the switch); present on the Event mint and the UTS mint.
   */
  issuer: z.enum(['legacy', 'uts']).optional(),
  /**
   * On the Event-only legacy mint: what the Chat mint would issue in this deployment. Absent
   * when unknown, and the client then never shares that legacy token with the Chat client.
   */
  chatIssuer: z.enum(['legacy', 'uts']).optional(),
});

export type KiloChatTokenResponse = z.infer<typeof kiloChatTokenResponseSchema>;
