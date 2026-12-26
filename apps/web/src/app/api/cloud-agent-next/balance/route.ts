import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { meetsCloudAgentMinimumBalance } from '@kilocode/app-shared/cloud-agent';
import { canonicalOrganizationId } from '@kilocode/app-shared/organizations';
import {
  admitsSsoPolicy,
  interactiveSsoProof,
  NO_SSO_PROOF,
} from '@kilocode/app-shared/organizations/sso-policy';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { waitUntil } from '@vercel/functions';
import { createVerifier, type Verifier } from '@kilocode/verify';
import {
  hasInteractiveBrowserSignIn,
  KILO_WEB_CLIENT_ID,
  PERSONAL_RUNTIME_CONTROL_LIFETIME_SECONDS,
  PERSONAL_RUNTIME_CONTROL_SCOPES,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { utsEnvironmentTransport } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { queryPersonalRuntimeControlTarget } from '@kilocode/worker-utils/cloud-agent-session-access';

const continuationSchema = z.strictObject({
  operation: z.enum(['answerQuestion', 'rejectQuestion', 'answerPermission']),
  sessionId: z.string().min(1).max(255),
});

const MAX_CONTINUATION_BODY_BYTES = 4 * 1024;

let verifier: Verifier<false> | undefined;

function balanceVerifier() {
  if (verifier) return verifier;
  const config = utsEnvironmentTransport();
  if (config.status !== 'configured') return undefined;
  const { transport } = config;
  const origin = resourceOriginOf(transport.environment, CLOUD_AGENT_NEXT_AUDIENCE);
  if (!origin) return undefined;
  verifier = createVerifier({
    audience: CLOUD_AGENT_NEXT_AUDIENCE,
    environment: transport.environment,
    resourceMetadataUrl: `${origin}/.well-known/oauth-protected-resource`,
    uts: transport,
  });
  return verifier;
}

function status(code: number, headers?: HeadersInit) {
  const response = new Response(null, { status: code, headers });
  response.headers.set('cache-control', 'no-store');
  return response;
}

function unauthorized(error?: 'invalid_token') {
  const config = utsEnvironmentTransport();
  const origin =
    config.status === 'configured'
      ? resourceOriginOf(config.transport.environment, CLOUD_AGENT_NEXT_AUDIENCE)
      : null;
  const metadata =
    origin === null ? '' : `resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
  const challenge =
    error === undefined
      ? metadata === ''
        ? 'Bearer'
        : `Bearer ${metadata}`
      : metadata === ''
        ? `Bearer error="${error}"`
        : `Bearer error="${error}", ${metadata}`;
  return status(401, { 'www-authenticate': challenge });
}

export async function POST(request: Request): Promise<Response> {
  const authorization = request.headers.get('authorization');
  if (!authorization) return unauthorized();
  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_CONTINUATION_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return status(413);
  }
  const parsed = continuationSchema.safeParse(body);
  if (!parsed.success) return status(400);
  const currentVerifier = balanceVerifier();
  if (!currentVerifier) return status(503);
  const { operation, sessionId } = parsed.data;
  const result = await currentVerifier.verify(
    authorization,
    {
      issuer: 'uts',
      scope: PERSONAL_RUNTIME_CONTROL_SCOPES[operation],
      requiresSession: true,
    },
    { waitUntil }
  );
  if (!result.ok) return status(result.status, result.headers);
  if (result.credential !== 'access_token' || result.caller.kind !== 'user') {
    return unauthorized('invalid_token');
  }
  const { caller, claims } = result;
  if (
    caller.clientId !== KILO_WEB_CLIENT_ID ||
    caller.org !== null ||
    caller.actor !== null ||
    claims.req !== undefined ||
    claims.bot_user !== undefined ||
    claims.cloud_session !== sessionId ||
    claims.exp - claims.iat > PERSONAL_RUNTIME_CONTROL_LIFETIME_SECONDS ||
    !hasInteractiveBrowserSignIn(claims.amr) ||
    request.headers.has('x-kilocode-organizationid')
  )
    return status(403);
  const [user, session] = await Promise.all([
    findUserById(caller.subject),
    queryPersonalRuntimeControlTarget(db, caller.subject, sessionId),
  ]);
  if (!user || isBlockedAccount(user) || (await isUserBlacklistedByDomain(user))) {
    return unauthorized('invalid_token');
  }
  if (!session) return status(403);
  const { balance } = await getBalanceAndOrgSettings(undefined, user);
  return status(meetsCloudAgentMinimumBalance(balance) ? 204 : 402);
}

function balanceRefusal(error: string, code: number) {
  return NextResponse.json({ error }, { status: code, headers: { 'cache-control': 'no-store' } });
}

export async function GET(): Promise<
  NextResponse<{ error: string } | { balance: number; isDepleted: boolean }>
> {
  const auth = await getUserFromAuth({
    adminOnly: false,
    expectedAudience: CLOUD_AGENT_NEXT_AUDIENCE,
  });
  const { user, authFailedResponse, organizationId } = auth;

  if (authFailedResponse) return authFailedResponse;

  if (organizationId !== undefined) {
    const canonicalOrganization = canonicalOrganizationId(organizationId);
    const isSignedOrganization =
      auth.signedOrganizationId !== undefined &&
      canonicalOrganizationId(auth.signedOrganizationId) === canonicalOrganization;
    // This route authenticates control credentials without a UTS policy, and a
    // browser session carries no organization context here. A signed organization
    // binds the credential; an unbound control token must satisfy the live policy
    // with its verified WorkOS SSO provenance (or no proof if it carries none).
    if (!isSignedOrganization) {
      let policy: Awaited<ReturnType<typeof resolveEffectiveOrganizationSsoPolicy>>;
      try {
        policy = await resolveEffectiveOrganizationSsoPolicy(canonicalOrganization);
      } catch {
        return balanceRefusal('Organization SSO policy is unavailable', 503);
      }
      const ssoProof =
        auth.controlTokenSsoOrganizationId !== undefined
          ? interactiveSsoProof({
              amr: ['sso'],
              workosOrganizationId: auth.controlTokenSsoOrganizationId,
            })
          : NO_SSO_PROOF;
      if (!admitsSsoPolicy(policy, ssoProof)) {
        return balanceRefusal('This organization requires SSO sign-in', 403);
      }
    }
  }

  const { balance } = await getBalanceAndOrgSettings(organizationId, user);

  return NextResponse.json({ balance, isDepleted: balance <= 0 });
}
