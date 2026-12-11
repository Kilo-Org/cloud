import {
  KILO_API_MCP_CALL_SCOPE,
  BotRuntimeClaimFields,
  isPersonalRuntimeControlScope,
  isValidBotRuntimeBinding,
  isValidRuntimeDelegationClaim,
  isValidSessionIngestRuntimeClaims,
  SessionIngestRootSessionIdSchema,
  UtsEnvironmentSchema,
  UtsProcedureTargetSchema,
  UtsWorkGrantTargetSchema,
} from '@kilocode/uts-contracts';
import { z } from 'zod';

/**
 * What a UTS signer accepts before it signs. The published access-token claim contract is phase 2's
 * `AccessTokenClaimsSchema` (`@kilocode/sts-contracts`, design 5.3 and 7), which this branch does
 * not carry; this check is the signer's own admission rule and is stricter than that contract on
 * purpose: one audience, one scope of that audience, no claim outside RFC 9068 and design 5.3, and
 * a lifetime no longer than the longest UTS token. Every claim set it accepts passes the contract.
 */

/** Design 5.7 header: `alg: EdDSA`, `typ: at+jwt`, and the signing key's `kid`. */
export const UTS_TOKEN_ALG = 'EdDSA';
export const UTS_TOKEN_TYPE = 'at+jwt';

/**
 * The longest lifetime any UTS-signed token has: the bench CI bot token, the bot token and the
 * sandbox fallback token live 1 hour (design 5.3). A retired key stays published until this plus 10
 * minutes after it stopped signing, so the signer refuses any claim set that would outlive it.
 */
export const UTS_MAX_TOKEN_LIFETIME_SECONDS = 60 * 60;

/** RFC 8693 `act`: one entry per delegation hop, the outermost entry is the current actor. */
type Actor = { sub: string; client_id?: string; act?: Actor };
const ActorSchema: z.ZodType<Actor> = z.strictObject({
  sub: z.string().min(1),
  client_id: z.string().min(1).optional(),
  get act() {
    return ActorSchema.optional();
  },
});

const NumericDateSchema = z.number().int().positive();

/** A service that accepts tokens, as phase 2 spells it: one audience per token, never a list. */
const AudienceSchema = z.string().regex(/^[a-z0-9-]+$/);

/** One permission on one service: `<audience>:<permission>`, such as `gateway:models.read`. */
const ScopeSchema = z.string().regex(/^[a-z0-9-]+:[a-z0-9_.-]+$/);

export const SignableClaimsSchema = z
  .strictObject({
    iss: z.url(),
    exp: NumericDateSchema,
    aud: AudienceSchema,
    sub: z.string().min(1),
    client_id: z.string().min(1),
    iat: NumericDateSchema,
    jti: z.string().min(1),
    scope: ScopeSchema,
    nbf: NumericDateSchema.optional(),
    org: z.string().min(1).optional(),
    /** The WorkOS organization an SSO sign-in proved, while UTS_EMIT_SSO_ORG_CLAIM is on. */
    sso_org: z.string().min(1).max(255).optional(),
    act: ActorSchema.optional(),
    req: z.string().min(1).optional(),
    sid: z.string().min(1).optional(),
    /** Home-widget provenance: the grant's deadline and immutable creation time. */
    grant_exp: NumericDateSchema.optional(),
    grant_rev: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    cloud_session: z.string().min(1).max(255).optional(),
    decision_binding: z
      .strictObject({
        action: z.enum(['secret_crud_approve', 'secret_crud_reject']),
        request_id: z.uuid(),
        nonce: z.string().min(32).max(128),
      })
      .optional(),
    auth_time: NumericDateSchema.optional(),
    amr: z.array(z.string().min(1)).min(1).optional(),
    env: UtsEnvironmentSchema,
    /** Design 5.3: `true` on a bot token, absent on every other token. */
    bot_user: z.literal(true).optional(),
    sandbox_grant: z.literal(true).optional(),
    /** The root session of a runtime Session Ingest token, and of no other token. */
    root_session_id: SessionIngestRootSessionIdSchema.optional(),
    workflow_grant: z.literal(true).optional(),
    workflow_root: z.uuid().optional(),
    workflow_source: z.uuid().optional(),
    automation_runtime: z.literal(true).optional(),
    target: UtsWorkGrantTargetSchema.optional(),
    dlg: z.uuid().optional(),
    ...BotRuntimeClaimFields,
  })
  .refine(claims => claims.scope.startsWith(`${claims.aud}:`), 'scope must belong to the audience')
  .refine(
    claims => isPersonalRuntimeControlScope(claims.scope) === (claims.cloud_session !== undefined),
    'personal runtime controls must name a Cloud Agent session'
  )
  .refine(
    claims =>
      (claims.scope === 'sts:secret-crud.approve') === (claims.decision_binding !== undefined),
    'a decision binding belongs exactly to the secret-crud approve scope'
  )
  .refine(claims => claims.exp > claims.iat, 'exp must be after iat')
  .refine(isValidSessionIngestRuntimeClaims, 'malformed runtime Session Ingest token')
  .refine(
    claims =>
      claims.target === undefined ||
      (claims.scope === KILO_API_MCP_CALL_SCOPE &&
        claims.workflow_grant === undefined &&
        UtsProcedureTargetSchema.safeParse(claims.target).success &&
        claims.act !== undefined &&
        claims.act.act === undefined &&
        claims.act.sub === claims.req &&
        claims.exp - claims.iat <= 300) ||
      (claims.workflow_grant === true &&
        claims.sid !== undefined &&
        claims.act !== undefined &&
        claims.act.act === undefined &&
        claims.act.sub === claims.req &&
        claims.exp - claims.iat <= 300),
    'a bound target requires a short-lived work grant or MCP call and a single requesting actor'
  )
  .refine(
    claims =>
      claims.workflow_root === undefined ||
      (claims.target !== undefined && claims.sid !== claims.workflow_root),
    'a workflow root must accompany a distinct bound child'
  )
  .refine(claims => {
    if (claims.automation_runtime !== true) return claims.workflow_source === undefined;
    return (
      claims.client_id === 'kilo-web' &&
      claims.aud === 'kilo-gateway' &&
      claims.scope === 'kilo-gateway:inference' &&
      claims.act?.sub === 'cloud-agent-next' &&
      claims.req === 'cloud-agent-next' &&
      claims.workflow_grant === true &&
      claims.workflow_root !== undefined &&
      claims.sid !== undefined &&
      claims.target === `workspace_${claims.sid}` &&
      claims.workflow_source !== claims.workflow_root &&
      claims.workflow_source !== claims.sid &&
      claims.bot_purpose === undefined &&
      claims.bot_provider === undefined &&
      (claims.bot_user === undefined ||
        (claims.workflow_source === undefined &&
          claims.org !== undefined &&
          claims.sub === `bot-webhook-${claims.org}`))
    );
  }, 'an automation lease requires one bound workspace and requesting worker')
  .refine(isValidBotRuntimeBinding, 'bot runtime claims must identify one bound inference lease')
  .refine(
    isValidRuntimeDelegationClaim,
    'a delegation id belongs to a personal runtime lease token'
  )
  .refine(
    claims => claims.exp - claims.iat <= UTS_MAX_TOKEN_LIFETIME_SECONDS,
    'lifetime over the UTS maximum'
  );
export type SignableClaims = z.infer<typeof SignableClaimsSchema>;
