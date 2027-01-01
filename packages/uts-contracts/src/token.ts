import {
  ACCESS_TOKEN_TYPE,
  DpopConfirmationSchema,
  InternalReadProxyMintDecisionBindingSchema,
  NumericDateSchema as StsNumericDateSchema,
  SecretCrudDecisionBindingSchema,
  StrictActorSchema,
} from '@kilocode/sts-contracts';
import {
  INTERNAL_READ_PROXY_MINT_ACTION,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  KILO_GATEWAY_AUDIENCE,
  SECRET_CRUD_APPROVAL_ACTIONS,
  SECRET_CRUD_EXECUTE_WRITE_ACTION,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
  STS_UTS_RECOVERY_CLEAR,
  UTS_SCOPE_PATTERN,
  UTS_SERVICE_NAME_PATTERN,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { UtsAuthorizationDetailsSchema } from './authorization-details';
import { KILO_GATEWAY_INFERENCE_SCOPE } from './gateway-scopes';
import { UtsEnvironmentSchema } from './environment';
import {
  BotRuntimeClaimFields,
  isValidBotRuntimeBinding,
  UtsWorkGrantTargetSchema,
} from './work-grants';
import {
  isValidSessionIngestRuntimeClaims,
  SessionIngestRootSessionIdSchema,
} from './session-ingest-runtime';
import { UTS_KEYS_REVOKE_KID_SCOPE } from './key-revocation';
import { UtsSignerKidSchema } from './jwks';

/** Design 5.3: a UTS access token lives 10 minutes. */
export const UTS_ACCESS_TOKEN_LIFETIME_SECONDS = 600;

/** The shortest lifetime a bot-token policy or mint may set. */
export const UTS_BOT_TOKEN_MIN_LIFETIME_SECONDS = 60;

/** A bot token lives at most 1 hour; each policy sets its own lifetime up to it. */
export const UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS = 3600;

/** The one lifetime contract shared by bot-token policies and store mint validation. */
export const UtsBotTokenLifetimeSchema = z
  .number()
  .int()
  .min(UTS_BOT_TOKEN_MIN_LIFETIME_SECONDS)
  .max(UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS);

/** Design 5.3: one token call mints up to 8 access tokens, each with one audience and one scope. */
export const UTS_MAX_TOKENS_PER_CALL = 8;

/** The JWS `typ` of every UTS access token (RFC 9068, section 2.1). */
export const UTS_ACCESS_TOKEN_TYPE = ACCESS_TOKEN_TYPE;

/** Prefix of a first-party refresh grant (design 5.3), fixed so secret scanners can find one. */
export const UTS_REFRESH_TOKEN_PREFIX = 'kilo_rt_';

/** Canonical unpadded encodings of the 16-byte grant ID and 32-byte secret. */
export const FirstPartyRefreshTokenSchema = z
  .string()
  .length(UTS_REFRESH_TOKEN_PREFIX.length + 65)
  .regex(
    new RegExp(
      `^${UTS_REFRESH_TOKEN_PREFIX}[A-Za-z0-9_-]{21}[AQgw][A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`,
      'u'
    )
  );

export { UTS_SCOPE_PATTERN, UTS_SERVICE_NAME_PATTERN };

/** A service that accepts tokens, such as `gateway`: the one value of a token's `aud`. */
export const UtsAudienceSchema = z.string().regex(UTS_SERVICE_NAME_PATTERN);

/** One permission on one service, `<audience>:<permission>`, such as `gateway:models.read`. */
export const UtsScopeSchema = z.string().regex(UTS_SCOPE_PATTERN);

/** Longest procedure target the exchange accepts: far above the longest catalog path. */
export const UTS_PROCEDURE_TARGET_MAX_LENGTH = 200;

/**
 * One exact catalog procedure path: two or more dotted camelCase segments, such as
 * `activeSessions.createWebTicket`. Only the shape is checked here; the receiver matches the
 * value against its own router.
 */
export const UtsProcedureTargetSchema = z
  .string()
  .min(3)
  .max(UTS_PROCEDURE_TARGET_MAX_LENGTH)
  .regex(/^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)+$/u);

/** The audience a scope belongs to: the part before the first colon. */
export function audienceOfScope(scope: string): string {
  return scope.slice(0, scope.indexOf(':'));
}

/** UTS numeric dates are whole positive seconds, tighter than the shared non-negative date. */
const NumericDateSchema = StsNumericDateSchema.positive();

/** The claims `isValidRuntimeDelegationClaim` reads. */
type RuntimeDelegationClaims = {
  aud: string;
  scope: string;
  act?: { sub: string } | undefined;
  req?: string | undefined;
  workflow_root?: string | undefined;
  dlg?: string | undefined;
};

/**
 * `dlg` names the personal Cloud Agent runtime delegation (lease) a gateway inference token was
 * minted from, so the feed's `runtime_lease` entry for that lease refuses the token. Only a
 * renewable personal delegation carries it: never a bot runtime or workflow lease (`workflow_root`)
 * or a token with a requesting worker (`req`).
 */
export function isValidRuntimeDelegationClaim(claims: RuntimeDelegationClaims): boolean {
  return (
    claims.dlg === undefined ||
    (claims.act?.sub === 'cloud-agent-next' &&
      claims.aud === KILO_GATEWAY_AUDIENCE &&
      claims.scope === KILO_GATEWAY_INFERENCE_SCOPE &&
      claims.req === undefined &&
      claims.workflow_root === undefined)
  );
}

/**
 * The claims of a UTS access token, exactly (design 5.3, RFC 9068): `iss exp aud sub client_id iat
 * jti scope org sso_org act req sid grant_exp grant_rev cloud_session decision_binding auth_time
 * amr acr cnf env bot_user sandbox_grant root_session_id workflow_grant workflow_root
 * workflow_source automation_runtime target dlg authorization_details bot_purpose bot_provider`,
 * one audience and one scope of that audience. `org` names the one bound organization; `sso_org`
 * names the WorkOS organization an SSO sign-in proved when UTS emits it; `act` appears only on a
 * delegated token (RFC 8693), and `req` on a delegated token, work-grant, or workload-minted
 * bot/sandbox token; `target` names a short-lived work-grant/bot-runtime target or a delegated
 * `kilo-api:mcp.call` token's one exact procedure path; `sid`, `auth_time` and `amr` appear on
 * every token minted from a grant, and `acr` (`acr.ts`) beside them while UTS emits it;
 * `grant_exp` and `grant_rev` name a widget grant's deadline and immutable revision, and
 * `cloud_session` names a personal runtime control's Cloud Agent session; `decision_binding`
 * carries an STS secret-CRUD approval decision, an STS secret-CRUD blind write bound to its exact
 * request id and secret-value SHA-256 digest, a credential-recovery clear, a signing-key removal
 * bound to its exact kid, or an internal-read-proxy mint bound to its exact service, TTL days, and
 * canonical parameter digest; `cnf` carries the optional RFC 9449 section 6.1 DPoP key thumbprint
 * (`cnf.jkt`) when sender-constrained; `bot_user` is
 * `true` on bot-token policy tokens and on org-bot webhook work-grant/automation runtime tokens
 * and absent otherwise; `sandbox_grant` marks a sandbox-grant destination token;
 * `root_session_id` appears exactly on a runtime Session Ingest token
 * (`session-ingest-runtime.ts`); `workflow_grant`, `workflow_root`, `workflow_source` and
 * `automation_runtime` describe work grants and bot/automation runtime leases; `dlg` names a
 * personal runtime delegation; `bot_purpose` and `bot_provider` name a bot runtime's purpose and
 * provider (`BotRuntimeClaimFields`); `authorization_details` appears only on a token of a
 * third-party grant authorized with RFC 9396 details.
 *
 * `@kilocode/sts-contracts` already exports the shared loose `AccessTokenClaimsSchema`; UTS defines
 * this stricter profile here. The signer's `SignableClaimsSchema` applies additional admission
 * refinements (lifetime, target and runtime-lease bindings), so not every claim set this schema
 * accepts is signable.
 */
const UtsAccessTokenClaimShape = {
  iss: z.url(),
  exp: NumericDateSchema,
  aud: UtsAudienceSchema,
  sub: z.string().min(1).max(255),
  client_id: z.string().min(1).max(2048),
  iat: NumericDateSchema,
  jti: z.uuid(),
  scope: UtsScopeSchema,
  org: z.uuid().optional(),
  /**
   * The WorkOS organization an SSO sign-in proved. A verifier passes it to the
   * interactive-organization admission checks, which match it against the credential's `org`
   * authority.
   */
  sso_org: z.string().min(1).max(255).optional(),
  act: StrictActorSchema.optional(),
  req: z.string().min(1).optional(),
  sid: z.uuid().optional(),
  /** The widget grant's deadline and immutable revision (see `accessTokenClaims`). */
  grant_exp: NumericDateSchema.optional(),
  grant_rev: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  cloud_session: z.string().min(1).max(255).optional(),
  /**
   * The signed approval-decision binding: an STS secret-CRUD decision, only on an
   * approve-scope token; an STS secret-CRUD blind write, only on a `sts:secret-crud` token
   * and bound to that write's exact request id and secret-value SHA-256 digest; one
   * credential-recovery clear, only on a `uts:recovery.clear` token and bound to that clear's
   * exact subject and operation id; one signing-key removal, only on a `uts:keys.revoke-kid`
   * token and bound to that removal's exact kid; or one internal-read-proxy mint, only on an
   * `internal-read-proxy:staff.manage` token and bound to that mint's exact service, TTL days,
   * and canonical parameter digest.
   */
  decision_binding: z
    .discriminatedUnion('action', [
      ...SecretCrudDecisionBindingSchema.options,
      z.strictObject({
        action: z.literal('recovery_clear'),
        subject: z.string().min(1),
        operation_id: z.string().min(1),
      }),
      z.strictObject({
        action: z.literal('revoke_kid'),
        kid: UtsSignerKidSchema,
      }),
      InternalReadProxyMintDecisionBindingSchema,
    ])
    .optional(),
  auth_time: NumericDateSchema.optional(),
  amr: z.array(z.string().min(1)).min(1).max(8).optional(),
  /**
   * RFC 9068 section 2.2.1: the level the sign-in reached (`acrOfAmr`), on every token minted
   * from a sign-in. Any reference is accepted, so a later level never breaks an
   * older verifier; a resource reads it with `UtsAcrSchema`, compares it with `acrSatisfies`, and
   * answers a lower or unknown one with the RFC 9470 challenge.
   */
  acr: z.string().min(1).max(255).optional(),
  /** RFC 9449 section 6.1 sender-constrained DPoP key thumbprint (`cnf.jkt`). */
  cnf: DpopConfirmationSchema.optional(),
  env: UtsEnvironmentSchema,
  bot_user: z.literal(true).optional(),
  sandbox_grant: z.literal(true).optional(),
  root_session_id: SessionIngestRootSessionIdSchema.optional(),
  workflow_grant: z.literal(true).optional(),
  workflow_root: z.uuid().optional(),
  workflow_source: z.uuid().optional(),
  automation_runtime: z.literal(true).optional(),
  target: UtsWorkGrantTargetSchema.optional(),
  /** The personal runtime delegation the token came from (`isValidRuntimeDelegationClaim`). */
  dlg: z.uuid().optional(),
  /**
   * RFC 9396 section 9.1: the authorization details the user approved for a third-party grant,
   * on every token minted from it; absent on every grant authorized by scope alone.
   */
  authorization_details: UtsAuthorizationDetailsSchema.optional(),
  ...BotRuntimeClaimFields,
};

function withUtsAccessTokenRefinements<T extends z.ZodObject<typeof UtsAccessTokenClaimShape>>(
  schema: T
) {
  return schema
    .refine(
      claims => audienceOfScope(claims.scope) === claims.aud,
      'scope must belong to the audience'
    )
    .refine(
      claims =>
        claims.workflow_root === undefined ||
        (claims.workflow_grant === true &&
          claims.sid !== undefined &&
          claims.sid !== claims.workflow_root),
      'a workflow root must accompany a distinct child SID'
    )
    .refine(
      claims =>
        claims.workflow_source === undefined ||
        (claims.workflow_root !== undefined &&
          claims.workflow_source !== claims.workflow_root &&
          claims.workflow_source !== claims.sid &&
          claims.aud === KILO_GATEWAY_AUDIENCE &&
          claims.scope === KILO_GATEWAY_INFERENCE_SCOPE &&
          claims.act?.sub === 'cloud-agent-next' &&
          claims.req === 'cloud-agent-next'),
      'a runtime lease names a distinct source and root'
    )
    .refine(isValidBotRuntimeBinding, 'bot runtime claims must identify one bound inference lease')
    .refine(claims => claims.exp > claims.iat, 'exp must be after iat')
    .refine(isValidSessionIngestRuntimeClaims, 'malformed runtime Session Ingest token')
    .refine(claims => {
      const binding = claims.decision_binding;
      if (claims.scope === STS_SECRET_CRUD_APPROVE.scope) {
        return (
          binding !== undefined &&
          SECRET_CRUD_APPROVAL_ACTIONS.some(action => action === binding.action)
        );
      }
      if (claims.scope === STS_SECRET_CRUD.scope) {
        return binding === undefined || binding.action === SECRET_CRUD_EXECUTE_WRITE_ACTION;
      }
      if (claims.scope === STS_UTS_RECOVERY_CLEAR.scope) {
        return binding !== undefined && binding.action === 'recovery_clear';
      }
      if (claims.scope === UTS_KEYS_REVOKE_KID_SCOPE) {
        return binding !== undefined && binding.action === 'revoke_kid';
      }
      if (claims.scope === INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE) {
        return binding === undefined || binding.action === INTERNAL_READ_PROXY_MINT_ACTION;
      }
      return binding === undefined;
    }, 'a decision binding belongs exactly to its own decision scope')
    .refine(
      isValidRuntimeDelegationClaim,
      'a delegation id belongs to a personal runtime lease token'
    );
}

export const UtsAccessTokenClaimsSchema = withUtsAccessTokenRefinements(
  z.strictObject(UtsAccessTokenClaimShape)
);
export type UtsAccessTokenClaims = z.infer<typeof UtsAccessTokenClaimsSchema>;

/** The signed approval-decision binding a token can carry (`decision_binding`). */
export type UtsDecisionBinding = NonNullable<UtsAccessTokenClaims['decision_binding']>;

/**
 * Forward-compatible client decoder for UTS access tokens (mobile, browser extension). Enforces
 * every typed claim and cross-field invariant while allowing unknown future claims (such as
 * `sso_org` or later issuer additions) so shipping a new claim on UTS does not break older client
 * builds during rollout. Server-side minting and signing keep strict `UtsAccessTokenClaimsSchema`.
 */
export const UtsClientAccessTokenClaimsSchema = withUtsAccessTokenRefinements(
  z.looseObject(UtsAccessTokenClaimShape)
);
/**
 * The claims that mark a non-interactive grant. A delegated, bot, CI, benchmark, workflow,
 * sandbox or automation token carries at least one of them; an interactive user token carries
 * none.
 */
type InteractiveGrantClaims = {
  act?: unknown;
  req?: unknown;
  bot_user?: unknown;
  workflow_grant?: unknown;
  sandbox_grant?: unknown;
  automation_runtime?: unknown;
};

/**
 * Whether a verified UTS access token is an interactive user grant: any direct interactive user
 * session or client (browser, CLI, mobile, extension, or consent-based user token), with no
 * delegation hop, workload request, bot identity, workflow, sandbox or automation runtime. Only
 * these tokens answer to the organization's live SSO policy; every workload token keeps its own
 * grant-based admission.
 */
export function isInteractiveUserUtsGrant(claims: InteractiveGrantClaims): boolean {
  return (
    claims.act === undefined &&
    claims.req === undefined &&
    claims.bot_user === undefined &&
    claims.workflow_grant === undefined &&
    claims.sandbox_grant === undefined &&
    claims.automation_runtime === undefined
  );
}

/** Whether an `amr` claim records the SSO sign-in an SSO-required organization demands. */
export function amrSatisfiesSso(amr: readonly string[] | undefined): boolean {
  return amr?.includes('sso') === true;
}

/**
 * Token sources minted by a service or automation workflow rather than an interactive user
 * client. A legacy credential that names one of these carries its own admission and does not
 * follow the organization's live SSO policy.
 */
export const NON_INTERACTIVE_LEGACY_TOKEN_SOURCES: ReadonlySet<string> = new Set([
  'cloud-agent',
  'webhook-trigger',
  'code-review',
  'security-agent',
  'kilo-bot',
  'mcp-catalog',
  'internal-bot',
  'discord-bot',
]);

/** Normalized fields from a verified legacy Kilo credential used to classify its origin. */
export type LegacyCredentialClassificationInput = {
  deletionAudience?: boolean;
  botId?: unknown;
  cloudAgentAuthority?: unknown;
  internalApiUse?: unknown;
  tokenPurpose?: string;
  runtimeAdmissionSource?: 'user' | 'automation';
  tokenSource?: string;
};

/**
 * Whether a verified legacy Kilo credential represents an interactive user rather than a
 * service, automation or delegated workload. Only those credentials follow the organization's
 * live SSO policy; every other credential carries its own admission.
 */
export function isInteractiveLegacyCredential(input: LegacyCredentialClassificationInput): boolean {
  if (input.deletionAudience) return false;
  if (input.botId !== undefined || input.cloudAgentAuthority !== undefined) return false;
  if (input.internalApiUse === true) return false;
  if (input.tokenPurpose !== undefined) {
    return input.tokenPurpose === 'human-api' || input.tokenPurpose === 'device-access';
  }
  if (input.runtimeAdmissionSource === 'automation') return false;
  if (input.runtimeAdmissionSource === 'user') return true;
  if (input.tokenSource !== undefined) {
    return !NON_INTERACTIVE_LEGACY_TOKEN_SOURCES.has(input.tokenSource);
  }
  return true;
}
