import { z } from 'zod';

/**
 * The user-visible status of a "Sign in with ChatGPT" connection, shared by the
 * `openAiChatGpt.status` procedure and the BYOK card that renders it.
 *
 * It carries no credential: the access token, the refresh token and any raw
 * OAuth error body stay server-side. `subject` is the OpenAI `sub` claim, shown
 * only as the fallback label when the delegated token has no email claim.
 */
export const OpenAiChatGptStatusSchema = z.object({
  /**
   * `reconnect_required` is a live organization shared-services connection
   * whose connector account is gone: the row and its credential stay, and an
   * organization owner or admin has to reconnect it. Only the shared-services
   * status query can report it, so a personal or member-organization
   * connection never returns it.
   */
  state: z.enum(['disconnected', 'connected', 'error', 'reconnect_required']),
  email: z.string().optional(),
  subject: z.string().optional(),
  connectedAt: z.string().optional(),
  /**
   * Whether requests use a `connected` connection. A person can turn it off
   * without disconnecting it; routing then skips it until it is turned back on.
   * Set only for the `connected` state.
   */
  enabled: z.boolean().optional(),
  /**
   * The current ChatGPT plan usage limit. Absent means no limit is known or the
   * recorded one has expired, so a client renders the usage-limit message only
   * when this is present.
   */
  usageLimit: z
    .object({
      /** ISO timestamp of the request that OpenAI answered with the limit. */
      reachedAt: z.string(),
      /** ISO timestamp of the reported reset, or null when OpenAI gave none. */
      resetsAt: z.string().nullable(),
      code: z.string().nullable(),
    })
    .optional(),
  errorMessage: z.string().optional(),
});

export type OpenAiChatGptStatus = z.infer<typeof OpenAiChatGptStatusSchema>;
