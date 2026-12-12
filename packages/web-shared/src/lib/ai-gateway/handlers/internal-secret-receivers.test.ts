// Do not import `jest` from '@jest/globals': the SWC transform hoists these `jest.mock` calls only
// with the global `jest`.
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  AUTO_ROUTING_BENCHMARK_WORKER_URL: 'https://benchmark.example.com',
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy', () => ({
  handleLlmProxyRequest: jest.fn(async () => new Response('{}', { status: 200 })),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-denied-models', () => ({
  deniedAutoRoutingModelIdsForMember: jest.fn(),
}));

jest.mock('@vercel/functions', () => ({ waitUntil: jest.fn() }));

import {
  AUTO_ROUTING_DENIED_MODELS_PATH,
  BENCHMARK_ASSIGNMENT_HEADER,
  BENCHMARK_GATEWAY_ASSIGNMENT_SCOPE,
  benchmarkGatewayAssignmentParts,
  benchmarkProjectId,
  type BenchmarkGatewayAssignment,
} from '@kilocode/auto-routing-contracts';
import {
  STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ,
  STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE,
  STS_ISSUERS,
} from '@kilocode/sts-contracts';
import { deriveCallbackToken } from '@kilocode/worker-utils/callback-token';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { NextRequest } from 'next/server';
import { deniedAutoRoutingModelIdsForMember } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-denied-models';
import { handleLlmProxyRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  handleAutoRoutingDeniedModelsMetadata,
  handleAutoRoutingDeniedModelsRequest,
} from './auto-routing-denied-models';
import {
  handleBenchmarkCaseInference,
  handleBenchmarkCaseInferenceMetadata,
} from './benchmark-case-inference';

// The gateway's internal receivers check the secret the app's installed read selects. Nothing
// installed keeps the configured value. A failed read is a retryable unavailable answer, not a
// credential refusal, with no proxy call, no log and no error text in the response.

const ENV_SECRET = 'env-only-secret';
const originalEnv = process.env;
const DELIVERED = 'sts-delivered-secret';
const READ_ERROR = 'STS denied the bundle request for this workload';
const installedRead = jest.fn<Promise<string>, []>();
const consoleSpies = (['log', 'info', 'warn', 'error'] as const).map(method =>
  jest.spyOn(console, method)
);

function assignment(): BenchmarkGatewayAssignment {
  return {
    engineIdentity: 'engine-1',
    runId: 'run-1',
    model: 'openai/gpt-4o',
    variant: '',
    caseId: 'case-1',
    repetition: 0,
    generation: 3,
    startedAt: Date.now(),
    api: 'chat/completions',
    modelRequestId: '11111111-1111-4111-8111-111111111111',
    assignmentId: '22222222-2222-4222-8222-222222222222',
    requestId: '33333333-3333-4333-8333-333333333333',
    usageId: '44444444-4444-4444-8444-444444444444',
    payer: { type: 'user', id: 'user-1' },
    actorUserId: 'user-1',
    executorUserId: 'bot-internal-benchmark',
    platformOrganizationId: null,
    projectId: benchmarkProjectId({
      scope: 'user',
      slug: 'my-pool',
      routerId: '6f1c2f3a-1111-4a2b-8c3d-4e5f60718293',
    }),
  };
}

async function caseInferenceRequest(signingSecret: string): Promise<Request> {
  const value = assignment();
  const token = await deriveCallbackToken({
    secret: signingSecret,
    scope: BENCHMARK_GATEWAY_ASSIGNMENT_SCOPE,
    resourceParts: benchmarkGatewayAssignmentParts(value),
  });
  return new Request('https://ai-gateway.test/api/v1/internal/benchmark/case-inference', {
    method: 'POST',
    headers: {
      [BENCHMARK_ASSIGNMENT_HEADER]: Buffer.from(JSON.stringify(value)).toString('base64url'),
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      api: 'chat/completions',
      request: { model: value.model, messages: [{ role: 'user', content: 'hi' }] },
    }),
  });
}

async function caseInference(signingSecret: string): Promise<Response> {
  return handleBenchmarkCaseInference(await caseInferenceRequest(signingSecret));
}

const INVALID_ASSIGNMENT = {
  error: { code: 'benchmark_assignment_invalid', reason: 'assignment_invalid', retryable: false },
};

function deniedModels(authorization?: string, body = '{}'): Promise<Response> {
  return handleAutoRoutingDeniedModelsRequest(
    new NextRequest('https://ai-gateway.test/api/v1/internal/auto-routing/denied-models', {
      method: 'POST',
      headers: authorization === undefined ? {} : { authorization },
      body,
    })
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...originalEnv, INTERNAL_API_SECRET: ENV_SECRET };
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  delete process.env.AUTO_ROUTING_DENIED_MODELS_CREDENTIAL_ACCEPT;
  delete process.env.BENCHMARK_CASE_INFERENCE_CREDENTIAL_ACCEPT;
  installedRead.mockResolvedValue(DELIVERED);
  globalThis.__kilocodeServerSecretRead = undefined;
});

afterEach(() => {
  process.env = originalEnv;
  globalThis.__kilocodeServerSecretRead = undefined;
});

describe.each([
  ['nothing installed', false, ENV_SECRET, DELIVERED],
  ['the installed read', true, DELIVERED, ENV_SECRET],
])('with %s', (_name, installed, accepted, refused) => {
  beforeEach(() => {
    if (installed) installServerSecretRead(installedRead);
  });

  it('denied-models accepts only the selected bearer', async () => {
    const admitted = await deniedModels(`Bearer ${accepted}`);
    expect(admitted.status).toBe(400);
    expect(await admitted.json()).toEqual({ error: 'Invalid request' });
    const rejected = await deniedModels(`Bearer ${refused}`);
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual({ error: 'Unauthorized' });
  });

  it('case inference verifies the assignment only with the selected secret', async () => {
    const rejected = await caseInference(refused);
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual(INVALID_ASSIGNMENT);
    expect(handleLlmProxyRequest).not.toHaveBeenCalled();

    await caseInference(accepted);
    expect(handleLlmProxyRequest).toHaveBeenCalledTimes(1);
  });
});

describe('when the installed read fails', () => {
  beforeEach(() => {
    installServerSecretRead(installedRead);
    installedRead.mockRejectedValue(new Error(READ_ERROR));
  });

  afterEach(() => {
    for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
  });

  it('denied-models answers a generic 503, not a credential refusal', async () => {
    const response = await deniedModels(`Bearer ${DELIVERED}`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Unavailable' });
  });

  it('case inference refuses as retryable admission_unavailable before the body or proxy', async () => {
    const request = await caseInferenceRequest(DELIVERED);
    const response = await handleBenchmarkCaseInference(request);
    expect(response.status).toBe(503);
    expect(response.headers.get('x-kilo-benchmark-admission')).toBe('refused');
    expect(await response.json()).toEqual({
      error: {
        code: 'benchmark_payer_refused',
        reason: 'admission_unavailable',
        retryable: true,
      },
    });
    expect(request.bodyUsed).toBe(false);
    expect(handleLlmProxyRequest).not.toHaveBeenCalled();
  });
});

it('denied-models refuses a request without a bearer before reading the secret', async () => {
  installServerSecretRead(installedRead);
  const response = await deniedModels();
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: 'Unauthorized' });
  expect(installedRead).not.toHaveBeenCalled();
});

it('denied-models refuses every bearer for an empty delivered secret', async () => {
  installServerSecretRead(installedRead);
  installedRead.mockResolvedValue('');
  const response = await deniedModels(`Bearer ${DELIVERED}`);
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: 'Unauthorized' });
});

it('case inference keeps its not-configured answer for an empty delivered secret', async () => {
  installServerSecretRead(installedRead);
  installedRead.mockResolvedValue('');
  const response = await caseInference(DELIVERED);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: { code: 'not_configured' } });
  expect(handleLlmProxyRequest).not.toHaveBeenCalled();
});

describe('denied-models service-token admission', () => {
  const issuer = STS_ISSUERS.production;
  const scope = STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ.scope;
  const kid = 'denied-models-fixture';
  const request = {
    organizationId: '7bc7e2ac-95be-433d-9e72-aed8deb5ea10',
    userId: 'fixture-user',
    modelIds: ['fixture/model'],
  };
  let signingKey: CryptoKey;

  beforeAll(async () => {
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    signingKey = pair.privateKey;
    const key = { ...(await exportJWK(pair.publicKey)), kid, alg: 'EdDSA', use: 'sig' };
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url !== `${issuer}/.well-known/jwks.json`) return new Response(null, { status: 599 });
      return Response.json({ keys: [key] });
    });
  });

  beforeEach(() => {
    process.env.VERCEL_ENV = 'production';
    process.env.AUTO_ROUTING_DENIED_MODELS_CREDENTIAL_ACCEPT = 'legacy-and-sts';
    installServerSecretRead(installedRead);
  });

  afterAll(() => jest.mocked(globalThis.fetch).mockRestore());

  async function bearer(workload = 'auto-routing', tokenScope: string = scope): Promise<string> {
    const signed = await new SignJWT({
      client_id: workload,
      req: workload,
      env: 'production',
      scope: tokenScope,
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
      .setIssuer(issuer)
      .setSubject(`service:${workload}`)
      .setAudience('ai-gateway')
      .setIssuedAt()
      .setExpirationTime('5m')
      .setJti(crypto.randomUUID())
      .sign(signingKey);
    return `Bearer ${signed}`;
  }

  it.each(['legacy-and-sts', 'sts-only'])(
    'admits the signed workload in %s without reading the legacy secret',
    async mode => {
      process.env.AUTO_ROUTING_DENIED_MODELS_CREDENTIAL_ACCEPT = mode;
      jest.mocked(deniedAutoRoutingModelIdsForMember).mockResolvedValue(['fixture/model']);
      const response = await deniedModels(await bearer(), JSON.stringify(request));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ deniedModelIds: ['fixture/model'] });
      expect(deniedAutoRoutingModelIdsForMember).toHaveBeenCalledWith(request);
      expect(installedRead).not.toHaveBeenCalled();
    }
  );

  it.each([
    undefined,
    '',
    'legacy',
    'legacy-only',
    'legacy-and-sts',
    'sts-only',
    'disabled',
    'invalid',
  ])('pins production to the signed workload whatever %s says', async configured => {
    if (configured === undefined) {
      delete process.env.AUTO_ROUTING_DENIED_MODELS_CREDENTIAL_ACCEPT;
    } else {
      process.env.AUTO_ROUTING_DENIED_MODELS_CREDENTIAL_ACCEPT = configured;
    }
    jest.mocked(deniedAutoRoutingModelIdsForMember).mockResolvedValue(['fixture/model']);

    // The shared secret is refused without being read: the pin wins over the configured mode.
    const refused = await deniedModels(`Bearer ${DELIVERED}`, JSON.stringify(request));
    expect(refused.status).toBe(401);
    expect(installedRead).not.toHaveBeenCalled();

    // The metadata advertises the STS arm, and the scoped token is admitted.
    expect(handleAutoRoutingDeniedModelsMetadata().status).toBe(200);
    const admitted = await deniedModels(await bearer(), JSON.stringify(request));
    expect(admitted.status).toBe(200);
    await expect(admitted.json()).resolves.toEqual({ deniedModelIds: ['fixture/model'] });
    expect(installedRead).not.toHaveBeenCalled();
  });

  it('honors the configured mode outside production', async () => {
    process.env.VERCEL_ENV = 'preview';

    // Dual admission still reads and accepts the shared secret.
    process.env.AUTO_ROUTING_DENIED_MODELS_CREDENTIAL_ACCEPT = 'legacy-and-sts';
    expect((await deniedModels(`Bearer ${DELIVERED}`)).status).toBe(400);
    expect(installedRead).toHaveBeenCalledTimes(1);

    // Strict admission never reads it, and the STS arm stays unavailable off production.
    process.env.AUTO_ROUTING_DENIED_MODELS_CREDENTIAL_ACCEPT = 'sts-only';
    expect((await deniedModels(`Bearer ${DELIVERED}`)).status).toBe(500);
    expect(installedRead).toHaveBeenCalledTimes(1);

    // `disabled` refuses everything, unlike the production pin.
    process.env.AUTO_ROUTING_DENIED_MODELS_CREDENTIAL_ACCEPT = 'disabled';
    expect((await deniedModels(await bearer())).status).toBe(401);
    expect(installedRead).toHaveBeenCalledTimes(1);
  });

  it('refuses another workload, scope, or a repeated bearer before checking the shared secret', async () => {
    const wrongWorkload = await deniedModels(await bearer('web'));
    expect(wrongWorkload.status).toBe(403);
    expect(wrongWorkload.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="https://ai-gateway.kilo.ai/.well-known/oauth-protected-resource${AUTO_ROUTING_DENIED_MODELS_PATH}"`
    );
    expect((await deniedModels(await bearer('auto-routing', 'ai-gateway:other'))).status).toBe(403);
    expect((await deniedModels(`${await bearer()}, Bearer ${DELIVERED}`)).status).toBe(400);
    expect(installedRead).not.toHaveBeenCalled();
    expect(deniedAutoRoutingModelIdsForMember).not.toHaveBeenCalled();
  });

  it('authenticates benchmark inference under its own scope and never reads the old secret in strict mode', async () => {
    process.env.BENCHMARK_CASE_INFERENCE_CREDENTIAL_ACCEPT = 'sts-only';
    const scope = STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE.scope;
    for (const [workload, tokenScope, status] of [
      ['auto-routing', scope, 403],
      ['auto-routing-benchmark', STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ.scope, 403],
      ['auto-routing-benchmark', scope, 200],
    ] as const) {
      const request = await caseInferenceRequest(DELIVERED);
      request.headers.set('authorization', await bearer(workload, tokenScope));
      const response = await handleBenchmarkCaseInference(request);
      expect(response.status).toBe(status);
      if (status === 403) {
        expect(response.headers.get('www-authenticate')).toContain('error="insufficient_scope"');
        await expect(response.json()).resolves.toMatchObject({
          error: { code: 'insufficient_scope', reason: 'assignment_invalid', retryable: false },
        });
      }
      expect(request.bodyUsed).toBe(status === 200);
    }
    const invalid = await caseInference(DELIVERED);
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get('www-authenticate')).toContain('resource_metadata=');
    expect(handleLlmProxyRequest).toHaveBeenCalledTimes(1);
    expect(installedRead).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    '',
    'legacy',
    'legacy-only',
    'legacy-and-sts',
    'sts-only',
    'disabled',
    'invalid',
  ])(
    'pins production benchmark inference to the signed workload whatever %s says',
    async configured => {
      if (configured === undefined) {
        delete process.env.BENCHMARK_CASE_INFERENCE_CREDENTIAL_ACCEPT;
      } else {
        process.env.BENCHMARK_CASE_INFERENCE_CREDENTIAL_ACCEPT = configured;
      }
      const inferenceScope = STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE.scope;

      // The shared HMAC is refused without being read: the pin wins over the configured mode.
      expect((await caseInference(DELIVERED)).status).toBe(401);
      expect(installedRead).not.toHaveBeenCalled();

      // The metadata advertises the STS arm, and the scoped token is admitted.
      expect(handleBenchmarkCaseInferenceMetadata().status).toBe(200);
      const sts = await caseInferenceRequest(DELIVERED);
      sts.headers.set('authorization', await bearer('auto-routing-benchmark', inferenceScope));
      expect((await handleBenchmarkCaseInference(sts)).status).toBe(200);
      expect(installedRead).not.toHaveBeenCalled();

      // A request carrying both credential families is refused before either is checked.
      const mixed = await caseInferenceRequest(DELIVERED);
      mixed.headers.set(
        'authorization',
        `${await bearer('auto-routing-benchmark', inferenceScope)}, Bearer ${DELIVERED}`
      );
      const refused = await handleBenchmarkCaseInference(mixed);
      expect(refused.status).toBe(400);
      expect(refused.headers.get('www-authenticate')).toContain('error="invalid_request"');
      expect(installedRead).not.toHaveBeenCalled();
    }
  );

  it('honors the configured benchmark mode outside production', async () => {
    process.env.VERCEL_ENV = 'preview';
    const inferenceScope = STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE.scope;

    // Unset keeps the legacy-only default, so the HMAC is read and accepted.
    expect((await caseInference(DELIVERED)).status).toBe(200);
    expect(installedRead).toHaveBeenCalledTimes(1);

    // Dual admission also accepts the HMAC, and the STS arm stays unavailable off production.
    process.env.BENCHMARK_CASE_INFERENCE_CREDENTIAL_ACCEPT = 'legacy-and-sts';
    expect((await caseInference(DELIVERED)).status).toBe(200);
    expect(installedRead).toHaveBeenCalledTimes(2);
    const dual = await caseInferenceRequest(DELIVERED);
    dual.headers.set('authorization', await bearer('auto-routing-benchmark', inferenceScope));
    expect((await handleBenchmarkCaseInference(dual)).status).toBe(503);
    expect(installedRead).toHaveBeenCalledTimes(2);

    // Strict admission never reads the secret, and the STS arm stays unavailable.
    process.env.BENCHMARK_CASE_INFERENCE_CREDENTIAL_ACCEPT = 'sts-only';
    expect((await caseInference(DELIVERED)).status).toBe(503);
    expect(installedRead).toHaveBeenCalledTimes(2);

    // `disabled` refuses every credential, unlike the production pin.
    process.env.BENCHMARK_CASE_INFERENCE_CREDENTIAL_ACCEPT = 'disabled';
    expect((await caseInference(DELIVERED)).status).toBe(401);
    expect(installedRead).toHaveBeenCalledTimes(2);
  });

  it('does not advertise an STS challenge when benchmark inference only accepts legacy', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.BENCHMARK_CASE_INFERENCE_CREDENTIAL_ACCEPT = 'legacy-only';
    const invalid = await caseInference('wrong');
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get('www-authenticate')).toBeNull();
  });

  it('refuses an invalid benchmark receiver mode without reading credentials or the request body', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.BENCHMARK_CASE_INFERENCE_CREDENTIAL_ACCEPT = 'both';
    const request = await caseInferenceRequest(DELIVERED);
    const readHeader = jest.spyOn(request.headers, 'get');
    const response = await handleBenchmarkCaseInference(request);

    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-kilo-benchmark-admission')).toBe('refused');
    await expect(response.json()).resolves.toEqual({
      error: { code: 'server_misconfigured', reason: 'server_misconfigured', retryable: false },
    });
    expect(readHeader).not.toHaveBeenCalled();
    expect(request.bodyUsed).toBe(false);
    expect(installedRead).not.toHaveBeenCalled();
    expect(handleLlmProxyRequest).not.toHaveBeenCalled();
  });

  it('publishes the canonical metadata only on the production STS arm', async () => {
    const metadata = handleAutoRoutingDeniedModelsMetadata();
    await expect(metadata.json()).resolves.toMatchObject({
      resource: `https://ai-gateway.kilo.ai${AUTO_ROUTING_DENIED_MODELS_PATH}`,
      authorization_servers: [issuer],
      scopes_supported: [scope],
    });
    process.env.VERCEL_ENV = 'preview';
    expect(handleAutoRoutingDeniedModelsMetadata().status).toBe(404);
    expect((await deniedModels(await bearer())).status).toBe(500);
    expect(installedRead).not.toHaveBeenCalled();
  });

  it('publishes the benchmark metadata with a public cache lifetime', () => {
    const metadata = handleBenchmarkCaseInferenceMetadata();
    expect(metadata.status).toBe(200);
    expect(metadata.headers.get('cache-control')).toBe('public, max-age=300');
    process.env.VERCEL_ENV = 'preview';
    const off = handleBenchmarkCaseInferenceMetadata();
    expect(off.status).toBe(404);
    expect(off.headers.get('cache-control')).toBeNull();
  });
});
