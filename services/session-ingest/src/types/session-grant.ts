import { z } from 'zod';

/**
 * The verified session grant shared by connection tickets, the CLI roster, web socket
 * attachments, and CLI relay grants. `issuedAt` and `expiresAt` are always UTC seconds.
 */
export const sessionGrantSchema = z.object({
  sub: z.string().min(1),
  sid: z.uuid(),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  kid: z.string().min(1).optional(),
});
export type SessionGrant = z.infer<typeof sessionGrantSchema>;
