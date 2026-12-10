import type { User } from '@kilocode/db/schema';
import {
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE,
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_SUMMARY_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE,
  BITBUCKET_REPOSITORY_LIST_AUDIENCE,
  GITHUB_USER_ACCESS_TOKEN_AUDIENCE,
  GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
  GITLAB_CREDENTIAL_BROKER_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  SESSION_INGEST_AUDIENCE,
  SESSION_INGEST_USER_DELETION_AUDIENCE,
  USER_DATA_EXPORT_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  KILO_TOKEN_MAX_LIFETIME_SECONDS,
  KILO_TOKEN_VERSION,
  assertKiloTokenLifetimeWithinCap,
} from '@kilocode/worker-utils/kilo-token';
import { buildModernKiloTokenPayload } from '@kilocode/worker-utils/kilo-token-policy';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { readNextAuthSecret, type JWTTokenExtraPayload } from '@kilocode/web-shared/lib/tokens';
import jwt from 'jsonwebtoken';
import {
  isBoundedInternalServiceTokenIssuanceEnabled,
  isResourceTokenIssuanceEnabled,
} from '@kilocode/web-shared/lib/config.server';

export { BITBUCKET_REPOSITORY_LIST_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';

const jwtSigningAlgorithm = 'HS256';

export const BOUNDED_INTERNAL_SERVICE_AUDIENCES = [
  BITBUCKET_REPOSITORY_LIST_AUDIENCE,
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE,
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_SUMMARY_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE,
  GITLAB_CREDENTIAL_BROKER_AUDIENCE,
  GITHUB_USER_ACCESS_TOKEN_AUDIENCE,
  GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
  USER_DATA_EXPORT_AUDIENCE,
  SESSION_INGEST_USER_DELETION_AUDIENCE,
  SESSION_INGEST_AUDIENCE,
] as const;

export type BoundedInternalServiceAudience = (typeof BOUNDED_INTERNAL_SERVICE_AUDIENCES)[number];

const boundedInternalServiceAudienceSet: ReadonlySet<string> = new Set(
  BOUNDED_INTERNAL_SERVICE_AUDIENCES
);

const THIRTY_DAYS_IN_SECONDS = KILO_TOKEN_MAX_LIFETIME_SECONDS;
const ONE_HOUR_IN_SECONDS = 60 * 60;
const FIFTEEN_MINUTES_IN_SECONDS = 15 * 60;
const FIVE_MINUTES_IN_SECONDS = 5 * 60;

export const TOKEN_EXPIRY = {
  thirtyDays: THIRTY_DAYS_IN_SECONDS,
  oneHour: ONE_HOUR_IN_SECONDS,
  fifteenMinutes: FIFTEEN_MINUTES_IN_SECONDS,
  fiveMinutes: FIVE_MINUTES_IN_SECONDS,
} as const;

/**
 * Generate a short-lived JWT for authenticating with internal Cloudflare Worker services
 * (e.g. session-ingest). Carries the minimal fields the workers require: kiloUserId and
 * version, plus an organizationId claim when the caller supplies one. Defaults to a
 * 1-hour expiry.
 *
 * The token has no pepper claim, so Session Ingest accepts it only while it lives at most one
 * hour (`isKiloTokenPepperCurrent`); a longer lifetime would survive a pepper rotation.
 */
export async function generateInternalServiceToken(
  userId: string,
  options?: {
    expiresIn?: number;
    audience?: string;
    organizationId?: string;
    deviceSessionId?: string;
  }
): Promise<string> {
  const expiresIn = options?.expiresIn ?? ONE_HOUR_IN_SECONDS;
  assertKiloTokenLifetimeWithinCap(expiresIn);
  if (expiresIn > ONE_HOUR_IN_SECONDS) {
    throw new Error('Internal service token lifetime exceeds one hour');
  }
  return jwt.sign(
    {
      kiloUserId: userId,
      version: KILO_TOKEN_VERSION,
      ...(options?.organizationId ? { organizationId: options.organizationId } : {}),
      ...(options?.deviceSessionId ? { deviceSessionId: options.deviceSessionId } : {}),
    },
    await readNextAuthSecret(),
    {
      algorithm: jwtSigningAlgorithm,
      expiresIn,
      ...(options?.audience ? { audience: options.audience } : {}),
    }
  );
}

export async function generateBoundedInternalServiceToken(
  userId: string,
  options: {
    audience: BoundedInternalServiceAudience;
    expiresIn: number;
    organizationId?: string;
    /**
     * The verified UTS grant behind the caller, for Session Ingest's relay ticket mint only: it
     * records the grant on the ticket so redemption and the open socket recheck its revocation.
     */
    relayGrant?: { sid: string; issuedAt: number; expiresAt: number; kid?: string };
    deviceSessionId?: string;
  }
): Promise<string> {
  if (!boundedInternalServiceAudienceSet.has(options.audience)) {
    throw new Error('Unsupported bounded internal service token audience');
  }
  const maximumLifetime =
    options.audience === SESSION_INGEST_AUDIENCE ? ONE_HOUR_IN_SECONDS : FIVE_MINUTES_IN_SECONDS;
  if (options.expiresIn > maximumLifetime) {
    throw new Error('Bounded internal service token lifetime exceeds its audience limit');
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const relay = options.relayGrant;
  // Keep the nested claim unchanged so an older Session Ingest deployment still accepts it.
  const relayClaims = relay && {
    relayGrant: { sid: relay.sid, issuedAt: relay.issuedAt, expiresAt: relay.expiresAt },
    ...(relay.kid !== undefined && { relayGrantKid: relay.kid }),
  };
  const payload = buildModernKiloTokenPayload({
    userId,
    audience: options.audience,
    issuedAt,
    expiresAt: issuedAt + options.expiresIn,
    tokenPurpose: 'internal-service',
    credentialExchange: false,
    extra: {
      ...(options.organizationId ? { organizationId: options.organizationId } : {}),
      ...relayClaims,
      ...(options.deviceSessionId ? { deviceSessionId: options.deviceSessionId } : {}),
    },
  });

  // The legacy shape cannot carry the relay grant, so a grant-bearing mint is always bounded.
  if (isBoundedInternalServiceTokenIssuanceEnabled() || options.relayGrant) {
    if (options.relayGrant && options.audience !== SESSION_INGEST_AUDIENCE) {
      throw new Error('Only Session Ingest receives a relay grant');
    }
    return jwt.sign(payload, await readNextAuthSecret(), { algorithm: jwtSigningAlgorithm });
  }

  return await generateInternalServiceToken(userId, {
    expiresIn: options.expiresIn,
    audience:
      options.audience === SESSION_INGEST_AUDIENCE ||
      options.audience === GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE
        ? undefined
        : options.audience,
    organizationId: options.organizationId,
    deviceSessionId: options.deviceSessionId,
  });
}

/**
 * A purpose-labelled internal assertion even while bounded issuance is globally off. The
 * grandfathered rename relay must name its workload provenance: the receiver admits a personal
 * legacy rename only for an assertion whose verified purpose is `internal-service`.
 */
export async function generatePurposeLabelledInternalServiceToken(
  userId: string,
  options: { audience: BoundedInternalServiceAudience; expiresIn: number }
): Promise<string> {
  if (!boundedInternalServiceAudienceSet.has(options.audience)) {
    throw new Error('Unsupported bounded internal service token audience');
  }
  if (options.expiresIn > ONE_HOUR_IN_SECONDS) {
    throw new Error('Purpose-labelled internal service token lifetime exceeds one hour');
  }
  const issuedAt = Math.floor(Date.now() / 1000);
  const payload = buildModernKiloTokenPayload({
    userId,
    audience: options.audience,
    issuedAt,
    expiresAt: issuedAt + options.expiresIn,
    tokenPurpose: 'internal-service',
    credentialExchange: false,
  });
  return jwt.sign(payload, await readNextAuthSecret(), { algorithm: jwtSigningAlgorithm });
}

/**
 * Mints an audience-less Kilo API token. The lifetime is always explicit and
 * never exceeds 30 days (`TOKEN_EXPIRY.thirtyDays`); a longer request throws.
 */
export async function generateApiToken(
  { id, api_token_pepper }: User,
  extraPayload: JWTTokenExtraPayload | undefined,
  options: { expiresIn: number }
): Promise<string> {
  assertKiloTokenLifetimeWithinCap(options.expiresIn);
  return jwt.sign(
    {
      env: process.env.NODE_ENV,
      kiloUserId: id,
      apiTokenPepper: api_token_pepper,
      version: KILO_TOKEN_VERSION,
      ...extraPayload,
    },
    await readNextAuthSecret(),
    {
      algorithm: jwtSigningAlgorithm,
      expiresIn: options.expiresIn,
    }
  );
}

export async function generateOrganizationApiToken(
  user: User,
  organizationId: string,
  organizationRole: OrganizationRole
) {
  const expiresAt = new Date(Date.now() + FIFTEEN_MINUTES_IN_SECONDS * 1000);

  const token = await generateApiToken(
    user,
    { organizationId, organizationRole },
    { expiresIn: FIFTEEN_MINUTES_IN_SECONDS }
  );

  return {
    token,
    expiresAt: expiresAt.toISOString(),
  };
}

/**
 * Refuse to mint a token while the current pepper is the empty string. A `null`
 * pepper means the account has no pepper, and stays accepted.
 */
function assertMintablePepper(pepper: string | null, message: string): void {
  if (pepper !== null && !pepper) {
    throw new Error(message);
  }
}

/** The optional claims `buildModernKiloTokenPayload` accepts beside the core fields. */
type WorkflowTokenExtra = NonNullable<Parameters<typeof buildModernKiloTokenPayload>[0]['extra']>;

/**
 * Mints a modern Kilo token for a server-side workflow. The invariant skeleton
 * lives here once: the pepper guard that precedes the mint, the issue time, the
 * shared claim set with `credentialExchange: false`, and the HS256 signature.
 * Each caller keeps its policy gate, its expiry clamp, its refusal order, its
 * audience, its extra claims and its error text.
 */
async function signWorkflowKiloToken(options: {
  user: Pick<User, 'id' | 'api_token_pepper'>;
  /** The pepper this issuer refuses last, immediately before the mint. */
  pepper: { value: string | null; message: string };
  audience: string;
  expiresIn: number;
  tokenPurpose: 'internal-service' | 'delegated-workload';
  extra: WorkflowTokenExtra;
}): Promise<string> {
  assertMintablePepper(options.pepper.value, options.pepper.message);
  const issuedAt = Math.floor(Date.now() / 1000);
  const payload = buildModernKiloTokenPayload({
    userId: options.user.id,
    pepper: options.user.api_token_pepper,
    env: process.env.NODE_ENV,
    audience: options.audience,
    issuedAt,
    expiresAt: issuedAt + options.expiresIn,
    tokenPurpose: options.tokenPurpose,
    credentialExchange: false,
    extra: options.extra,
  });
  return jwt.sign(payload, await readNextAuthSecret(), { algorithm: jwtSigningAlgorithm });
}

export async function generateCloudAgentWorkflowToken(
  user: User,
  options: {
    organizationId?: string;
    tokenSource: string;
    botId?: string;
    createdOnPlatform?: string;
    expiresIn: number;
    authorizationUser?: User;
  }
): Promise<string> {
  const expiresIn = Math.min(options.expiresIn, ONE_HOUR_IN_SECONDS);
  if (expiresIn <= 0) {
    throw new Error('Workflow control token expiry must be positive');
  }
  if (!isResourceTokenIssuanceEnabled('cloud-agent-next')) {
    // The audience-less payload keeps its compatibility shape. The one-hour
    // bound and the positive-lifetime refusal apply to both payloads.
    return await generateApiToken(
      user,
      {
        organizationId: options.organizationId,
        tokenSource: options.tokenSource,
        botId: options.botId,
        createdOnPlatform: options.createdOnPlatform,
      },
      { expiresIn }
    );
  }
  assertMintablePepper(
    user.api_token_pepper,
    'Workflow control tokens require a current user pepper'
  );
  const authorizationUser = options.authorizationUser ?? user;
  return signWorkflowKiloToken({
    user,
    pepper: {
      value: authorizationUser.api_token_pepper,
      message: 'Workflow control tokens require a current authorization pepper',
    },
    audience: 'cloud-agent-next',
    expiresIn,
    tokenPurpose: 'internal-service',
    extra: {
      organizationId: options.organizationId,
      tokenSource: options.tokenSource,
      botId: options.botId,
      createdOnPlatform: options.createdOnPlatform,
      runtimeAdmission: {
        source: 'automation',
        authorizationUserId: authorizationUser.id,
        authorizationPepper: authorizationUser.api_token_pepper,
      },
    },
  });
}

/**
 * Generates a gateway credential for a server-side workflow. Unlike resource
 * delegation from an HTTP request, queued workflows have no browser bearer
 * token to delegate from. The workflow owner is therefore the authority and
 * the token is deliberately limited to the gateway and one hour.
 */
export async function generateWorkflowGatewayToken(
  user: User,
  options: {
    organizationId?: string;
    tokenSource: string;
    expiresIn?: number;
  }
): Promise<string> {
  const expiresIn = Math.min(options.expiresIn ?? ONE_HOUR_IN_SECONDS, ONE_HOUR_IN_SECONDS);
  if (expiresIn <= 0) {
    throw new Error('Workflow gateway token expiry must be positive');
  }
  if (!isResourceTokenIssuanceEnabled('workflow-gateway')) {
    // The audience-less payload keeps its compatibility shape. The one-hour
    // bound and the organization claim apply to both payloads.
    return await generateApiToken(
      user,
      { organizationId: options.organizationId, tokenSource: options.tokenSource },
      { expiresIn }
    );
  }
  return signWorkflowKiloToken({
    user,
    pepper: {
      value: user.api_token_pepper,
      message: 'Workflow gateway tokens require a current user pepper',
    },
    audience: KILO_GATEWAY_AUDIENCE,
    expiresIn,
    tokenPurpose: 'delegated-workload',
    extra: {
      organizationId: options.organizationId,
      tokenSource: options.tokenSource,
    },
  });
}
