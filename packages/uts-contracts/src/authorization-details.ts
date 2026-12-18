import { z } from 'zod';

/**
 * RFC 9396 Rich Authorization Requests: the `authorization_details` a third-party client may send
 * to `/authorize`. UTS shows them on the consent page, binds them to the code, and returns them in
 * the token response and as the `authorization_details` claim of every access token of the grant.
 * UTS accepts only the types it lists here, each with a strict, bounded shape, so a request never
 * carries a member the user was not shown.
 */

/** The types UTS accepts (RFC 9396 section 10: `authorization_details_types_supported`). */
export const UTS_AUTHORIZATION_DETAILS_TYPES = ['kilo_mcp_tool'] as const;

/**
 * The longest `authorization_details` parameter value UTS reads: the request rides the sign-in
 * return URL, which holds at most 4096 characters.
 */
export const UTS_MAX_AUTHORIZATION_DETAILS_LENGTH = 1024;

/** At most this many objects in one `authorization_details` array. */
export const UTS_MAX_AUTHORIZATION_DETAILS = 4;

/**
 * `kilo_mcp_tool`: an agent's use of MCP tools. `server` names the MCP server, `actions` the tool
 * names (RFC 9396 section 2.2), `locations` the HTTPS resources the tools act on, `repo` one
 * `owner/name` repository, and `max_usd` a spending cap in US dollars with cent precision.
 */
export const KiloMcpToolAuthorizationDetailSchema = z.strictObject({
  type: z.literal('kilo_mcp_tool'),
  server: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u)
    .optional(),
  actions: z
    .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/u))
    .min(1)
    .max(16)
    .optional(),
  locations: z
    .array(z.url({ protocol: /^https$/ }).max(256))
    .min(1)
    .max(4)
    .optional(),
  repo: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/u)
    .optional(),
  max_usd: z.number().positive().max(10_000).multipleOf(0.01).optional(),
});

export const UtsAuthorizationDetailSchema = z.discriminatedUnion('type', [
  KiloMcpToolAuthorizationDetailSchema,
]);
export type UtsAuthorizationDetail = z.infer<typeof UtsAuthorizationDetailSchema>;

/** RFC 9396 section 2: a non-empty JSON array of authorization details objects. */
export const UtsAuthorizationDetailsSchema = z
  .array(UtsAuthorizationDetailSchema)
  .min(1)
  .max(UTS_MAX_AUTHORIZATION_DETAILS);
export type UtsAuthorizationDetails = z.infer<typeof UtsAuthorizationDetailsSchema>;

/**
 * The `authorization_details` request parameter (RFC 9396 section 3): its JSON array, or null
 * when the value is too long, not JSON, or not an array of supported details. The caller answers
 * null with `invalid_authorization_details` (RFC 9396 section 5).
 */
export function parseAuthorizationDetails(value: string): UtsAuthorizationDetails | null {
  if (value.length > UTS_MAX_AUTHORIZATION_DETAILS_LENGTH) return null;
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    return null;
  }
  return UtsAuthorizationDetailsSchema.safeParse(json).data ?? null;
}
