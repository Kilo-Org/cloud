import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { z } from 'zod';

const nonEmptyStringSchema = z.string().min(1);
export const remoteMcpStatusSchema = z.enum(['connected', 'needs_auth', 'unavailable', 'untested']);

// SDK OAuthClientInformation requires client_id; other fields are optional.
const oauthClientInformationShapeSchema = z
  .object({
    client_id: nonEmptyStringSchema,
    client_id_issued_at: z.number().optional(),
    client_secret: nonEmptyStringSchema.optional(),
    client_secret_expires_at: z.number().optional(),
  })
  .loose();
export const remoteMcpOAuthClientInformationSchema = z.custom<OAuthClientInformationMixed>(
  value => oauthClientInformationShapeSchema.safeParse(value).success
);
// SDK OAuthTokens require access_token and token_type.
const oauthTokensShapeSchema = z
  .object({
    access_token: nonEmptyStringSchema,
    expires_in: z.number().optional(),
    id_token: nonEmptyStringSchema.optional(),
    refresh_token: nonEmptyStringSchema.optional(),
    scope: nonEmptyStringSchema.optional(),
    token_type: nonEmptyStringSchema,
  })
  .loose();
export const remoteMcpOAuthTokensSchema = z.custom<OAuthTokens>(
  value => oauthTokensShapeSchema.safeParse(value).success
);
export const remoteMcpOAuthStateSchema = z
  .object({
    clientInformation: remoteMcpOAuthClientInformationSchema.optional(),
    codeVerifier: nonEmptyStringSchema.optional(),
    tokens: remoteMcpOAuthTokensSchema.optional(),
  })
  .strip();
const oauthStateInputSchema = z
  .unknown()
  .transform((value): z.infer<typeof remoteMcpOAuthStateSchema> | undefined => {
    const parsed = remoteMcpOAuthStateSchema.safeParse(value);
    return value === undefined || !parsed.success ? undefined : parsed.data;
  })
  .optional();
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
  z.object({ oauth: oauthStateInputSchema, type: z.literal('oauth') }).strip(),
]);
export const remoteMcpCachedToolSchema = z
  .object({
    description: z.string().optional(),
    inputSchema: z.record(z.string(), z.unknown()),
    name: nonEmptyStringSchema,
  })
  .strip();
const serverBaseShape = {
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

export const remoteMcpServerRecordSchema = z.object(serverBaseShape).strip();
export const remoteMcpServerSchema = z
  .object({ ...serverBaseShape, cachedTools: z.array(remoteMcpCachedToolSchema) })
  .strip();
/* Legacy blobs preserve inline cached tools unvalidated until the next full-store migration. */
export const remoteMcpLegacyServerSchema = z
  .object({ ...serverBaseShape, cachedTools: z.unknown().optional() })
  .strip();
export const remoteMcpStoreSchema = z.object({ servers: z.array(remoteMcpServerSchema) }).strip();
export const remoteMcpRawStoreSchema = z.object({ servers: z.array(z.unknown()) }).strip();
export const remoteMcpToolsStoreSchema = z
  .object({ tools: z.record(z.string(), z.unknown()) })
  .strip();

type ReadonlyContract<Value> = Value extends object
  ? {
      readonly [Key in keyof Value]: Value[Key] extends readonly (infer Element)[]
        ? readonly ReadonlyContract<Element>[]
        : Value[Key];
    }
  : Value;

export type RemoteMcpStatus = z.infer<typeof remoteMcpStatusSchema>;
export type RemoteMcpOAuthState = ReadonlyContract<z.infer<typeof remoteMcpOAuthStateSchema>>;
export type RemoteMcpAuth = ReadonlyContract<z.infer<typeof remoteMcpAuthSchema>>;
export type RemoteMcpCachedTool = ReadonlyContract<z.infer<typeof remoteMcpCachedToolSchema>>;
export type RemoteMcpServer = ReadonlyContract<z.infer<typeof remoteMcpServerSchema>>;
export type RemoteMcpStore = ReadonlyContract<z.infer<typeof remoteMcpStoreSchema>>;
