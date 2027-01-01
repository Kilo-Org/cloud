import { z } from 'zod';

const nonEmptyStringSchema = z.string().min(1);
// SDK OAuthClientInformation: client_id is required; other fields are optional.
const oauthClientInformationSchema = z
  .object({
    client_id: nonEmptyStringSchema,
    client_id_issued_at: z.number().optional(),
    client_secret: nonEmptyStringSchema.optional(),
    client_secret_expires_at: z.number().optional(),
  })
  .loose();
// SDK OAuthTokens: access_token and token_type are required.
const oauthTokensSchema = z
  .object({
    access_token: nonEmptyStringSchema,
    expires_in: z.number().optional(),
    id_token: nonEmptyStringSchema.optional(),
    refresh_token: nonEmptyStringSchema.optional(),
    scope: nonEmptyStringSchema.optional(),
    token_type: nonEmptyStringSchema,
  })
  .loose();
export const remoteMcpOAuthStateSchema = z
  .object({
    clientInformation: oauthClientInformationSchema.optional(),
    codeVerifier: nonEmptyStringSchema.optional(),
    tokens: oauthTokensSchema.optional(),
  })
  .strip();
/*
 * Malformed persisted OAuth state degrades to "no oauth state" rather than
 * dropping the whole server, matching the normalize-drops-bad-entries behavior.
 */
const persistedOAuthStateSchema = z.unknown().transform(value => {
  const parsed = remoteMcpOAuthStateSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
});
export const remoteMcpAuthSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }).strip(),
  z.object({ token: nonEmptyStringSchema.optional(), type: z.literal('bearer') }).strip(),
  z
    .object({
      headerName: nonEmptyStringSchema,
      headerValue: nonEmptyStringSchema.optional(),
      type: z.literal('header'),
    })
    .strip(),
  z.object({ oauth: persistedOAuthStateSchema.optional(), type: z.literal('oauth') }).strip(),
]);
export const remoteMcpCachedToolSchema = z
  .object({
    description: z.string().optional(),
    inputSchema: z.record(z.string(), z.unknown()),
    name: nonEmptyStringSchema,
  })
  .strip();
const remoteMcpStatusSchema = z.enum(['connected', 'needs_auth', 'unavailable', 'untested']);
export const remoteMcpServerBaseShape = {
  allowInSafeMode: z.boolean(),
  auth: remoteMcpAuthSchema,
  displayName: nonEmptyStringSchema,
  enabled: z.boolean(),
  id: nonEmptyStringSchema,
  lastConnectedAt: nonEmptyStringSchema.optional(),
  lastError: nonEmptyStringSchema.optional(),
  slug: nonEmptyStringSchema,
  status: remoteMcpStatusSchema,
  url: nonEmptyStringSchema,
};
export const remoteMcpServerRecordSchema = z.object(remoteMcpServerBaseShape).strip();

export type RemoteMcpStatus = z.infer<typeof remoteMcpStatusSchema>;
export type RemoteMcpOAuthState = Readonly<z.infer<typeof remoteMcpOAuthStateSchema>>;
export type RemoteMcpAuth = Readonly<z.infer<typeof remoteMcpAuthSchema>>;
export type RemoteMcpCachedTool = Readonly<z.infer<typeof remoteMcpCachedToolSchema>>;
export type RemoteMcpServer = Readonly<
  z.infer<typeof remoteMcpServerRecordSchema> & {
    readonly cachedTools: readonly RemoteMcpCachedTool[];
  }
>;

export interface RemoteMcpStore {
  readonly servers: readonly RemoteMcpServer[];
}
