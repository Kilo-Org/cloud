import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { KILO_TOKEN_VERSION, kiloTokenPayload } from '@kilocode/worker-utils/kilo-token';
import { isKiloResourceAudienceAllowed } from '@kilocode/worker-utils/kilo-token-policy';
import { CloudAgentNextRuntimeAuthorizationClaimSchema } from '@kilocode/worker-utils/runtime-proxy-attestation';
import {
  isCloudAgentAuthorityHttpPathAllowed,
  validateCloudAgentAuthorityClaims,
  type CloudAgentAuthority,
} from '@kilocode/worker-utils/cloud-agent-authority';
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  markStsSecretReadFailure,
  stsSecretReadFailureReason,
} from '@kilocode/web-shared/lib/sts-secret-read-failure';

const jwtSigningAlgorithm = 'HS256';

/**
 * The bearer a Kilo client sends when nobody is signed in.
 *
 * The clients set `apiKey: "anonymous"` rather than omitting the header
 * (`ANONYMOUS_API_KEY` in `packages/kilo-gateway/src/api/constants.ts` of the
 * kilocode repository), so the header arrives present and its value is not a
 * token. It means "no credential", not "a credential that failed", and must be
 * treated as the former. Delete this constant once no released client sends it.
 */
const ANONYMOUS_BEARER_SENTINEL = 'anonymous';

export async function readNextAuthSecret(): Promise<string> {
  const secret = await readServerSecret('NEXTAUTH_SECRET').catch(async error => {
    // Keep the STS client out of the environment-only import graph, as in readServerSecret.
    const { SecretUnavailableError } = await import('@kilocode/secrets-client');
    const failure =
      error instanceof SecretUnavailableError
        ? new SecretUnavailableError(error.reason, {
            secretName: 'NEXTAUTH_SECRET',
            code: error.code,
            retryAfterSeconds: error.retryAfterSeconds,
          })
        : new Error('The Web token signer is not configured');
    // This error replaces the read's own, so record the reason it failed with: a caller that
    // answers the failure reads it back, and the message above still names no secret.
    markStsSecretReadFailure(failure, stsSecretReadFailureReason(error));
    throw failure;
  });
  if (!/\S/.test(secret)) throw new Error('The Web token signer is not configured');
  return secret;
}

/**
 * The signing secret for a dedicated HMAC use: the dedicated secret when one is provisioned,
 * else NEXTAUTH_SECRET. Only an absent dedicated value (a `missing` failure or a blank read)
 * keeps today's behavior, so the dedicated secret can be provisioned after this code ships with
 * no flag day. Any other read failure (denial, no grant, outage, transport) means the secret is
 * provisioned but unreadable: it propagates, because silently signing with NEXTAUTH_SECRET
 * would mask the failure and mint tokens the dedicated-secret verifiers refuse.
 */
export async function readDedicatedOrNextAuthSecret(dedicatedName: string): Promise<string> {
  let dedicated: string;
  try {
    dedicated = await readServerSecret(dedicatedName);
  } catch (error) {
    if (stsSecretReadFailureReason(error) !== 'missing') throw error;
    return readNextAuthSecret();
  }
  return /\S/.test(dedicated) ? dedicated : readNextAuthSecret();
}

export async function readKiloBearerSecret(bearer: string | null): Promise<string> {
  if (bearer === null || bearer === ANONYMOUS_BEARER_SENTINEL) return '';
  return readNextAuthSecret();
}

/**
 * The claims a verified Kilo bearer carries, taken from the shared payload
 * schema so the claim list has one source.
 *
 * `version` is widened to any number: the version refusal must stay reachable
 * for a token issued by an older version. The object is loose because
 * `validateCloudAgentAuthorityClaims` strict-parses the claim set and denies any
 * claim name it does not know.
 */
const kiloTokenClaims = z.looseObject({
  ...kiloTokenPayload.omit({ version: true }).shape,
  version: z.number(),
  /**
   * The audience stays unvalidated. `isKiloResourceAudienceAllowed` owns the
   * audience refusal and its tolerance for legacy, null, blank and array
   * audiences.
   */
  aud: z.unknown().optional(),
});

/** Claims an issued Kilo token carries; the schema is the single source. */
export type JWTTokenPayload = z.infer<typeof kiloTokenClaims>;

export type JWTTokenExtraPayload = Pick<
  JWTTokenPayload,
  | 'deviceAuthRequestCode'
  | 'deviceSessionId'
  | 'botId'
  | 'organizationId'
  | 'organizationRole'
  | 'internalApiUse'
  | 'isAdmin'
  | 'createdOnPlatform'
  | 'tokenSource'
  | 'orgMemberships'
>;

const compactJwsShape = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function tryJwtVerify(token: string, secret: string) {
  if (!compactJwsShape.test(token)) return null;
  try {
    const verified = jwt.verify(token, secret, {
      algorithms: [jwtSigningAlgorithm],
    });
    const parsed = kiloTokenClaims.safeParse(verified);
    if (!parsed.success) {
      warnExceptInTest('Token payload does not match the Kilo token schema:', parsed.error);
      return null;
    }
    return parsed.data;
  } catch (error) {
    warnExceptInTest(
      'Token verification failed:',
      error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    );
    return null;
  }
}

/**
 * The one refusal reason that may continue anonymously: the request presented no
 * credential at all.
 *
 * Every other reason means the caller presented a credential that could not be
 * accepted — `invalid_token`, `token_version_outdated`,
 * `runtime_attestation_required`, or a valid token sent to an endpoint it is not
 * scoped for (`audience_not_allowed`). Such a request must not be answered as an
 * anonymous caller. The caller believes it is authenticated, so downgrading it
 * silently drops the account, its organization, its BYOK keys and its credits,
 * and hides the broken credential from the client that sent it.
 */
const ANONYMOUS_FALL_THROUGH_REASON = 'missing_credentials';

/**
 * True when the request presented a credential that failed verification, rather
 * than presenting none.
 *
 * Fails closed. Only `missing_credentials` returns false, so a reason added to
 * `validateAuthorizationHeader` later — or a failure that carries no reason at
 * all — counts as a rejected credential.
 */
export function isRejectedCredentialReason(reason: string | undefined): boolean {
  return reason !== ANONYMOUS_FALL_THROUGH_REASON;
}

function hasBearerScheme(authHeader: string | null): authHeader is string {
  return !!authHeader && authHeader.toLowerCase().startsWith('bearer ');
}

/**
 * The token an `Authorization` header presents for verification, or null when it presents none:
 * no `Bearer ` scheme, or exactly the anonymous sentinel. `validateAuthorizationHeader` answers a
 * null `missing_credentials`. A padded sentinel such as `Bearer  anonymous` is a presented token.
 */
export function presentedBearerToken(authHeader: string | null): string | null {
  if (!hasBearerScheme(authHeader)) return null;
  const token = authHeader.substring(7);
  return token === ANONYMOUS_BEARER_SENTINEL ? null : token;
}

/** Logs a missing `Authorization` header or one without the `Bearer` scheme. */
export function warnIfNotBearerScheme(authHeader: string | null): void {
  if (!hasBearerScheme(authHeader)) warnExceptInTest('Authorization header missing or invalid');
}

type AuthorizationHeaderOptions = {
  secret?: string;
  expectedAudience?: string;
  runtimeProxyAttestationVerified?: boolean;
  // Derive from an actual Request URL or fixed route path, never a request header.
  requestPathname?: string;
};

export async function validateAuthorizationHeader(
  headers: Headers,
  options?: AuthorizationHeaderOptions
) {
  const authHeader = headers.get('authorization');
  const token = presentedBearerToken(authHeader);
  if (token === null) {
    warnIfNotBearerScheme(authHeader);
    return {
      error: 'Unauthorized - authentication required',
      reason: ANONYMOUS_FALL_THROUGH_REASON,
    };
  }

  const secret = options?.secret ?? (await readNextAuthSecret().catch(() => undefined));
  const payload = secret === undefined ? null : tryJwtVerify(token, secret);

  if (!payload) {
    const traceability_logging_id = crypto.randomUUID();
    warnExceptInTest(`Invalid token (${traceability_logging_id})`);
    return {
      error: `Invalid token (${traceability_logging_id})`,
      reason: 'invalid_token',
    };
  }

  const policyAudience = options?.expectedAudience ?? KILO_API_AUDIENCE;
  return admitVerifiedToken(payload, policyAudience, options);
}

/** Every check after the signature; the result is the caller's verdict. */
function admitVerifiedToken(
  payload: JWTTokenPayload,
  policyAudience: string,
  options: AuthorizationHeaderOptions | undefined
) {
  if (
    !isKiloResourceAudienceAllowed(payload.aud, { audience: policyAudience, mode: 'allow-legacy' })
  ) {
    const traceability_logging_id = crypto.randomUUID();
    warnExceptInTest(`Invalid token (${traceability_logging_id})`);
    return {
      error: `Invalid token (${traceability_logging_id})`,
      reason: 'audience_not_allowed',
    };
  }

  if (payload.version !== KILO_TOKEN_VERSION) {
    const traceability_logging_id = crypto.randomUUID();
    warnExceptInTest(`Token version outdated (${traceability_logging_id}):`, {
      version: payload.version,
      kiloUserId: payload.kiloUserId,
    });
    return {
      error: `Token version outdated, please re-authenticate (${traceability_logging_id})`,
      reason: 'token_version_outdated',
    };
  }

  let cloudAgentAuthority: CloudAgentAuthority | undefined;
  if (Object.hasOwn(payload, 'cloudAgentAuthority')) {
    try {
      cloudAgentAuthority = validateCloudAgentAuthorityClaims(payload);
      if (
        payload.env !== process.env.NODE_ENV ||
        typeof payload.iat !== 'number' ||
        payload.iat > Math.floor(Date.now() / 1000) ||
        !isCloudAgentAuthorityHttpPathAllowed(cloudAgentAuthority, options?.requestPathname)
      ) {
        throw new Error('Cloud Agent authority is not allowed on this request');
      }
    } catch {
      return { error: 'Invalid scoped API token', reason: 'cloud_agent_authority_denied' };
    }
  }

  // Only the Cloud Agent runtime credential proxy can attest this claim, so a
  // verified one proves the request came through that proxy.
  let cloudAgentRuntimeProxied = false;
  if (
    typeof payload.runtimeAuthorization === 'object' &&
    payload.runtimeAuthorization !== null &&
    'resourceKind' in payload.runtimeAuthorization &&
    payload.runtimeAuthorization.resourceKind === 'cloud-agent-next'
  ) {
    const runtimeAuthorization = CloudAgentNextRuntimeAuthorizationClaimSchema.safeParse(
      payload.runtimeAuthorization
    );
    if (!runtimeAuthorization.success || !options?.runtimeProxyAttestationVerified) {
      const traceability_logging_id = crypto.randomUUID();
      warnExceptInTest(`Invalid token (${traceability_logging_id})`);
      return {
        error: `Invalid token (${traceability_logging_id})`,
        reason: 'runtime_attestation_required',
      };
    }
    cloudAgentRuntimeProxied = true;
  }

  return {
    kiloUserId: payload.kiloUserId,
    apiTokenPepper: payload.apiTokenPepper,
    organizationId: payload.organizationId,
    organizationRole: payload.organizationRole,
    internalApiUse: payload.internalApiUse,
    createdOnPlatform: payload.createdOnPlatform,
    botId: payload.botId,
    tokenSource: payload.tokenSource,
    deviceSessionId: payload.deviceSessionId,
    cloudAgentAuthority,
    cloudAgentRuntimeProxied,
  };
}
