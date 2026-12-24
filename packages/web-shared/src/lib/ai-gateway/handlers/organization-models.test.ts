import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { handleOrganizationCatalogRequest } from '@kilocode/web-shared/lib/organizations/organization-settings-route-handler';
import { KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE } from '@kilocode/uts-contracts';
import { getAutoSmallModelOverrideForCatalog } from '@kilocode/web-shared/lib/ai-gateway/auto-small-model-override';
import { handleOrganizationModelsRequest } from './organization-models';

jest.mock('@kilocode/web-shared/lib/organizations/organization-settings-route-handler', () => ({
  handleOrganizationCatalogRequest: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-small-model-override', () => ({
  getAutoSmallModelOverrideForCatalog: jest.fn(async () => ({
    override: null,
    lookupSucceeded: true,
  })),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache', () => ({
  getCachedRoutingTable: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-model/resolution', () => ({
  getAutoFreeCandidates: jest.fn(),
}));
jest.mock('./gateway-bearer', () => ({
  resolveGatewayBearer: jest.fn(),
  getGatewayUserFromAuth: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const limit = jest.fn(async () => [] as Array<{ role: string }>);
  const chain = { from: () => chain, where: () => chain, limit };
  const select = jest.fn(() => chain);
  return { readDb: { select, __limit: limit }, db: { select } };
});
jest.mock(
  '@kilocode/web-shared/routers/organizations/organization-available-models-procedure',
  () => ({
    loadAvailableModelsForOrganization: jest.fn(async () => ({ data: [] })),
  })
);

const mockedHandleTRPCRequest = jest.mocked(handleOrganizationCatalogRequest);
const { getCachedRoutingTable } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache'
);
const { getAutoFreeCandidates } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/auto-model/resolution'
);
const mockedGetCachedRoutingTable = jest.mocked(getCachedRoutingTable);
const mockedGetAutoFreeCandidates = jest.mocked(getAutoFreeCandidates);
const listAvailableModels = jest.fn();
const { resolveGatewayBearer, getGatewayUserFromAuth } = jest.requireMock('./gateway-bearer') as {
  resolveGatewayBearer: jest.Mock;
  getGatewayUserFromAuth: jest.Mock;
};
const { loadAvailableModelsForOrganization } = jest.requireMock(
  '@kilocode/web-shared/routers/organizations/organization-available-models-procedure'
) as { loadAvailableModelsForOrganization: jest.Mock };
const { readDb } = jest.requireMock('@kilocode/web-shared/lib/drizzle') as {
  readDb: { select: jest.Mock; __limit: jest.Mock };
};
const KILO_ORG = '9d278969-5453-4ae3-a51f-a8d2274a7b56';
function ciBotRequest() {
  const header = Buffer.from('{"alg":"EdDSA","typ":"at+jwt"}').toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      client_id: 'ci-kilocode-docs-sync',
      req: 'ci-kilocode-docs-sync',
      sub: 'bot-internal-ci-kilocode-docs-sync',
      scope: 'kilo-gateway:inference',
    })
  ).toString('base64url');
  return request({ authorization: `Bearer ${header}.${payload}.signature` });
}
function admitCiBotAs(role: string | null) {
  resolveGatewayBearer.mockResolvedValue({
    kind: 'uts-ci-bot',
    subject: 'bot-internal-ci-kilocode-docs-sync',
    organizationId: KILO_ORG,
  });
  getGatewayUserFromAuth.mockResolvedValue({
    user: { id: 'bot-internal-ci-kilocode-docs-sync' },
    authFailedResponse: null,
  });
  const chain = { from: () => chain, where: () => chain, limit: readDb.__limit };
  readDb.select.mockImplementation(() => chain);
  readDb.__limit.mockResolvedValue(role === null ? [] : [{ role }]);
  loadAvailableModelsForOrganization.mockResolvedValue({ data: [] });
}

function makeModel(id: string): OpenRouterCatalogModel {
  return {
    id,
    name: id,
    created: 0,
    description: '',
    architecture: {
      input_modalities: ['text'],
      output_modalities: ['text'],
      tokenizer: 'test',
    },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0', completion: '0' },
    context_length: 0,
    supported_parameters: ['tools'],
  };
}

function request(headers?: Record<string, string>, search = '') {
  return new NextRequest(`http://localhost:3000/api/organizations/org-1/models${search}`, {
    headers,
  });
}

describe('GET /api/organizations/[id]/models', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockedGetCachedRoutingTable.mockResolvedValue(null);
    mockedGetAutoFreeCandidates.mockResolvedValue([]);
    jest
      .mocked(getAutoSmallModelOverrideForCatalog)
      .mockResolvedValue({ override: null, lookupSucceeded: true });
    mockedHandleTRPCRequest.mockImplementation(async (request, handler) => {
      const result = await handler(
        { organizations: { settings: { listAvailableModels } } } as never,
        { user: { id: 'user-1' } } as never
      );
      return NextResponse.json(result);
    });
  });

  test('annotates the organization catalog with auto-routing choices', async () => {
    const efficientModel = makeModel('kilo-auto/efficient');
    const allowedModel = makeModel('openai/gpt-5.4-mini');
    const deniedModel = 'anthropic/claude-opus-4.8';
    listAvailableModels.mockResolvedValue({
      data: [efficientModel, allowedModel],
    });
    mockedGetCachedRoutingTable.mockResolvedValue({
      routes: {
        'implementation/code_generation': [{ model: allowedModel.id }, { model: deniedModel }],
      },
    } as never);

    const response = await handleOrganizationModelsRequest(request(), {
      params: Promise.resolve({ id: 'org-1' }),
    });

    // Candidates outside the organization catalog (e.g. deny-listed) must not appear.
    expect(listAvailableModels).toHaveBeenCalledWith({
      organizationId: 'org-1',
    });
    // The route takes a UTS bearer for the organization's catalog read, not only the legacy one.
    // A request naming no signed organization (a personal token) is admitted
    // on the scope alone; the procedure's membership check decides.
    expect(mockedHandleTRPCRequest).toHaveBeenCalledWith(expect.anything(), expect.any(Function), {
      scope: 'kilo-api:organizations.read',
    });
    await expect(response.json()).resolves.toEqual({
      data: [{ ...efficientModel, autoRouting: { models: [allowedModel.id] } }, allowedModel],
    });
  });

  test('advertises the caller’s small model override', async () => {
    const small = makeModel('kilo-auto/small');
    const chosen = makeModel('vendor/chosen');
    listAvailableModels.mockResolvedValue({ data: [small, chosen] });
    jest
      .mocked(getAutoSmallModelOverrideForCatalog)
      .mockResolvedValue({ override: chosen.id, lookupSucceeded: true });

    const response = await handleOrganizationModelsRequest(request(), {
      params: Promise.resolve({ id: 'org-1' }),
    });

    expect(getAutoSmallModelOverrideForCatalog).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
    });
    await expect(response.json()).resolves.toEqual({
      data: [{ ...small, autoRouting: { models: [chosen.id] } }, chosen],
    });
  });

  test('binds the bearer policy to the path organization for a signed-organization token', async () => {
    listAvailableModels.mockResolvedValue({ data: [] });
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const token = `${segment({ alg: 'EdDSA', typ: 'at+jwt' })}.${segment({ org: organizationId })}.signature`;

    await handleOrganizationModelsRequest(
      new NextRequest(`http://localhost:3000/api/organizations/${organizationId}/models`, {
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({ id: organizationId }) }
    );

    expect(mockedHandleTRPCRequest).toHaveBeenCalledWith(expect.anything(), expect.any(Function), {
      scope: 'kilo-api:organizations.read',
      organizationId,
    });
  });

  test('preserves organization custom routers for both organization target pickers', async () => {
    const model = makeModel('openai/gpt-5.4-mini');
    const router = {
      ...makeModel('kilo-auto/custom/org/coding'),
      autoRouting: { models: [model.id] },
    };
    listAvailableModels.mockResolvedValue({ data: [model, router] });

    const response = await handleOrganizationModelsRequest(request(), {
      params: Promise.resolve({ id: 'org-1' }),
    });

    expect(listAvailableModels).toHaveBeenCalledWith({ organizationId: 'org-1' });
    await expect(response.json()).resolves.toEqual({ data: [model, router] });
  });

  test('returns the catalog unchanged when auto models are absent', async () => {
    const model = makeModel('openai/gpt-5.4-mini');
    listAvailableModels.mockResolvedValue({ data: [model] });

    const response = await handleOrganizationModelsRequest(request(), {
      params: Promise.resolve({ id: 'org-1' }),
    });

    await expect(response.json()).resolves.toEqual({ data: [model] });
    expect(mockedGetCachedRoutingTable).not.toHaveBeenCalled();
    expect(mockedGetAutoFreeCandidates).not.toHaveBeenCalled();
  });

  test('passes the shared-services audience to the catalog', async () => {
    listAvailableModels.mockResolvedValue({ data: [] });

    await handleOrganizationModelsRequest(request(undefined, '?audience=shared_services'), {
      params: Promise.resolve({ id: 'org-1' }),
    });

    expect(listAvailableModels).toHaveBeenCalledWith({
      organizationId: 'org-1',
      audience: 'shared_services',
    });
  });

  test('rejects an unknown audience', async () => {
    const response = await handleOrganizationModelsRequest(request(undefined, '?audience=bot'), {
      params: Promise.resolve({ id: 'org-1' }),
    });

    expect(response.status).toBe(400);
    expect(listAvailableModels).not.toHaveBeenCalled();
  });

  test('a runtime credential never falls back to the legacy catalog', async () => {
    const header = Buffer.from('{"alg":"EdDSA","typ":"at+jwt"}').toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ scope: KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE })
    ).toString('base64url');
    const response = await handleOrganizationModelsRequest(
      request({ authorization: `Bearer ${header}.${payload}.signature` }),
      { params: Promise.resolve({ id: 'org-1' }) }
    );
    // The runtime catalog no longer has an accept switch: an unverifiable runtime credential
    // fails closed instead of reading the legacy catalog.
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(mockedHandleTRPCRequest).not.toHaveBeenCalled();
  });

  test('an unverified CI bot credential is refused and never falls through to the legacy catalog', async () => {
    resolveGatewayBearer.mockResolvedValue({
      kind: 'refused',
      auth: {
        authFailedResponse: NextResponse.json({ error: 'insufficient_scope' }, { status: 403 }),
      },
    });
    const response = await handleOrganizationModelsRequest(ciBotRequest(), {
      params: Promise.resolve({ id: KILO_ORG }),
    });
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(mockedHandleTRPCRequest).not.toHaveBeenCalled();
    expect(listAvailableModels).not.toHaveBeenCalled();
  });

  test('a verifier outage stays a 503 with its Retry-After and the per-caller cache policy', async () => {
    resolveGatewayBearer.mockResolvedValue({
      kind: 'refused',
      auth: {
        authFailedResponse: NextResponse.json(
          { error: 'temporarily_unavailable' },
          { status: 503, headers: { 'retry-after': '60' } }
        ),
      },
    });
    const response = await handleOrganizationModelsRequest(ciBotRequest(), {
      params: Promise.resolve({ id: KILO_ORG }),
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(loadAvailableModelsForOrganization).not.toHaveBeenCalled();
    expect(mockedHandleTRPCRequest).not.toHaveBeenCalled();
  });

  test('a CI bot with the literal member role reads its payer catalog', async () => {
    admitCiBotAs('member');
    const response = await handleOrganizationModelsRequest(ciBotRequest(), {
      params: Promise.resolve({ id: KILO_ORG }),
    });
    expect(response.status).toBe(200);
    expect(loadAvailableModelsForOrganization).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'bot-internal-ci-kilocode-docs-sync',
        organizationId: KILO_ORG,
        audience: 'member',
        allowNonMember: false,
      })
    );
    expect(mockedHandleTRPCRequest).not.toHaveBeenCalled();
  });

  test('returns a retryable catalog error when the CI bot catalog loader fails', async () => {
    admitCiBotAs('member');
    loadAvailableModelsForOrganization.mockRejectedValueOnce(new Error('catalog unavailable'));
    const response = await handleOrganizationModelsRequest(ciBotRequest(), {
      params: Promise.resolve({ id: KILO_ORG }),
    });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'CI bot catalog unavailable' });
  });

  test.each(['owner', 'admin', null])(
    'a CI bot whose Cloud role is %s is refused the payer catalog',
    async role => {
      admitCiBotAs(role);
      const response = await handleOrganizationModelsRequest(ciBotRequest(), {
        params: Promise.resolve({ id: KILO_ORG }),
      });
      expect(response.status).toBe(403);
      expect(loadAvailableModelsForOrganization).not.toHaveBeenCalled();
      expect(mockedHandleTRPCRequest).not.toHaveBeenCalled();
    }
  );

  function botRuntimeRequest(search = '') {
    const header = Buffer.from('{"alg":"EdDSA","typ":"at+jwt"}').toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        client_id: 'kilo-web',
        req: 'cloud-agent-next',
        sub: 'user-1',
        scope: 'kilo-gateway:inference',
        workflow_grant: true,
        workflow_root: '11111111-1111-4111-8111-111111111111',
      })
    ).toString('base64url');
    return request({ authorization: `Bearer ${header}.${payload}.signature` }, search);
  }

  test('an attested org-scoped bot-runtime lease reads its bound organization catalog', async () => {
    resolveGatewayBearer.mockResolvedValue({
      kind: 'uts-bot-runtime',
      subject: 'user-1',
      organizationId: KILO_ORG,
      leaseId: '22222222-2222-4222-8222-222222222222',
      target: 'workspace_22222222-2222-4222-8222-222222222222',
      purpose: 'github-bot',
    });
    getGatewayUserFromAuth.mockResolvedValue({
      user: { id: 'user-1' },
      authFailedResponse: null,
    });
    loadAvailableModelsForOrganization.mockResolvedValue({ data: [makeModel('openai/gpt-5.4')] });

    const response = await handleOrganizationModelsRequest(botRuntimeRequest(), {
      params: Promise.resolve({ id: KILO_ORG }),
    });

    expect(response.status).toBe(200);
    expect(resolveGatewayBearer).toHaveBeenCalledWith(expect.any(Headers), 'catalog');
    expect(loadAvailableModelsForOrganization).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        organizationId: KILO_ORG,
        audience: 'member',
        allowNonMember: false,
      })
    );
    expect(mockedHandleTRPCRequest).not.toHaveBeenCalled();
  });

  test('refuses a bot-runtime lease for a different organization, personal lease, or non-member audience', async () => {
    resolveGatewayBearer.mockResolvedValue({
      kind: 'uts-bot-runtime',
      subject: 'user-1',
      organizationId: KILO_ORG,
      leaseId: '22222222-2222-4222-8222-222222222222',
      target: 'workspace_22222222-2222-4222-8222-222222222222',
    });

    const wrongOrg = await handleOrganizationModelsRequest(botRuntimeRequest(), {
      params: Promise.resolve({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
    });
    expect(wrongOrg.status).toBe(403);

    const sharedServicesAudience = await handleOrganizationModelsRequest(
      botRuntimeRequest('?audience=shared_services'),
      { params: Promise.resolve({ id: KILO_ORG }) }
    );
    expect(sharedServicesAudience.status).toBe(403);

    resolveGatewayBearer.mockResolvedValue({
      kind: 'uts-bot-runtime',
      subject: 'user-1',
      organizationId: null,
      leaseId: '22222222-2222-4222-8222-222222222222',
      target: 'workspace_22222222-2222-4222-8222-222222222222',
    });
    const personal = await handleOrganizationModelsRequest(botRuntimeRequest(), {
      params: Promise.resolve({ id: KILO_ORG }),
    });
    expect(personal.status).toBe(403);
    expect(loadAvailableModelsForOrganization).not.toHaveBeenCalled();
  });

  test('refuses an unattested bot-runtime lease on the organization catalog', async () => {
    resolveGatewayBearer.mockResolvedValue({
      kind: 'uts-bot-runtime',
      subject: 'user-1',
      organizationId: KILO_ORG,
      leaseId: '22222222-2222-4222-8222-222222222222',
      target: 'workspace_22222222-2222-4222-8222-222222222222',
    });
    getGatewayUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json({ error: 'access_denied' }, { status: 403 }),
    });

    const response = await handleOrganizationModelsRequest(botRuntimeRequest(), {
      params: Promise.resolve({ id: KILO_ORG }),
    });
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(loadAvailableModelsForOrganization).not.toHaveBeenCalled();
  });
});
