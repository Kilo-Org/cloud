import 'server-only';

import { decodeJwt } from 'jose';
import {
  UTS_BITBUCKET_CODE_REVIEW_GRANT_REVOKE_PATH,
  KILO_WEB_CLIENT_ID,
  UTS_BITBUCKET_WORKSPACE_ACCESS_TOKEN_GRANT_REVOKE_PATH,
  UTS_ENDPOINTS,
  UTS_WORKFLOW_PURPOSES,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
  UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS,
  UTS_WORKFLOW_TOKEN_MINT_SCOPE,
  UTS_WORKFLOW_TOKENS_PATH,
  UtsAccessTokenClaimsSchema,
  WorkflowGrantMigrateGitForgeResponseSchema,
  WorkflowTokenResponseSchema,
  audienceOfScope,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { matchesUtsEnvironment } from '@kilocode/web-shared/lib/sts-deployment';
import {
  existingBrowserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  isBrowserSessionBindingCurrent,
  utsBrowserSessionServingEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { readWebSessionPepper } from '@kilocode/web-shared/lib/web-session-revocation';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { webStsDeployment } from '@/lib/internal-api-auth';

/**
 * The `git-forge` durable workflow grants (UTS `workflow-grants.ts`): the authority behind the web
 * app's calls to the git token service for a user's forge connection.
 *
 * The forge's connect flow creates a grant from the user's live UTS browser session and binds it
 * to the connection; every call then mints a 5-minute token from that grant and sends it as the
 * user assertion beside the web app's STS workload token. A refused or unavailable mint is the
 * call's answer, never a fallback to the legacy credential.
 *
 * The one exception is a connection that never enrolled: a binding key that has never existed on
 * the connection cannot have been revoked, so the call may keep the pre-enrolment STS + Ed25519
 * web user assertion until the connection enrols. A binding that exists in any form — malformed,
 * mismatched or revoked — stays on the strict UTS answer.
 */
/** The workload that mints from `git-forge` grants: the web app itself. */
const FORGE_WORKLOAD = UTS_WORKFLOW_PURPOSES['git-forge'];

/**
 * Whether a connection with no `git-forge` grant binding at all may fall back to the STS +
 * Ed25519 web user assertion. `off` is the kill switch; every other value (including unset) keeps
 * the fallback for unenrolled connections only.
 */
export function isUnenrolledGitForgeFallbackEnabled(): boolean {
  return process.env.UTS_FORGE_GRANT_UNENROLLED_FALLBACK !== 'off';
}

/**
 * Records one fallback the unenrolled rule allowed. The identifiers are the connection's own
 * internal ids; no account, subject or token value is logged.
 */
export function logUnenrolledGitForgeFallback(input: {
  platform: 'gitlab' | 'github' | 'bitbucket_code_review' | 'bitbucket_workspace';
  resourceId: string;
}): void {
  logExceptInTest(
    JSON.stringify({
      event: 'forge_grant.unenrolled',
      platform: input.platform,
      resourceId: input.resourceId,
    })
  );
}

/**
 * Whether a connection's JSON metadata carries `key` strictly. Anything that is not a JSON object
 * (null, an array, a scalar) carries no key, so the connection never enrolled.
 */
export function hasForgeGrantMetadataKey(metadata: unknown, key: string): boolean {
  return (
    typeof metadata === 'object' &&
    metadata !== null &&
    !Array.isArray(metadata) &&
    Object.hasOwn(metadata, key)
  );
}

export type GitForgeGrantCreation =
  | { kind: 'created'; grantId: string }
  /** The consenting subject is gone: final for the row, never retried for this subject. */
  | { kind: 'subject_revoked' }
  /**
   * `reason: 'subject_not_found'` names the one refusal that is not final: UTS answered 404
   * because the subject is not imported there yet, so a bounded cooldown (not a retry every
   * tick) is the caller's answer once the fenced retirement has run.
   */
  | { kind: 'denied'; reason?: 'subject_not_found' }
  | { kind: 'unavailable' };

/**
 * A verified live UTS browser session of `userId`, able to mint `git-forge` grants from the
 * request's own consent. The raw session handle stays encapsulated in this closure: callers may
 * reuse one resolution across several grant requests in the same pass without repeating the
 * authority, cookie and pepper lookups.
 */
export type GitForgeGrantSession =
  | {
      kind: 'ok';
      createGrant: (request: { scopes: string[]; org?: string }) => Promise<GitForgeGrantCreation>;
    }
  | { kind: 'denied' }
  | { kind: 'unavailable' };

/**
 * Validates the live UTS browser session of exactly `userId` that `headers` carry, once. A request
 * with an `Authorization` header, a legacy browser session, another user's session or a retired
 * session binding is `denied`.
 */
export async function resolveGitForgeGrantSession(
  headers: Headers,
  userId: string
): Promise<GitForgeGrantSession> {
  const setup = existingBrowserSessionSetup();
  if (!setup) return { kind: 'unavailable' };
  if (headers.has('authorization')) return { kind: 'denied' };
  const selected = await readBrowserAuthority(
    headers.get('cookie'),
    NEXTAUTH_URL.startsWith('https://')
  );
  if (selected.kind === 'unavailable') return { kind: 'unavailable' };
  if (
    selected.kind !== 'current' ||
    selected.authority.family !== 'uts' ||
    selected.authority.user_id !== userId
  ) {
    return { kind: 'denied' };
  }
  const credential = decodeBrowserSessionCookie(selected.credential);
  // The pepper as the database holds it now: a rotation since the request authenticated ends it.
  const pepper = await readWebSessionPepper(userId).catch(() => undefined);
  if (pepper === undefined) return { kind: 'unavailable' };
  if (!credential || !isBrowserSessionBindingCurrent(credential.binding, pepper)) {
    return { kind: 'denied' };
  }
  const handle = credential.handle;
  return {
    kind: 'ok',
    createGrant: async request => {
      const answer = await setup.client.createWorkflowGrant(handle, {
        purpose: 'git-forge',
        scopes: request.scopes,
        ...(request.org === undefined ? {} : { org: request.org }),
      });
      if (answer.kind === 'ok') return { kind: 'created', grantId: answer.value };
      return answer.kind === 'invalid_session' ||
        (answer.kind === 'failed' && answer.httpStatus !== null && answer.httpStatus < 500)
        ? { kind: 'denied' }
        : { kind: 'unavailable' };
    },
  };
}

/**
 * The user's consent to `request.scopes`, created from the live UTS browser session of exactly
 * `userId` that `headers` carry. A request with an `Authorization` header, a legacy browser
 * session, another user's session or a retired session binding is `denied`.
 */
export async function createGitForgeGrant(
  headers: Headers,
  userId: string,
  request: { scopes: string[]; org?: string }
): Promise<GitForgeGrantCreation> {
  const session = await resolveGitForgeGrantSession(headers, userId);
  if (session.kind !== 'ok') return session;
  return session.createGrant(request);
}

/**
 * One audited `git-forge` grant for a connection that predates the cutover, minted by the web
 * app's service identity instead of a browser session: the flag-gated backfill's only mint. UTS
 * admits the production Web workload alone, mints only the six `git-forge` scopes, and writes the
 * grant's creation audit event with `source: server_migration`. `authorizedAt` is when the
 * connection's own credential was authorized, read from the credential the row still uses. A
 * refused subject is final for the row (`subject_revoked`), a refused organization or scope is
 * `denied`, a subject UTS does not know yet is `denied` with `reason: 'subject_not_found'`, and
 * anything else is retryable (`unavailable`), so the next tick tries again.
 */
export async function migrateGitForgeGrant(input: {
  userId: string;
  scopes: readonly string[];
  org?: string;
  authorizedAt: string;
  /**
   * UTS's deterministic-grant key: a replay of the same key reuses the same audited grant
   * instead of minting a second one, so a caller may retry an ambiguous mint safely.
   */
  idempotencyKey: string;
}): Promise<GitForgeGrantCreation> {
  const connection = await gitForgeUtsConnection();
  if (connection === null) return { kind: 'unavailable' };
  let response: Response;
  try {
    const sts = await stsServiceTokenFrom(connection.sts, {
      audience: 'uts',
      scope: UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
    });
    response = await fetch(new URL(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH, connection.issuer), {
      method: 'POST',
      headers: { Authorization: `Bearer ${sts}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: input.userId,
        scopes: input.scopes,
        authorized_at: input.authorizedAt,
        idempotency_key: input.idempotencyKey,
        ...(input.org === undefined ? {} : { org: input.org }),
      }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    return { kind: 'unavailable' };
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error =
      typeof body === 'object' && body !== null && 'error' in body ? body.error : undefined;
    // A final refusal for this row: the subject is gone, the organization refuses it, the
    // organization enforces SSO the backfill never satisfies, or the scopes are not git-forge.
    if (response.status === 400 || response.status === 403 || response.status === 404) {
      if (response.status === 403 && error === 'subject_revoked') {
        return { kind: 'subject_revoked' };
      }
      // A 404 naming `subject_not_found` with the hold-fenced absence header means UTS checked
      // prepared authority holds and confirmed the subject is not active yet: keep it apart from
      // a final refusal so the backfill can cool the row down instead of re-minting it on every
      // tick. Legacy UTS responses without the header degrade to an ordinary denial.
      if (
        response.status === 404 &&
        error === 'subject_not_found' &&
        response.headers.get('x-kilo-subject-absent') === '1'
      ) {
        return { kind: 'denied', reason: 'subject_not_found' };
      }
      return { kind: 'denied' };
    }
    return { kind: 'unavailable' };
  }
  const answer = WorkflowGrantMigrateGitForgeResponseSchema.safeParse(body);
  return answer.success
    ? { kind: 'created', grantId: answer.data.grant_id }
    : { kind: 'unavailable' };
}

/** A retirement UTS did not confirm is retryable: the orphan grant may still be live. */
export type MigratedGitForgeGrantRevocation = { kind: 'revoked' } | { kind: 'unavailable' };

export type RevokeMigratedGitForgeGrantInput =
  /** The exact grant a confirmed mint returned. */
  | { grantId: string; userId: string }
  /**
   * The deterministic key an ambiguous mint used, when no grant id came back: UTS derives the
   * same grant id server-side and ends it if it exists.
   */
  | {
      idempotencyKey: string;
      userId: string;
      scopes: readonly string[];
      org?: string | null;
    };

/**
 * Ends one grant the audited migration minted when the connection did not bind it (a lost race
 * or a failure before commit). The caller presents the migration mint's own STS scope; UTS ends
 * the grant only if it is that workload's audited migration grant for exactly `userId`. A `200`
 * confirms the grant is gone, whether this call ended it or an earlier one did.
 */
export async function revokeMigratedGitForgeGrant(
  input: RevokeMigratedGitForgeGrantInput
): Promise<MigratedGitForgeGrantRevocation> {
  const connection = await gitForgeUtsConnection();
  if (connection === null) return { kind: 'unavailable' };
  let response: Response;
  try {
    const sts = await stsServiceTokenFrom(connection.sts, {
      audience: 'uts',
      scope: UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
    });
    response = await fetch(
      new URL(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH, connection.issuer),
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${sts}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(
          'grantId' in input
            ? { grant_id: input.grantId, user_id: input.userId }
            : {
                idempotency_key: input.idempotencyKey,
                user_id: input.userId,
                scopes: input.scopes,
                ...(input.org === undefined ? {} : { org: input.org }),
              }
        ),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      }
    );
  } catch {
    return { kind: 'unavailable' };
  }
  await response.body?.cancel().catch(() => undefined);
  return response.status === 200 ? { kind: 'revoked' } : { kind: 'unavailable' };
}

/** The issuer and STS token source of this deployment's UTS environment, or null. */
export async function gitForgeUtsConnection() {
  const environment = utsBrowserSessionServingEnvironment();
  if (environment === null) return null;
  const deployment = await webStsDeployment();
  if (deployment === null || !matchesUtsEnvironment(deployment, environment)) {
    return null;
  }
  return { environment, issuer: UTS_ENDPOINTS[environment].issuer, sts: deployment.issuer };
}

/**
 * A retirement UTS did not confirm: the grant may still be live, so the caller must keep the
 * binding that names it and may retry the same call.
 */
export class BitbucketWorkspaceGrantRetirementError extends Error {
  constructor() {
    super('The Bitbucket workspace authorization could not be retired');
    this.name = 'BitbucketWorkspaceGrantRetirementError';
  }
}

/**
 * Ends the web app's `git-forge` grant `grantId` for one organization's Bitbucket workspace access
 * token. The caller presents the STS mint scope the grant was minted with; UTS ends the grant only
 * if it is this workload's `git-forge` consent for exactly `organizationId`, holding exactly the
 * workspace scope. A 204 confirms the grant is gone; any other answer throws a retryable error.
 */
export async function retireBitbucketWorkspaceAccessTokenGrant(
  grantId: string,
  organizationId: string
): Promise<void> {
  const connection = await gitForgeUtsConnection();
  if (connection === null) throw new BitbucketWorkspaceGrantRetirementError();
  let response: Response;
  try {
    const sts = await stsServiceTokenFrom(connection.sts, {
      audience: 'uts',
      scope: UTS_WORKFLOW_TOKEN_MINT_SCOPE,
    });
    response = await fetch(
      new URL(UTS_BITBUCKET_WORKSPACE_ACCESS_TOKEN_GRANT_REVOKE_PATH, connection.issuer),
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${sts}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_id: grantId, org: organizationId }),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      }
    );
  } catch {
    throw new BitbucketWorkspaceGrantRetirementError();
  }
  if (response.status !== 204) throw new BitbucketWorkspaceGrantRetirementError();
}

export async function endBitbucketCodeReviewWorkflowGrant(
  grantId: string,
  organizationId: string
): Promise<void> {
  const connection = await gitForgeUtsConnection();
  if (connection === null) throw new Error('Bitbucket Code Reviewer authorization unavailable');
  const sts = await stsServiceTokenFrom(connection.sts, {
    audience: 'uts',
    scope: UTS_WORKFLOW_TOKEN_MINT_SCOPE,
  });
  const response = await fetch(
    new URL(UTS_BITBUCKET_CODE_REVIEW_GRANT_REVOKE_PATH, connection.issuer),
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${sts}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_id: grantId, org: organizationId }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    }
  );
  if (response.status !== 204) throw new Error('Bitbucket Code Reviewer authorization unavailable');
}

export type GitForgeTokenMint =
  | { kind: 'ok'; token: string }
  | { kind: 'refused' }
  | { kind: 'unavailable' };

/**
 * One 5-minute token for `scope` from the `git-forge` grant `grantId`. UTS checks that the grant is
 * live, was created for this workload and holds the scope; the answer is checked locally (its
 * signature is the receiver's to verify) so a wrong mint is never sent. `destination` is the base
 * URL the caller sends the token to; it must be the audience's own origin in this environment.
 * `refused` is final: the grant is gone, revoked or does not hold the scope.
 */
export async function mintGitForgeToken(input: {
  grantId: string;
  scope: string;
  userId: string;
  org: string | null;
  destination: string;
}): Promise<GitForgeTokenMint> {
  const connection = await gitForgeUtsConnection();
  if (connection === null) return { kind: 'unavailable' };
  const audience = audienceOfScope(input.scope);
  const destination = URL.parse(input.destination);
  if (
    destination === null ||
    destination.origin !== resourceOriginOf(connection.environment, audience) ||
    destination.username ||
    destination.password ||
    destination.pathname !== '/' ||
    destination.search ||
    destination.hash
  ) {
    return { kind: 'unavailable' };
  }
  let response: Response;
  try {
    const sts = await stsServiceTokenFrom(connection.sts, {
      audience: 'uts',
      scope: UTS_WORKFLOW_TOKEN_MINT_SCOPE,
    });
    response = await fetch(new URL(UTS_WORKFLOW_TOKENS_PATH, connection.issuer), {
      method: 'POST',
      headers: { Authorization: `Bearer ${sts}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_id: input.grantId, scope: input.scope }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    return { kind: 'unavailable' };
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error =
      typeof body === 'object' && body !== null && 'error' in body ? body.error : undefined;
    // The grant is missing, revoked, another workload's or lacks the scope.
    return (response.status === 403 && error === 'access_denied') ||
      (response.status === 400 && error === 'invalid_scope')
      ? { kind: 'refused' }
      : { kind: 'unavailable' };
  }
  const answer = WorkflowTokenResponseSchema.safeParse(body);
  if (!answer.success) return { kind: 'unavailable' };
  let claims;
  try {
    claims = UtsAccessTokenClaimsSchema.safeParse(decodeJwt(answer.data.access_token)).data;
  } catch {
    return { kind: 'unavailable' };
  }
  const now = Math.floor(Date.now() / 1000);
  if (
    answer.data.scope !== input.scope ||
    answer.data.audience !== audience ||
    claims?.iss !== connection.issuer ||
    claims.env !== connection.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== audience ||
    claims.scope !== input.scope ||
    claims.sub !== input.userId ||
    claims.sid !== input.grantId ||
    (claims.org ?? null) !== input.org ||
    claims.workflow_grant !== true ||
    claims.act?.sub !== FORGE_WORKLOAD ||
    claims.act.act !== undefined ||
    claims.req !== FORGE_WORKLOAD ||
    claims.bot_user !== undefined ||
    claims.iat > now + 30 ||
    claims.exp <= now ||
    claims.exp - claims.iat > UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS
  ) {
    return { kind: 'unavailable' };
  }
  return { kind: 'ok', token: answer.data.access_token };
}
