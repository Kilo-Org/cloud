import { z } from 'zod';

/** The browser-session status and viewer endpoints share one contract. */
export const BROWSER_SESSION_PATH = '/api/auth/uts/session';
export const BROWSER_SESSION_VIEWER_PATH = '/api/auth/uts/session/viewer';

export const BrowserSessionSignedInSchema = z.object({
  status: z.literal('signed_in'),
  family: z.literal('uts'),
  expires: z.iso.datetime(),
  isNewUser: z.boolean(),
});

export const BrowserSessionFailureStatusSchema = z.enum(['signed_out', 'ended', 'refused']);

export const BrowserSessionFailureResponseSchema = z.object({
  status: BrowserSessionFailureStatusSchema,
});

export const BrowserSessionUnavailableResponseSchema = z.object({
  status: z.literal('unavailable'),
});

export const BrowserSessionAnswerSchema = z.discriminatedUnion('status', [
  BrowserSessionSignedInSchema,
  BrowserSessionFailureResponseSchema,
]);

export const BrowserSessionViewerUserSchema = z.object({ id: z.string().min(1) }).passthrough();

export const BrowserSessionViewerAnswerSchema = z.discriminatedUnion('status', [
  BrowserSessionSignedInSchema.extend({ user: BrowserSessionViewerUserSchema.optional() }),
  BrowserSessionFailureResponseSchema,
]);

export type BrowserSessionSignedInStatus = z.infer<typeof BrowserSessionSignedInSchema>;
export type BrowserSessionFailureStatus = z.infer<typeof BrowserSessionFailureStatusSchema>;
export type BrowserSessionFailureResponse = z.infer<typeof BrowserSessionFailureResponseSchema>;
export type BrowserSessionUnavailableResponse = z.infer<
  typeof BrowserSessionUnavailableResponseSchema
>;
export type BrowserSessionAnswer = z.infer<typeof BrowserSessionAnswerSchema>;
export type BrowserSessionViewerUser = z.infer<typeof BrowserSessionViewerUserSchema>;
export type BrowserSessionViewerAnswer = z.infer<typeof BrowserSessionViewerAnswerSchema>;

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
