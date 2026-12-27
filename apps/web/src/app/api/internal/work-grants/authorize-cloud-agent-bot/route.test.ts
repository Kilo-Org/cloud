import {
  cli_sessions_v2,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_bot_grants,
  platform_integrations,
} from '@kilocode/db/schema';
import { customRouterModelId } from '@kilocode/auto-routing-contracts';
import { JWKS_PATH, LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { listUsableCustomRouters } from '@kilocode/web-shared/lib/ai-gateway/custom-routers';
import { isGatewayModelAvailable } from '@kilocode/web-shared/lib/ai-gateway/handlers/model-validation';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { queryAccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type * as BotGrants from '@/lib/bot-grants';
import type * as BalanceCheckEligibility from '@/lib/cloud-agent-next/balance-check-eligibility';
import type * as ModelValidation from '@kilocode/web-shared/lib/ai-gateway/handlers/model-validation';
import type * as CloudAgentSessionAccess from '@kilocode/worker-utils/cloud-agent-session-access';
import type * as FindUserById from '@kilocode/web-shared/lib/user/find-user-by-id';
import { validateBotGrantPayer } from '@/lib/bot-grants';
import { computeCloudAgentNextBalanceCheckEligibility } from '@/lib/cloud-agent-next/balance-check-eligibility';
import { eq } from 'drizzle-orm';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  STS_URL: 'http://localhost:8825',
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/providers/openrouter'),
  getEnhancedOpenRouterModels: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-routers', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/custom-routers'),
  listUsableCustomRouters: jest.fn(),
}));
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => ({
    ...jest.requireActual(
      '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server'
    ),
    getProviderSlugsForModel: async () => new Set(['fixture-provider']),
  })
);
jest.mock('@/lib/bot-grants', () => {
  const actual = jest.requireActual<typeof BotGrants>('@/lib/bot-grants');
  return { ...actual, validateBotGrantPayer: jest.fn(actual.validateBotGrantPayer) };
});
jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => {
  const actual = jest.requireActual<typeof BalanceCheckEligibility>(
    '@/lib/cloud-agent-next/balance-check-eligibility'
  );
  return {
    ...actual,
    computeCloudAgentNextBalanceCheckEligibility: jest.fn(
      actual.computeCloudAgentNextBalanceCheckEligibility
    ),
  };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/handlers/model-validation', () => {
  const actual = jest.requireActual<typeof ModelValidation>(
    '@kilocode/web-shared/lib/ai-gateway/handlers/model-validation'
  );
  return { ...actual, isGatewayModelAvailable: jest.fn(actual.isGatewayModelAvailable) };
});
jest.mock('@kilocode/worker-utils/cloud-agent-session-access', () => {
  const actual = jest.requireActual<typeof CloudAgentSessionAccess>(
    '@kilocode/worker-utils/cloud-agent-session-access'
  );
  return {
    ...actual,
    queryAccessibleCloudAgentSession: jest.fn(actual.queryAccessibleCloudAgentSession),
  };
});
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => {
  const actual = jest.requireActual<typeof FindUserById>(
    '@kilocode/web-shared/lib/user/find-user-by-id'
  );
  return { ...actual, findUserById: jest.fn(actual.findUserById) };
});

const url = 'http://localhost:3000/api/internal/work-grants/authorize-cloud-agent-bot';
const subject = crypto.randomUUID();
const organizationId = crypto.randomUUID();
const integrationId = crypto.randomUUID();
const grantId = crypto.randomUUID();
const sessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`;
const cloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
const body = {
  subject,
  organizationId: null,
  target: `installation:${integrationId}`,
  grantId,
  cloudAgentSessionId,
  phase: 'prepare',
  purpose: 'slack-bot',
  modelId: 'fixture/free:free',
};
const scope = 'web:cloud-agent-bot.authorize';
let key: CryptoKey;
let signed: string;

async function token(
  workload = 'cloud-agent-next',
  tokenScope = scope,
  issuer: string = LOCAL_STS_ISSUER
) {
  return new SignJWT({ client_id: workload, req: workload, env: 'development', scope: tokenScope })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: 'bot-admission-fixture' })
    .setIssuer(issuer)
    .setSubject(`service:${workload}`)
    .setAudience('web')
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
}

async function check(overrides: Record<string, unknown> = {}, bearer = signed) {
  return (
    await POST(
      new Request(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ ...body, ...overrides }),
      })
    )
  ).status;
}
beforeAll(async () => {
  jest.replaceProperty(process, 'env', { ...process.env });
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  jest.mocked(listUsableCustomRouters).mockResolvedValue([]);
  jest.mocked(getEnhancedOpenRouterModels).mockResolvedValue({
    data: [
      {
        id: body.modelId,
        name: 'Fixture model',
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
      },
    ],
  });
  const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  key = pair.privateKey;
  signed = await token();
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'bot-admission-fixture', alg: 'EdDSA' };
  jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const destination = input instanceof Request ? input.url : String(input);
    if (destination !== `${LOCAL_STS_ISSUER}${JWKS_PATH}`) {
      throw new Error('Unexpected fixture destination');
    }
    return Response.json({ keys: [jwk] });
  });
  await insertTestUser({ id: subject });
  await db.insert(organizations).values({
    id: organizationId,
    name: 'Bot admission fixture',
    plan: 'enterprise',
  });
  await db.insert(organization_memberships).values({
    organization_id: organizationId,
    kilo_user_id: subject,
    role: 'member',
  });
  await db.insert(platform_integrations).values({
    id: integrationId,
    platform: 'slack',
    owned_by_user_id: subject,
    integration_type: 'oauth',
    integration_status: 'active',
    platform_installation_id: 'T-fixture',
  });
  await db.insert(platform_bot_grants).values({
    grant_id: grantId,
    environment: 'development',
    platform: 'slack',
    platform_integration_id: integrationId,
    provider_installation_id: 'T-fixture',
    provider_account_id: 'U-fixture',
    kilo_user_id: subject,
  });
});

afterAll(() => jest.restoreAllMocks());

it('admits only the signed Worker credential for the exact scope and issuer', async () => {
  expect(await check()).toBe(204);
  expect(await check({}, await token('web'))).toBe(403);
  expect(await check({}, await token('cloud-agent-next', 'web:bot-session.callback'))).toBe(403);
  expect(await check({}, await token('cloud-agent-next', scope, 'https://issuer.invalid'))).toBe(
    401
  );
  expect(await check({}, 'not-an-STS-credential')).toBe(401);
});

it('uses the payer joined by grant validation instead of a separate user lookup', async () => {
  jest.mocked(validateBotGrantPayer).mockClear();
  jest.mocked(findUserById).mockClear();
  expect(await check()).toBe(204);
  expect(validateBotGrantPayer).toHaveBeenCalledTimes(1);
  expect(findUserById).not.toHaveBeenCalled();
});

it('runs the independent read-only admission checks concurrently', async () => {
  const gate = Promise.withResolvers<void>();
  let started = 0;
  // The fourth arrival is the overlap signal; a wall-clock deadline here would
  // flake under load. The Jest test timeout bounds a sequential implementation.
  const arrive = async <T>(value: T): Promise<T> => {
    started += 1;
    if (started === 4) gate.resolve();
    await gate.promise;
    return value;
  };
  jest
    .mocked(validateBotGrantPayer)
    .mockImplementationOnce(() =>
      arrive({ id: subject } as NonNullable<Awaited<ReturnType<typeof validateBotGrantPayer>>>)
    );
  jest
    .mocked(queryAccessibleCloudAgentSession)
    .mockImplementationOnce(() => arrive({ kiloSessionId: sessionId, organizationId: null }));
  jest.mocked(isGatewayModelAvailable).mockImplementationOnce(() => arrive(true));
  jest
    .mocked(computeCloudAgentNextBalanceCheckEligibility)
    .mockImplementationOnce(() => arrive({ isFree: true, hasUserByokAvailable: false }));
  expect(await check({ phase: 'initiate' })).toBe(204);
  expect(started).toBe(4);
});

it('keeps earlier authorization refusals ahead of later dependency failures', async () => {
  jest.mocked(validateBotGrantPayer).mockResolvedValueOnce(null);
  jest
    .mocked(queryAccessibleCloudAgentSession)
    .mockRejectedValueOnce(new Error('session store unavailable'));
  jest
    .mocked(isGatewayModelAvailable)
    .mockRejectedValueOnce(new Error('model catalog unavailable'));
  jest
    .mocked(computeCloudAgentNextBalanceCheckEligibility)
    .mockRejectedValueOnce(new Error('eligibility unavailable'));
  expect(await check({ phase: 'initiate' })).toBe(403);

  jest
    .mocked(validateBotGrantPayer)
    .mockResolvedValueOnce({ id: subject } as NonNullable<
      Awaited<ReturnType<typeof validateBotGrantPayer>>
    >);
  jest.mocked(queryAccessibleCloudAgentSession).mockResolvedValueOnce(null);
  jest
    .mocked(isGatewayModelAvailable)
    .mockRejectedValueOnce(new Error('model catalog unavailable'));
  jest
    .mocked(computeCloudAgentNextBalanceCheckEligibility)
    .mockRejectedValueOnce(new Error('eligibility unavailable'));
  expect(await check({ phase: 'initiate' })).toBe(403);
});

it('answers a refused credential with the verifier challenge for this route', async () => {
  const response = await POST(
    new Request(url, {
      method: 'POST',
      headers: { authorization: 'Bearer not-an-STS-credential' },
      body: JSON.stringify(body),
    })
  );
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toContain(
    'resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/api/internal"'
  );
});

it('refuses cross-grant, cross-tenant, purpose, payer, and missing-model substitutions', async () => {
  for (const change of [
    { grantId: crypto.randomUUID() },
    { target: `installation:${crypto.randomUUID()}` },
    { target: `installation:${integrationId.toUpperCase()}` },
    {
      cloudAgentSessionId: `workspace_${cloudAgentSessionId
        .slice('workspace_'.length)
        .toUpperCase()}`,
    },
    { subject: crypto.randomUUID() },
    { organizationId },
    { purpose: 'github-bot' },
    { payer: subject },
    { modelId: 'fixture/absent:free' },
    { modelId: undefined },
  ]) {
    expect(await check(change)).toBe(403);
  }
});

it('checks exact session ownership before initiation and checks the linked balance for command continuations', async () => {
  expect(await check({ phase: 'initiate' })).toBe(403);
  const other = await insertTestUser({ id: crypto.randomUUID() });
  await db.insert(cli_sessions_v2).values({
    session_id: sessionId,
    cloud_agent_session_id: cloudAgentSessionId,
    kilo_user_id: subject,
    organization_id: organizationId,
    title: 'Bot admission fixture',
  });
  try {
    expect(await check({ phase: 'initiate' })).toBe(403);
    await db
      .update(cli_sessions_v2)
      .set({ organization_id: null, kilo_user_id: other.id })
      .where(eq(cli_sessions_v2.session_id, sessionId));
    expect(await check({ phase: 'initiate' })).toBe(403);
    await db
      .update(cli_sessions_v2)
      .set({ kilo_user_id: subject })
      .where(eq(cli_sessions_v2.session_id, sessionId));
    expect(await check({ phase: 'initiate' })).toBe(204);
    expect(await check({ phase: 'continue', modelId: undefined })).toBe(402);
    await db
      .update(kilocode_users)
      .set({ total_microdollars_acquired: 1_000_000 })
      .where(eq(kilocode_users.id, subject));
    expect(await check({ phase: 'continue', modelId: undefined })).toBe(204);
  } finally {
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
  }
});

it('refuses an installation that no longer owns the live grant', async () => {
  await db
    .update(platform_bot_grants)
    .set({ revoked_at: new Date().toISOString() })
    .where(eq(platform_bot_grants.grant_id, grantId));
  try {
    expect(await check()).toBe(403);
  } finally {
    await db
      .update(platform_bot_grants)
      .set({ revoked_at: null })
      .where(eq(platform_bot_grants.grant_id, grantId));
  }
});

it('refuses an eligible model that requires a billing reconnect', async () => {
  jest.mocked(computeCloudAgentNextBalanceCheckEligibility).mockResolvedValueOnce({
    isFree: true,
    hasUserByokAvailable: false,
    reconnectRequired: 'claude_billing',
  });
  expect(await check()).toBe(403);
});

it('refuses an organization-blocked model even when the model is free', async () => {
  await db
    .update(platform_integrations)
    .set({ owned_by_user_id: null, owned_by_organization_id: organizationId })
    .where(eq(platform_integrations.id, integrationId));
  await db
    .update(platform_bot_grants)
    .set({ organization_id: organizationId })
    .where(eq(platform_bot_grants.grant_id, grantId));
  try {
    expect(await check({ organizationId })).toBe(204);
    await db
      .update(organizations)
      .set({ settings: { model_deny_list: [body.modelId] } })
      .where(eq(organizations.id, organizationId));
    expect(await check({ organizationId })).toBe(403);
  } finally {
    await db
      .update(platform_bot_grants)
      .set({ organization_id: null })
      .where(eq(platform_bot_grants.grant_id, grantId));
    await db
      .update(platform_integrations)
      .set({ owned_by_user_id: subject, owned_by_organization_id: null })
      .where(eq(platform_integrations.id, integrationId));
  }
});

it('distinguishes unavailable STS configuration from a refused credential', async () => {
  process.env.VERCEL_ENV = 'development';
  try {
    expect(await check()).toBe(503);
  } finally {
    delete process.env.VERCEL_ENV;
  }
});

it('distinguishes model catalog unavailability from an unavailable model', async () => {
  jest.mocked(getEnhancedOpenRouterModels).mockRejectedValueOnce(new Error('Snapshot unavailable'));
  expect(await check()).toBe(503);
});

it('distinguishes a custom-router lookup outage from a genuinely absent router', async () => {
  await db
    .update(platform_integrations)
    .set({ owned_by_user_id: null, owned_by_organization_id: organizationId })
    .where(eq(platform_integrations.id, integrationId));
  await db
    .update(platform_bot_grants)
    .set({ organization_id: organizationId })
    .where(eq(platform_bot_grants.grant_id, grantId));
  try {
    const modelId = customRouterModelId('org', 'fixture-router');
    expect(await check({ organizationId, modelId })).toBe(403);
    jest
      .mocked(listUsableCustomRouters)
      .mockRejectedValueOnce(new Error('Router lookup unavailable'));
    expect(await check({ organizationId, modelId })).toBe(503);
  } finally {
    await db
      .update(platform_bot_grants)
      .set({ organization_id: null })
      .where(eq(platform_bot_grants.grant_id, grantId));
    await db
      .update(platform_integrations)
      .set({ owned_by_user_id: subject, owned_by_organization_id: null })
      .where(eq(platform_integrations.id, integrationId));
  }
});
