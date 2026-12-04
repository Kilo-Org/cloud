import { z } from 'zod';

export const kiloChatTokenResponseSchema = z.object({
  token: z.string(),
  expiresAt: z.iso.datetime(),
  userId: z.string().min(1),
  /**
   * Absent from the unchanged legacy Chat response; present on Event and UTS responses.
   */
  issuer: z.enum(['legacy', 'uts']).optional(),
});

export type KiloChatTokenResponse = z.infer<typeof kiloChatTokenResponseSchema>;
