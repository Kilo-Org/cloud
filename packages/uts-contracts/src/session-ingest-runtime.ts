import { z } from 'zod';

/**
 * The runtime Session Ingest token: what a non-browser runtime writer (a Cloud Agent sandbox, a
 * bot or automation session, a runtime delegation) presents to Session Ingest to write one root
 * session's transcript. It is separate from `session-ingest:sessions.write`, which a person's own
 * CLI or browser grant carries.
 *
 * Request: `POST <issuer>/internal/session-ingest/runtime-tokens` with `Authorization: Bearer <STS
 * token>` for audience `uts` and scope `uts:session-ingest.runtime-mint` of the workload
 * `cloud-agent-next`, and a JSON body that names the parent lease, the root session and the
 * organization (null for a personal session). UTS mints only while that parent lease is live and
 * bound to exactly this root session, organization and workload.
 *
 * The token: `aud` `session-ingest`, `scope` `session-ingest:runtime.write`, `sub` the account
 * that owns and pays for the session, `org` its organization when there is one, `client_id`,
 * `req` and the one `act.sub` the workload, `sid` the parent lease id (revoking that id on the
 * feed revokes the token), `root_session_id` the root session, and a lifetime of at most 5
 * minutes that never outlives the parent lease. Session Ingest accepts it only for that root
 * session's registration, ingest, title and export.
 */

export const SESSION_INGEST_RUNTIME_TOKEN_PATH = '/internal/session-ingest/runtime-tokens';

/** The STS scope (audience `uts`) of the caller's service token. */
export const SESSION_INGEST_RUNTIME_MINT_STS_SCOPE = 'uts:session-ingest.runtime-mint';

/** The one workload that holds runtime leases and mints from them. */
export const SESSION_INGEST_RUNTIME_ACTOR = 'cloud-agent-next';

export const SESSION_INGEST_RUNTIME_WRITE_SCOPE = 'session-ingest:runtime.write';

export const SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS = 300;

/**
 * The kinds of parent lease a runtime token can come from: a Cloud Agent worktree runtime grant,
 * a bot or automation runtime lease, a runtime delegation.
 */
export const SESSION_INGEST_RUNTIME_PARENT_KINDS = [
  'worktree_runtime',
  'bot_lease',
  'runtime_delegation',
] as const;

/** A canonical Kilo session id: `ses_` and 26 letters or digits. */
export const SessionIngestRootSessionIdSchema = z.string().regex(/^ses_[A-Za-z0-9]{26}$/);

const LowercaseUuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

export const SessionIngestRuntimeTokenRequestSchema = z.strictObject({
  parent_id: LowercaseUuidSchema,
  root_session_id: SessionIngestRootSessionIdSchema,
  org_id: LowercaseUuidSchema.nullable(),
});
export type SessionIngestRuntimeTokenRequest = z.infer<
  typeof SessionIngestRuntimeTokenRequestSchema
>;

/** The success answer. `expires_in` is the token's whole lifetime in seconds. */
export const SessionIngestRuntimeTokenResponseSchema = z.strictObject({
  access_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive().max(SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS),
  scope: z.literal(SESSION_INGEST_RUNTIME_WRITE_SCOPE),
});
export type SessionIngestRuntimeTokenResponse = z.infer<
  typeof SessionIngestRuntimeTokenResponseSchema
>;

type RuntimeClaims = {
  aud: string;
  scope: string;
  iat: number;
  exp: number;
  client_id: string;
  req?: string | undefined;
  sid?: string | undefined;
  act?: { sub: string; act?: unknown } | undefined;
  root_session_id?: string | undefined;
  bot_user?: true | undefined;
};

/**
 * Whether a claim set is a well-formed runtime Session Ingest token, or no runtime token at all:
 * the scope and `root_session_id` appear together, and with them one workload hop, a parent `sid`
 * and the short lifetime.
 */
export function isValidSessionIngestRuntimeClaims(claims: RuntimeClaims): boolean {
  const runtime = claims.scope === SESSION_INGEST_RUNTIME_WRITE_SCOPE;
  if (runtime !== (claims.root_session_id !== undefined)) return false;
  if (!runtime) return true;
  return (
    claims.aud === 'session-ingest' &&
    claims.client_id === SESSION_INGEST_RUNTIME_ACTOR &&
    claims.req === SESSION_INGEST_RUNTIME_ACTOR &&
    claims.act?.sub === SESSION_INGEST_RUNTIME_ACTOR &&
    claims.act.act === undefined &&
    claims.sid !== undefined &&
    claims.bot_user === undefined &&
    claims.exp - claims.iat <= SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS
  );
}
