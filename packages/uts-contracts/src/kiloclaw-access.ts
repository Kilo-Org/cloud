import { z } from 'zod';

export const UTS_KILOCLAW_ACCESS_ISSUE_PATH = '/account/kiloclaw/access-tickets';
export const UTS_KILOCLAW_ACCESS_CONSUME_PATH = '/internal/kiloclaw/access-tickets/consume';
export const UTS_KILOCLAW_ACCESS_CONSUME_SCOPE = 'uts:kiloclaw-access.consume';
export const UTS_KILOCLAW_ACCESS_TTL_SECONDS = 60;

const ticket = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const gatewayHost = z
  .string()
  .max(253)
  .refine(host => {
    try {
      return new URL(`http://${host}`).host === host;
    } catch {
      return false;
    }
  });

export const KiloClawAccessTargetSchema = z.strictObject({
  instance_id: z.uuid(),
  org: z.uuid().nullable(),
  host: gatewayHost,
});

export const KiloClawAccessTicketSchema = z.strictObject({
  ticket,
  expires_in: z.literal(UTS_KILOCLAW_ACCESS_TTL_SECONDS),
});

export const KiloClawAccessConsumeSchema = KiloClawAccessTargetSchema.extend({
  ticket,
  user_id: z.string().min(1).max(255),
});
