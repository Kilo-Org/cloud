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
  KILO_GATEWAY_INFERENCE_SCOPE,
} from '@kilocode/uts-contracts';
import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { handleOrganizationCatalogRequest } from '@kilocode/web-shared/lib/organizations/organization-settings-route-handler';
import { loadOrganizationModelCatalog } from './organization-model-catalog';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { loadAvailableModelsForOrganization } from '@kilocode/web-shared/routers/organizations/organization-available-models-procedure';
import { getUserFromRuntimeUtsBearer } from '@kilocode/web-shared/lib/user/server';
import { CATALOG_CACHE_HEADERS } from './catalog-cache-headers';
import { matchAuthorizationBearer } from './catalog-bearer-attempt';
import { authorizeBotCatalog } from './bot-catalog-auth';
import { getGatewayUserFromAuth, resolveGatewayBearer } from './gateway-bearer';

const AudienceSchema = z.enum(ORGANIZATION_MODEL_AUDIENCES).optional();

const RUNTIME_ACTOR = 'cloud-agent-next';

// Unverified claims only select the bot-runtime verifier path, never admit a request.
function isBotRuntimeCatalogAttempt(authorization: string | null): boolean {
  return Boolean(
    matchAuthorizationBearer(
      authorization,
      ({
        scope,
        req,
        workflow_grant: workflowGrant,
        workflow_root: workflowRoot,
        automation_runtime: automationRuntime,
      }) =>
        scope === KILO_GATEWAY_INFERENCE_SCOPE &&
        req === RUNTIME_ACTOR &&
        workflowGrant === true &&
        typeof workflowRoot === 'string' &&
        automationRuntime !== true,
      { utsOnly: true }
    )
  );
}

function isRuntimeCatalogAttempt(authorization: string | null): boolean {
  return Boolean(
    matchAuthorizationBearer(
      authorization,
      ({ scope, client_id: clientId, req }) =>
        scope === KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE ||
        clientId === RUNTIME_ACTOR ||
        req === RUNTIME_ACTOR,
      { utsOnly: true }
    )
  );
}

// Unverified hint only: whether the presented UTS token names an organization at
// all. It selects the bound policy below; the verifier proves the claim.
function namesSignedOrganization(authorization: string | null): boolean {
  return Boolean(
    matchAuthorizationBearer(authorization, ({ org }) => z.uuid().safeParse(org).success, {
      utsOnly: true,
      fragments: false,
    })
  );
}

// Unverified claims only select the CI bot verifier path, never admit a request.
function isCiBotCatalogAttempt(authorization: string | null): boolean {
  return Boolean(
    matchAuthorizationBearer(
      authorization,
      ({ sub, client_id: clientId, req }) =>
        (typeof clientId === 'string' && isGatewayCiBotWorkload(clientId)) ||
        (typeof req === 'string' && isGatewayCiBotWorkload(req)) ||
        (typeof sub === 'string' && isGatewayCiBotAccountId(sub)),
      { utsOnly: true }
    )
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
  const catalogOrganizationId = bearer.organizationId;
  try {
    const result = await loadOrganizationModelCatalog(
      () =>
        loadAvailableModelsForOrganization({
          userId: auth.user.id,
          organizationId: catalogOrganizationId,
          audience: 'member',
          allowNonMember: false,
          headersList: request.headers,
          fromDb: readDb,
        }),
      { userId: auth.user.id, organizationId: catalogOrganizationId }
    );
    return NextResponse.json(result, { headers });
  } catch {
    return NextResponse.json({ error: 'CI bot catalog unavailable' }, { status: 503, headers });
  }
}

async function handleBotRuntimeCatalog(
  request: NextRequest,
  organizationId: string,
  audience: z.infer<typeof AudienceSchema>
) {
  const headers = CATALOG_CACHE_HEADERS.perCaller;
  if (audience !== undefined && audience !== 'member') {
    return NextResponse.json(
      { error: 'Unsupported bot runtime catalog audience' },
      { status: 403, headers }
    );
  }
  const bearer = await resolveGatewayBearer(request.headers, 'catalog');
  if (bearer.kind === 'refused') {
    bearer.auth.authFailedResponse.headers.set('Cache-Control', headers['Cache-Control']);
    return bearer.auth.authFailedResponse;
  }
  if (
    bearer.kind !== 'uts-bot-runtime' ||
    bearer.organizationId === null ||
    bearer.organizationId !== organizationId.toLowerCase()
  ) {
    return NextResponse.json({ error: 'insufficient_scope' }, { status: 403, headers });
  }
  const auth = await getGatewayUserFromAuth(request.headers, bearer);
  if (!auth.user) {
    auth.authFailedResponse.headers.set('Cache-Control', headers['Cache-Control']);
    return auth.authFailedResponse;
  }
  const catalogOrganizationId = bearer.organizationId;
  try {
    const result = await loadOrganizationModelCatalog(
      () =>
        loadAvailableModelsForOrganization({
          userId: auth.user.id,
          organizationId: catalogOrganizationId,
          audience: 'member',
          allowNonMember: false,
          headersList: request.headers,
          fromDb: readDb,
        }),
      { userId: auth.user.id, organizationId: catalogOrganizationId }
    );
    return NextResponse.json(result, { headers });
  } catch {
    return NextResponse.json(
      { error: 'Bot runtime catalog unavailable' },
      { status: 503, headers }
    );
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
  const result = await loadOrganizationModelCatalog(
    () =>
      loadAvailableModelsForOrganization({
        userId: auth.user.id,
        organizationId,
        audience: 'member',
        allowNonMember: false,
        headersList: request.headers,
        fromDb: readDb,
      }),
    { userId: auth.user.id, organizationId }
  );
  return NextResponse.json(result, { headers });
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
  if (isBotRuntimeCatalogAttempt(request.headers.get('authorization'))) {
    return handleBotRuntimeCatalog(request, organizationId, audience.data);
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
      const result = await loadOrganizationModelCatalog(
        () =>
          loadAvailableModelsForOrganization({
            userId: bot.userId,
            organizationId: bot.organizationId,
            audience: 'member',
            allowNonMember: false,
            headersList: request.headers,
            fromDb: readDb,
          }),
        { userId: bot.userId, organizationId: bot.organizationId }
      );
      return NextResponse.json(result, { headers: CATALOG_CACHE_HEADERS.perCaller });
    } catch {
      return NextResponse.json(
        { error: 'Bot catalog unavailable' },
        {
          status: 503,
          headers: CATALOG_CACHE_HEADERS.perCaller,
        }
      );
    }
  }
  return handleOrganizationCatalogRequest<OpenRouterModelsResponse>(
    request,
    async (caller, ctx) => {
      return loadOrganizationModelCatalog(
        () =>
          caller.organizations.settings.listAvailableModels({
            organizationId,
            audience: audience.data,
          }),
        { userId: ctx.user.id, organizationId }
      );
    },
    // A signed organization binds the token to the path organization, as on the
    // other organization routes. A personal token (the mobile app's grant)
    // carries none: it reaches the procedure without one and its membership
    // check decides.
    {
      scope: KILO_API_UTS_SCOPES.organizationsRead,
      ...(namesSignedOrganization(request.headers.get('authorization')) && { organizationId }),
    }
  );
}
