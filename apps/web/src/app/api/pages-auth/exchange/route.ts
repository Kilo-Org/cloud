import { NextResponse } from 'next/server';
import crypto from 'node:crypto';
import { errors as joseErrors } from 'jose';
import { z } from 'zod';
import { captureException } from '@sentry/nextjs';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { stsSecretReadFailureReason } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import {
  profileOrganizationsFromRows,
  readProfileOrganizationRows,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { resolveEffectiveOrganizationSsoPolicies } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  admitsSsoPolicy,
  browserSsoFromProvenance,
  browserSsoProof,
  interactiveSsoProof,
  NO_SSO_PROOF,
  type EffectiveOrganizationSsoPolicy,
  type SsoProof,
} from '@kilocode/app-shared/organizations/sso-policy';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { validHttpsImageUrl } from '@/lib/user/profile-image-url';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { verifyKiloTokenForPolicy } from '@kilocode/worker-utils/kilo-token-policy';
import { observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import { PAGES_AUTH_EXCHANGE_SCOPE, pagesAuthCaller } from '@/lib/pages-auth/pages-auth-caller';
import { pagesAuthDeployment } from '@/lib/pages-auth/pages-auth-clients';
import { PAGES_AUTH_STATE_PATTERN, verifyPagesAuthCode } from '@/lib/pages-auth/pages-auth-code';
import { verifyPagesUtsToken } from '@/lib/pages-auth/pages-auth-uts';
import { pagesDirectoryCapabilities } from '@/lib/pages-auth/pages-directory';
import {
  loadHasActiveKiloPass,
  paidOrganizationIdsFromProfileRows,
  resolvePagesAuthPageLimit,
} from '@/lib/pages-auth/pages-auth-quota';
import {
  createPagesMemberSearchProof,
  type PagesMemberSearchBrowserSso,
} from '@/lib/pages-auth/pages-member-search-proof';
import { hasPagesVerifiedPrimaryAddress } from '@/lib/pages-auth/pages-verified-email';
import { getUserAuthProviders, readAccountMailboxProofQuarantine } from '@/lib/user';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';

const MAX_EXCHANGE_BODY_BYTES = 64 * 1024;
const PAGES_AUTH_EXCHANGE_PATH = '/api/pages-auth/exchange';
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const EXPECTED_POLICY_REJECTION_MESSAGES: ReadonlySet<string> = new Set([
  'Unexpected token audience',
  'Missing or invalid token issued-at',
  'Token issued in the future',
]);
type PagesTokenVerificationOperation = 'read_nextauth_secret' | 'verify_pages_token';

const CodeExchangeSchema = z.object({
  code: z.string().min(1).max(2048),
  audience: z.string().min(1).max(200),
  state: z.string().regex(PAGES_AUTH_STATE_PATTERN),
  origin: z.string().url().max(200).optional(),
  verifier: z.string().min(1).max(200).optional(),
});

const TokenExchangeSchema = z
  .object({
    token: z.string().min(1).max(4096),
    audience: z.string().min(1).max(200),
  })
  .strict();

/** The only claims a Pages token carries; anything else is not a token this route minted. */
const PAGES_TOKEN_CLAIM_NAMES: ReadonlySet<string> = new Set([
  'version',
  'kiloUserId',
  'env',
  'aud',
  'iat',
  'exp',
  'tokenPurpose',
  'credentialExchange',
]);

function refuse(status: number, error: string) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

type Exchange =
  | {
      kind: 'code';
      code: string;
      audience: string;
      state: string;
      origin?: string;
      verifier?: string;
    }
  | { kind: 'token'; token: string; audience: string };

function parseExchange(body: unknown): Exchange | null {
  if (body === null || typeof body !== 'object') return null;
  const hasCode = 'code' in body;
  const hasToken = 'token' in body;
  if (hasCode === hasToken) return null;
  if (hasCode) {
    const parsed = CodeExchangeSchema.safeParse(body);
    return parsed.success ? { kind: 'code', ...parsed.data } : null;
  }
  const parsed = TokenExchangeSchema.safeParse(body);
  return parsed.success ? { kind: 'token', ...parsed.data } : null;
}

/** Verified SSO provenance carried by the exchange, in the space `admitsSsoPolicy` reads. */
function ssoProofFromBrowserSso(browserSso: PagesMemberSearchBrowserSso): SsoProof {
  if (browserSso.amr !== undefined) {
    return interactiveSsoProof({
      amr: browserSso.amr,
      workosOrganizationId: browserSso.workosOrganizationId,
    });
  }
  if (browserSso.ssoOrganizationId !== undefined || browserSso.workosOrganizationId !== undefined) {
    return browserSsoProof({
      kiloSourceOrganizationId: browserSso.ssoOrganizationId,
      workosOrganizationId: browserSso.workosOrganizationId,
    });
  }
  return NO_SSO_PROOF;
}

function boundedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
}

function isExpectedPagesTokenRejection(error: unknown): boolean {
  return (
    error instanceof joseErrors.JOSEError ||
    error instanceof z.ZodError ||
    (error instanceof Error && EXPECTED_POLICY_REJECTION_MESSAGES.has(error.message))
  );
}

function reportPagesTokenVerificationError(
  operation: PagesTokenVerificationOperation,
  error: unknown,
  secrets: readonly string[],
  reason?: string
): void {
  console.error(
    JSON.stringify({
      event: 'pages_auth.exchange.token_verification_error',
      route: PAGES_AUTH_EXCHANGE_PATH,
      operation,
      errorName: boundedErrorName(error),
      ...(reason === undefined ? {} : { reason }),
    })
  );
  captureException(sanitizeErrorForTelemetry(error, secrets), {
    tags: {
      route: PAGES_AUTH_EXCHANGE_PATH,
      operation,
      ...(reason === undefined ? {} : { reason }),
    },
  });
}

/** The user a Pages token names, or null when it is not a valid, unexpired token for `audience`. */
async function userIdFromPagesToken(token: string, audience: string): Promise<string | null> {
  let secret: string;
  try {
    secret = await readNextAuthSecret();
  } catch (error) {
    const reason = stsSecretReadFailureReason(error);
    reportPagesTokenVerificationError('read_nextauth_secret', error, [token], reason);
    return null;
  }

  let verified: Awaited<ReturnType<typeof verifyKiloTokenForPolicy>>;
  try {
    verified = await verifyKiloTokenForPolicy(token, secret, {
      audience,
      mode: 'required',
    });
  } catch (error) {
    if (!isExpectedPagesTokenRejection(error)) {
      reportPagesTokenVerificationError('verify_pages_token', error, [token, secret]);
    }
    return null;
  }

  const { claims } = verified;
  if (
    claims.aud !== audience ||
    claims.tokenPurpose !== 'delegated-workload' ||
    claims.credentialExchange !== false ||
    claims.env !== process.env.NODE_ENV ||
    !verified.claimNames.every(name => PAGES_TOKEN_CLAIM_NAMES.has(name))
  ) {
    return null;
  }
  return verified.userId;
}

/**
 * Trades a Pages sign-in code, or a Pages-audience token, for the person it
 * names.
 *
 * A Pages deployment calls this from its server with its `audience` (`pages`
 * or `pages-dev`) and a scoped STS token for that deployment's workload, plus one of:
 * - the code its callback received and the `state` it started the sign-in with
 *   (browser flow; its request also sends `origin` and `verifier`), or
 * - a Pages agent token minted for it at `POST /api/auth/resource-token`, or a scoped UTS access
 *   token for that deployment when enabled. A token is only valid for its own deployment.
 *
 * The answer is identity only, and no Kilo token is issued:
 *
 *     { "user": { "id", "name", "verified_email"?, "image_url" }, "organizations": [...],
 *       "directory": { "capabilities": [...] }, "member_search_proof"?, "page_limit"? }
 *
 * `page_limit` is an optional positive integer reflecting the user's highest
 * applicable Pages quota tier (`1000` for members of an admitted paid or SSO
 * organization, `500` for active Kilo Pass subscribers, omitted on the free
 * tier so Pages applies its own default quota).
 *
 * `image_url` is a validated HTTPS profile picture URL (credential-free, public
 * host), or `null` when the account has none or the stored value is invalid.
 *
 * `directory.capabilities` names what Pages may ask Kilo about people
 * (`pagesDirectoryCapabilities`). `member_search_proof` is present only when
 * `member_search` is listed. Pages sends it to
 * `POST /api/pages-auth/organization-members` to search on this person's
 * behalf. It is bound to this deployment and person, and good for one Pages
 * session.
 *
 * `verified_email` is the account's primary address, present only when a
 * sign-in method that verifies addresses carries a trusted proof
 * (`hasPagesVerifiedPrimaryAddress`): Google, Anaconda, Email, or a
 * domain-verified WorkOS SSO row whose `hosted_domain` matches the address's
 * domain. Stored proof observations, unresolved handoff receipts, and mailbox
 * quarantine are enforced fail-closed. SCIM-only WorkOS rows
 * (`hosted_domain: null`) and unverified providers do not count. Without that
 * proof the key is absent, never null or empty: Pages honors an invitation by
 * email only for a verified address. An account with no provider rows has no
 * proof, so it gets no key. The address is in the response body only; nothing
 * here logs it.
 *
 * Each status has one meaning, and Pages reads the status to decide what failed. A caller that is
 * not a configured deployment gets 401 `invalid_client` before the code or token is checked; no
 * other answer is a 401. A code that is forged, stale, or minted for another deployment or another
 * `state` gets 400 `invalid_code`. A token refused for any reason, Pages or UTS, gets 400
 * `invalid_token`. A UTS check that can't run right now gets 503 `temporarily_unavailable` with
 * `Retry-After`. A body with both or neither of `code` and `token` gets 400 `invalid_request`, and
 * one over the byte bound 413 `invalid_request`.
 *
 * A code exchange carries its fixed deployment `origin` and a `verifier`, and the code must carry
 * the matching challenge; a missing one is 400 `invalid_request`, a mismatched one 400
 * `invalid_code`. Its `{ token, audience }` exchange is unchanged: the Pages token already names
 * the deployment.
 *
 * The account is read again, since the code was minted up to a minute ago and a
 * token up to five: one that no longer exists, is blocked, or is on a
 * blacklisted email domain gets 403. UTS tokens also require a live session as seen in the UTS
 * revocation feed. Sign-in codes and Pages tokens do not carry a UTS session.
 */
export const POST = withRestTiming('/api/pages-auth/exchange', async (request: Request) => {
  const startedAt = performance.now();
  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_EXCHANGE_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return refuse(413, 'invalid_request');
  }
  const exchange = parseExchange(body);
  if (!exchange) return refuse(400, 'invalid_request');
  const { audience } = exchange;

  const callerStartedAt = performance.now();
  const caller = await pagesAuthCaller(request, audience, PAGES_AUTH_EXCHANGE_SCOPE);
  const callerMs = Math.max(0, Math.round(performance.now() - callerStartedAt));
  if ('refusal' in caller) return caller.refusal;
  const deployment = pagesAuthDeployment(audience);
  if (!deployment) return refuse(401, 'invalid_client');

  // A scoped code exchange names its own origin and proves the browser binding Kilo recorded. A
  // Pages agent token is already audience-bound and needs neither.
  if (exchange.kind === 'code') {
    if (exchange.origin === undefined || exchange.verifier === undefined) {
      return refuse(400, 'invalid_request');
    }
    if (exchange.origin !== deployment.baseUrl) {
      return refuse(400, 'invalid_request');
    }
  }

  const grantStartedAt = performance.now();
  let userId: string;
  let browserSso: PagesMemberSearchBrowserSso = {};
  if (exchange.kind === 'code') {
    const grant = await verifyPagesAuthCode(exchange.code);
    if (!grant || grant.audience !== audience || grant.state !== exchange.state) {
      return refuse(400, 'invalid_code');
    }
    // A code exchange must present the browser binding Pages recorded.
    if (grant.challenge === undefined) {
      return refuse(400, 'invalid_code');
    }
    if (
      exchange.verifier === undefined ||
      crypto.createHash('sha256').update(exchange.verifier).digest('base64url') !== grant.challenge
    ) {
      return refuse(400, 'invalid_code');
    }
    userId = grant.userId;
    browserSso = browserSsoFromProvenance(grant);
  } else {
    const uts = await verifyPagesUtsToken(exchange.token, deployment);
    if (uts?.kind === 'invalid') return refuse(400, 'invalid_token');
    if (uts?.kind === 'unavailable') {
      return NextResponse.json(
        { error: 'temporarily_unavailable' },
        {
          status: 503,
          headers: { 'Cache-Control': 'no-store', 'Retry-After': String(uts.retryAfterSeconds) },
        }
      );
    }
    const tokenUserId =
      uts?.kind === 'user' ? uts.userId : await userIdFromPagesToken(exchange.token, audience);
    if (!tokenUserId) return refuse(400, 'invalid_token');
    userId = tokenUserId;
    if (uts?.kind === 'user' && uts.utsInteractiveSso.amr?.includes('sso') === true) {
      browserSso =
        uts.utsInteractiveSso.ssoOrganizationId === undefined
          ? { amr: uts.utsInteractiveSso.amr }
          : { workosOrganizationId: uts.utsInteractiveSso.ssoOrganizationId };
    }
  }

  const grantMs = Math.max(0, Math.round(performance.now() - grantStartedAt));
  // The credential and the code/token both validated: this is an accepted caller.
  observeInternalAuth('web', 'pages_auth_exchange', caller.auth, caller.caller);

  const userStartedAt = performance.now();
  const user = await findUserById(userId);
  if (!user || isBlockedAccount(user) || (await isUserBlacklistedByDomain(user))) {
    return refuse(403, 'account_unavailable');
  }
  const userMs = Math.max(0, Math.round(performance.now() - userStartedAt));

  const profileStartedAt = performance.now();
  const [profileRows, providers, quarantine, hasActiveKiloPass] = await Promise.all([
    readProfileOrganizationRows(user.id, { excludeAccessBlocked: true }),
    getUserAuthProviders(user.id),
    readAccountMailboxProofQuarantine(user.id),
    loadHasActiveKiloPass(user.id).catch(() => false),
  ]);
  const now = new Date();
  const organizations = profileOrganizationsFromRows(
    profileRows,
    { excludeAccessBlocked: true },
    now
  );
  const profileMs = Math.max(0, Math.round(performance.now() - profileStartedAt));
  const ssoStartedAt = performance.now();
  let ssoPolicies = new Map<string, EffectiveOrganizationSsoPolicy>();
  try {
    if (organizations.length > 0) {
      const organizationIds = [
        ...new Set(organizations.map(organization => organization.id.toLowerCase())),
      ];
      ssoPolicies = await resolveEffectiveOrganizationSsoPolicies(organizationIds);
    }
  } catch {
    return refuse(503, 'temporarily_unavailable');
  }
  const ssoMs = Math.max(0, Math.round(performance.now() - ssoStartedAt));
  const proof = ssoProofFromBrowserSso(browserSso);
  const admittedOrganizations = organizations.filter(organization => {
    const policy = ssoPolicies.get(organization.id.toLowerCase());
    return policy !== undefined && admitsSsoPolicy(policy, proof);
  });
  const paidOrganizationIds =
    admittedOrganizations.length === 0
      ? new Set<string>()
      : paidOrganizationIdsFromProfileRows(profileRows, now);
  const pageLimit = resolvePagesAuthPageLimit({
    admittedOrganizations,
    ssoPolicies,
    signals: { hasActiveKiloPass, paidOrganizationIds },
  });
  const verified =
    !quarantine.quarantined &&
    hasPagesVerifiedPrimaryAddress(user.google_user_email, providers, {
      servingProduction: utsBrowserSessionServingEnvironment() === 'production',
      handoffReceipts: quarantine.handoffReceipts,
    });
  const imageUrl = validHttpsImageUrl(user.google_user_image_url);
  const capabilities = pagesDirectoryCapabilities();
  const memberSearchProof = capabilities.includes('member_search')
    ? await createPagesMemberSearchProof({ userId: user.id, audience, browserSso })
    : null;
  const totalMs = Math.max(0, Math.round(performance.now() - startedAt));
  const serverTiming = [
    `caller;dur=${callerMs}`,
    `grant;dur=${grantMs}`,
    `user;dur=${userMs}`,
    `profile;dur=${profileMs}`,
    `sso;dur=${ssoMs}`,
    `total;dur=${totalMs}`,
  ].join(', ');

  return NextResponse.json(
    {
      user: {
        id: user.id,
        name: user.google_user_name,
        ...(verified ? { verified_email: user.google_user_email } : {}),
        image_url: imageUrl,
      },
      organizations: admittedOrganizations,
      directory: { capabilities },
      ...(memberSearchProof === null ? {} : { member_search_proof: memberSearchProof }),
      ...(pageLimit !== undefined ? { page_limit: pageLimit } : {}),
    },
    { headers: { 'Cache-Control': 'no-store', 'Server-Timing': serverTiming } }
  );
});
