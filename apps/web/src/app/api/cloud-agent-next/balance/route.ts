import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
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
import { db } from '@kilocode/web-shared/lib/drizzle';
import { queryPersonalRuntimeControlTarget } from '@kilocode/worker-utils/cloud-agent-session-access';

const continuationSchema = z.strictObject({
  operation: z.enum(['answerQuestion', 'rejectQuestion', 'answerPermission']),
  sessionId: z.string().min(1).max(255),
});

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

export async function POST(request: Request): Promise<Response> {
  const authorization = request.headers.get('authorization');
  if (!authorization) return status(401);
  const parsed = continuationSchema.safeParse(await request.json().catch(() => null));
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
  if (result.credential !== 'access_token' || result.caller.kind !== 'user') return status(401);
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
  if (!user || user.blocked_at || user.blocked_reason) return status(401);
  if (!session) return status(403);
  const { balance } = await getBalanceAndOrgSettings(undefined, user);
  return status(balance >= 1 ? 204 : 402);
}

export async function GET(): Promise<
  NextResponse<{ error: string } | { balance: number; isDepleted: boolean }>
> {
  const { user, authFailedResponse, organizationId } = await getUserFromAuth({
    adminOnly: false,
    expectedAudience: CLOUD_AGENT_NEXT_AUDIENCE,
  });

  if (authFailedResponse) return authFailedResponse;

  const { balance } = await getBalanceAndOrgSettings(organizationId, user);

  return NextResponse.json({ balance, isDepleted: balance <= 0 });
}
