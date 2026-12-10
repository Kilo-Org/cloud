import { NextResponse, type NextRequest } from 'next/server';
import * as z from 'zod';
import { and, eq } from 'drizzle-orm';
import { organization_memberships } from '@kilocode/db/schema';
import { ORGANIZATION_MODEL_AUDIENCES } from '@kilocode/app-shared/organizations';
import {
  isGatewayCiBotAccountId,
  isGatewayCiBotWorkload,
  KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
} from '@kilocode/uts-contracts';
import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify/limits';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { decodeJwt } from 'jose';
import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { handleTRPCRequest } from '@kilocode/web-shared/lib/organizations/organization-settings-route-handler';
import { addAutoRoutingModels } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { loadAvailableModelsForOrganization } from '@kilocode/web-shared/routers/organizations/organization-available-models-procedure';
import { kiloApiBearerFamily } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import { getUserFromRuntimeUtsBearer } from '@kilocode/web-shared/lib/user/server';
import { CATALOG_CACHE_HEADERS } from './catalog-cache-headers';
import { authorizeBotCatalog } from './bot-catalog-auth';
import { OrganizationFeaturesUnavailableError } from '@kilocode/web-shared/lib/ai-gateway/organization-features';
import { temporarilyUnavailableResponse } from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import {
  OrganizationIdInputSchema,
  resolveOrganizationMemberAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  getGatewayUserFromAuth,
  refuseVerifiedLegacyGatewayOrganization,
  resolveGatewayBearer,
} from './gateway-bearer';

const AudienceSchema = z.enum(ORGANIZATION_MODEL_AUDIENCES).optional();

const RUNTIME_ACTOR = 'cloud-agent-next';

function isRuntimeCatalogAttempt(authorization: string | null): boolean {
  return (
    authorization
      ?.slice(0, MAX_AUTHORIZATION_LENGTH)
      .split(',')
      .some(value => {
        const token = extractBearerToken(value);
        if (token === null || kiloApiBearerFamily(token) !== 'uts') return false;
        try {
          const { scope, client_id: clientId, req } = decodeJwt(token);
          return (
            scope === KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE ||
            clientId === RUNTIME_ACTOR ||
            req === RUNTIME_ACTOR
          );
        } catch {
          return false;
        }
      }) ?? false
  );
}

// Unverified hint only: whether the presented UTS token names an organization at
// all. It selects the bound policy below; the verifier proves the claim.
function namesSignedOrganization(authorization: string | null): boolean {
  if (authorization === null || authorization.length > MAX_AUTHORIZATION_LENGTH) return false;
  const token = extractBearerToken(authorization);
  if (token === null || kiloApiBearerFamily(token) !== 'uts') return false;
  try {
    return z.uuid().safeParse(decodeJwt(token).org).success;
  } catch {
    return false;
  }
}

// Unverified claims only select the CI bot verifier path, never admit a request.
function isCiBotCatalogAttempt(authorization: string | null): boolean {
  return (
    authorization
      ?.slice(0, MAX_AUTHORIZATION_LENGTH)
      .split(',')
      .some(value => {
        const token = extractBearerToken(value);
        if (token === null || kiloApiBearerFamily(token) !== 'uts') return false;
        try {
          const { sub, client_id: clientId, req } = decodeJwt(token);
          return (
            (typeof clientId === 'string' && isGatewayCiBotWorkload(clientId)) ||
            (typeof req === 'string' && isGatewayCiBotWorkload(req)) ||
            (typeof sub === 'string' && isGatewayCiBotAccountId(sub))
          );
        } catch {
          return false;
        }
      }) ?? false
  );
}

// The per-job CI bot's inference grant also reads its own payer's model catalog, so the Kilo
// CLI's startup catalog fetch succeeds with the same token. Same payer, member only: the
// Gateway bearer decision pins the exact workload, subject and Kilo organization, and the
// account check and catalog loader both require the bot's live membership.
async function handleCiBotCatalog(
  request: NextRequest,
  organizationId: string,
  audience: z.infer<typeof AudienceSchema>
) {
  const headers = CATALOG_CACHE_HEADERS.perCaller;
  if (audience !== undefined && audience !== 'member') {
    return NextResponse.json(
      { error: 'Unsupported CI bot catalog audience' },
      { status: 403, headers }
    );
  }
  const bearer = await resolveGatewayBearer(request.headers, 'ci-chat');
  if (bearer.kind === 'refused') {
    // Preserve the verifier's refusal as-is (in particular a 503 with its Retry-After hint),
    // only pinning the per-caller cache policy for this catalog route.
    bearer.auth.authFailedResponse.headers.set('Cache-Control', headers['Cache-Control']);
    return bearer.auth.authFailedResponse;
  }
  if (
    bearer.kind !== 'uts-ci-bot' ||
    bearer.organizationId !== KILO_CI_BOT_PAYER_ORGANIZATION_ID ||
    organizationId.toLowerCase() !== KILO_CI_BOT_PAYER_ORGANIZATION_ID
  ) {
    return NextResponse.json({ error: 'insufficient_scope' }, { status: 403, headers });
  }
  const auth = await getGatewayUserFromAuth(request.headers, bearer);
  if (!auth.user) {
    auth.authFailedResponse.headers.set('Cache-Control', headers['Cache-Control']);
    return auth.authFailedResponse;
  }
  // The CI bot grant is member-only in Cloud too: an owner/admin (or inherited) membership of the
  // payer organization is not the direct `member` role the bot was provisioned with.
  try {
    const [membership] = await readDb
      .select({ role: organization_memberships.role })
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, bearer.organizationId),
          eq(organization_memberships.kilo_user_id, auth.user.id)
        )
      )
      .limit(1);
    if (membership?.role !== 'member') {
      return NextResponse.json({ error: 'insufficient_scope' }, { status: 403, headers });
    }
  } catch {
    return NextResponse.json({ error: 'CI bot catalog unavailable' }, { status: 503, headers });
  }
  try {
    const result = await loadAvailableModelsForOrganization({
      userId: auth.user.id,
      organizationId: bearer.organizationId,
      audience: 'member',
      allowNonMember: false,
      headersList: request.headers,
      fromDb: readDb,
    });
    return NextResponse.json(
      { ...result, data: await addAutoRoutingModels(result.data) },
      { headers }
    );
  } catch (error) {
    if (error instanceof OrganizationFeaturesUnavailableError)
      return temporarilyUnavailableResponse();
    return NextResponse.json({ error: 'CI bot catalog unavailable' }, { status: 503, headers });
  }
}

async function handleRuntimeCatalog(
  request: NextRequest,
  organizationId: string,
  audience: z.infer<typeof AudienceSchema>
) {
  const headers = CATALOG_CACHE_HEADERS.perCaller;
  const auth = await getUserFromRuntimeUtsBearer(request.headers, {
    scope: KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE,
    organizationId,
    requiresSession: true,
    runtimeActor: RUNTIME_ACTOR,
  });
  if (!auth.user) {
    auth.authFailedResponse.headers.set('Cache-Control', headers['Cache-Control']);
    return auth.authFailedResponse;
  }
  if (audience !== undefined && audience !== 'member') {
    return NextResponse.json(
      { error: 'Unsupported runtime catalog audience' },
      { status: 403, headers }
    );
  }
  try {
    const result = await loadAvailableModelsForOrganization({
      userId: auth.user.id,
      organizationId,
      audience: 'member',
      allowNonMember: false,
      headersList: request.headers,
      fromDb: readDb,
    });
    return NextResponse.json(
      { ...result, data: await addAutoRoutingModels(result.data) },
      { headers }
    );
  } catch (error) {
    if (error instanceof OrganizationFeaturesUnavailableError)
      return temporarilyUnavailableResponse();
    throw error;
  }
}

export async function handleOrganizationModelsRequest(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const organizationId = (await params).id;
  const audience = AudienceSchema.safeParse(
    request.nextUrl.searchParams.get('audience') ?? undefined
  );
  if (!audience.success) {
    return NextResponse.json({ error: 'Invalid audience' }, { status: 400 });
  }
  if (isRuntimeCatalogAttempt(request.headers.get('authorization'))) {
    return handleRuntimeCatalog(request, organizationId, audience.data);
  }
  if (isCiBotCatalogAttempt(request.headers.get('authorization'))) {
    return handleCiBotCatalog(request, organizationId, audience.data);
  }
  const bot = await authorizeBotCatalog(request, {
    kind: 'organization',
    organizationId,
  });
  if (bot.kind === 'refused') return bot.response;
  if (bot.kind === 'bot') {
    if (audience.data !== undefined && audience.data !== 'member') {
      return NextResponse.json(
        { error: 'Unsupported bot catalog audience' },
        {
          status: 403,
          headers: CATALOG_CACHE_HEADERS.perCaller,
        }
      );
    }
    try {
      const result = await loadAvailableModelsForOrganization({
        userId: bot.userId,
        organizationId: bot.organizationId,
        audience: 'member',
        allowNonMember: false,
        headersList: request.headers,
        fromDb: readDb,
      });
      return NextResponse.json(
        { ...result, data: await addAutoRoutingModels(result.data) },
        { headers: CATALOG_CACHE_HEADERS.perCaller }
      );
    } catch (error) {
      if (error instanceof OrganizationFeaturesUnavailableError)
        return temporarilyUnavailableResponse();
      return NextResponse.json(
        { error: 'Bot catalog unavailable' },
        {
          status: 503,
          headers: CATALOG_CACHE_HEADERS.perCaller,
        }
      );
    }
  }
  return handleTRPCRequest<OpenRouterModelsResponse>(
    request,
    async caller => {
      const result = await caller.organizations.settings.listAvailableModels({
        organizationId,
        audience: audience.data,
      });
      return {
        ...result,
        data: await addAutoRoutingModels(result.data),
      };
    },
    // A signed organization binds the token to the path organization, as on the
    // other organization routes. A personal token (the mobile app's grant)
    // carries none: it reaches the procedure without one and its membership
    // check decides.
    {
      scope: KILO_API_UTS_SCOPES.organizationsRead,
      ...(namesSignedOrganization(request.headers.get('authorization')) && { organizationId }),
    },
    async ctx => {
      if (!ctx.authViaToken || ctx.userBearerFamily === 'uts') return;
      if (!request.headers.get(ORGANIZATION_ID_HEADER)?.trim()) return;
      const target = OrganizationIdInputSchema.safeParse({ organizationId });
      if (!target.success) return;
      // Context auth checked its selected payer, which need not be the catalog target.
      if (ctx.organizationId?.toLowerCase() !== target.data.organizationId) {
        await resolveOrganizationMemberAccess(ctx, target.data.organizationId);
      }
      const refusal = await refuseVerifiedLegacyGatewayOrganization(target.data.organizationId);
      return refusal?.authFailedResponse;
    }
  );
}
