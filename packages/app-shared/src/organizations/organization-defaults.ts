import * as z from 'zod';

/**
 * Wire contract for the organization defaults endpoint, shared by the web and
 * mobile clients.
 *
 * `defaultFreeModel` is `null` when the organization's policy blocks the free
 * model. Clients must not fall back to `defaultModel` for free-tier requests,
 * since that may be a paid model; a null value signals no free model is
 * permitted. The field stays optional so new clients still parse responses
 * from deployments that predate it.
 */
export const OrganizationDefaultsResponseSchema = z.object({
  defaultModel: z.string(),
  defaultFreeModel: z.string().nullable().optional(),
});

export type OrganizationDefaultsResponse = z.infer<typeof OrganizationDefaultsResponseSchema>;
