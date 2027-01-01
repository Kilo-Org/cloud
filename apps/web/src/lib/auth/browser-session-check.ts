import { z } from 'zod';

/**
 * A marked browser-session check lets the server count why a page needed the
 * answer, without an account, a cookie or a request id. Only a known reason is
 * accepted; an unknown value is treated as an unmarked check.
 */
export const BROWSER_SESSION_CHECK_HEADER = 'x-kilo-browser-session-check';

/** The Cloud Agent chat asked after its stream ticket was refused with 401. */
export const STREAM_TICKET_REAUTH_CHECK = 'cloud_agent_stream_ticket_reauth';

export const BROWSER_SESSION_CHECK_REASONS = [STREAM_TICKET_REAUTH_CHECK] as const;

export type BrowserSessionCheckReason = (typeof BROWSER_SESSION_CHECK_REASONS)[number];

export function isBrowserSessionCheckReason(
  value: string | null
): value is BrowserSessionCheckReason {
  return value !== null && (BROWSER_SESSION_CHECK_REASONS as readonly string[]).includes(value);
}

export const browserSessionSignedInSchema = z.object({
  status: z.literal('signed_in'),
  family: z.literal('uts'),
  expires: z.iso.datetime(),
  isNewUser: z.boolean(),
});

export const browserSessionSignedOutStatusSchema = z.enum(['signed_out', 'ended', 'refused']);

export const browserSessionSignedOutSchema = z.object({
  status: browserSessionSignedOutStatusSchema,
});

export const browserSessionUnavailableSchema = z.object({
  status: z.literal('unavailable'),
});

export const browserSessionAnswerSchema = z.discriminatedUnion('status', [
  browserSessionSignedInSchema,
  browserSessionSignedOutSchema,
]);

export const browserSessionViewerUserSchema = z.object({ id: z.string().min(1) }).passthrough();

export const browserSessionViewerAnswerSchema = z.discriminatedUnion('status', [
  browserSessionSignedInSchema.extend({ user: browserSessionViewerUserSchema.optional() }),
  browserSessionSignedOutSchema,
]);

export type BrowserSessionSignedIn = z.infer<typeof browserSessionSignedInSchema>;
export type BrowserSessionSignedOutStatus = z.infer<typeof browserSessionSignedOutStatusSchema>;
export type BrowserSessionSignedOut = z.infer<typeof browserSessionSignedOutSchema>;
export type BrowserSessionUnavailable = z.infer<typeof browserSessionUnavailableSchema>;
export type BrowserSessionViewerUser = z.infer<typeof browserSessionViewerUserSchema>;
export type BrowserSessionViewerAnswer = z.infer<typeof browserSessionViewerAnswerSchema>;
