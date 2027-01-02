import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { z } from 'zod';

const nonEmptyStringSchema = z.string().min(1);

const omitUndefined = <Value extends object>(value: Value): Value => {
  const result: Value = { ...value };
  for (const [key, entry] of Object.entries(result)) {
    if (entry === undefined) {
      Reflect.deleteProperty(result, key);
    }
  }
  return result;
};

// SDK OAuthClientInformation: client_id is required; other fields are optional.
export const oauthClientInformationSchema: z.ZodType<OAuthClientInformationMixed> = z
  .object({
    client_id: nonEmptyStringSchema,
    client_id_issued_at: z.number().optional(),
    client_secret: nonEmptyStringSchema.optional(),
    client_secret_expires_at: z.number().optional(),
  })
  .loose();
// SDK OAuthTokens: access_token and token_type are required.
export const oauthTokensSchema: z.ZodType<OAuthTokens> = z
  .object({
    access_token: nonEmptyStringSchema,
    expires_in: z.number().optional(),
    id_token: nonEmptyStringSchema.optional(),
    refresh_token: nonEmptyStringSchema.optional(),
    scope: nonEmptyStringSchema.optional(),
    token_type: nonEmptyStringSchema,
  })
  .loose();
export const oauthStateSchema = z
  .object({
    clientInformation: oauthClientInformationSchema.optional(),
    codeVerifier: nonEmptyStringSchema.optional(),
    tokens: oauthTokensSchema.optional(),
  })
  .strip()
  .transform(value => omitUndefined(value));
export const authSchema = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('none') }).strip(),
    z.object({ token: nonEmptyStringSchema.optional(), type: z.literal('bearer') }).strip(),
    z
      .object({
        headerName: nonEmptyStringSchema,
        headerValue: nonEmptyStringSchema.optional(),
        type: z.literal('header'),
      })
      .strip(),
    z
      .object({
        oauth: z.unknown().optional(),
        type: z.literal('oauth'),
      })
      .strip(),
  ])
  .transform(value => {
    if (value.type === 'oauth') {
      /*
       * Malformed persisted OAuth state degrades to "no oauth state" rather than
       * dropping the whole server, matching the normalize-drops-bad-entries behavior.
       */
      const parsedOauth = oauthStateSchema.safeParse(value.oauth);
      return parsedOauth.success
        ? { oauth: parsedOauth.data, type: value.type }
        : { type: value.type };
    }
    return omitUndefined(value);
  });
export const cachedToolSchema = z
  .object({
    description: z.string().optional(),
    inputSchema: z.record(z.string(), z.unknown()),
    name: nonEmptyStringSchema,
  })
  .strip()
  .transform(value => omitUndefined(value));
export const statusSchema = z.enum(['connected', 'needs_auth', 'unavailable', 'untested']);
const serverBaseShape = {
  allowInSafeMode: z.boolean(),
  auth: authSchema,
  displayName: nonEmptyStringSchema,
  enabled: z.boolean(),
  id: nonEmptyStringSchema,
  lastConnectedAt: nonEmptyStringSchema.optional(),
  lastError: nonEmptyStringSchema.optional(),
  slug: nonEmptyStringSchema,
  status: statusSchema,
  url: nonEmptyStringSchema,
};
export const serverRecordSchema = z
  .object(serverBaseShape)
  .strip()
  .transform(value => omitUndefined(value));
/*
 * Legacy blobs and OAuth-only updates preserve inline cached tools without validating
 * them, so a sign-in write can never drop tools before the next full-store migration.
 */
export const legacyServerSchema = z
  .object({ ...serverBaseShape, cachedTools: z.unknown().optional() })
  .strip()
  .transform(value => omitUndefined(value));
export const remoteMcpServerSchema = z
  .object({ ...serverBaseShape, cachedTools: z.array(cachedToolSchema) })
  .strip()
  .transform(value => omitUndefined(value));
export const storeSchema = z.object({ servers: z.array(z.unknown()) }).strip();
export const toolsStoreSchema = z.object({ tools: z.record(z.string(), z.unknown()) }).strip();

export type RemoteMcpStatus = z.infer<typeof statusSchema>;

export type RemoteMcpOAuthState = Readonly<z.infer<typeof oauthStateSchema>>;

export type RemoteMcpAuth = Readonly<z.infer<typeof authSchema>>;

export type RemoteMcpCachedTool = Readonly<z.infer<typeof cachedToolSchema>>;

export type RemoteMcpServerRecord = Readonly<z.infer<typeof serverRecordSchema>>;

export type RemoteMcpLegacyServer = Readonly<z.infer<typeof legacyServerSchema>>;

export type RemoteMcpServer = Readonly<
  Omit<z.infer<typeof remoteMcpServerSchema>, 'cachedTools'>
> & {
  readonly cachedTools: readonly RemoteMcpCachedTool[];
};

export type RemoteMcpStore = Readonly<{
  servers: readonly RemoteMcpServer[];
}>;
