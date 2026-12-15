import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import {
  BALANCE_BYPASS_AUTHORIZATION_HEADER,
  INTERNAL_AUTH_OBSERVATION_EVENT,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  resetInternalAuthObservation,
} from '@kilocode/worker-utils/internal-auth-observation';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { internalApiProtectedProcedure, t } from './auth.js';
import {
  BALANCE_BYPASS,
  INTERNAL_PROCEDURES,
  decideBalanceBypass,
} from '../internal-service-auth.js';
import {
  serviceToken,
  stubKeySet,
  testSigner,
  type TestSigner,
  type TokenOverrides,
} from '../internal-service-auth.test-fixture.js';
import type { TRPCContext } from '../types.js';

const SECRET = 'internal-fixture';

let signer: TestSigner;
let otherSigner: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
  otherSigner = await testSigner();
});

beforeEach(() => {
  stubKeySet(signer);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetInternalAuthObservation();
});

const token = (overrides: TokenOverrides = {}, by?: TestSigner) =>
  serviceToken(by ?? signer, overrides);

const prepare = INTERNAL_PROCEDURES.prepareSession.scope;
const cleanup = INTERNAL_PROCEDURES.cleanupSession.scope;
const update = INTERNAL_PROCEDURES.updateSession.scope;

const admitted = ({ ctx }: { ctx: TRPCContext }) => ({
  userId: ctx.userId,
  workload: ctx.internalServiceWorkload ?? null,
});
const router = t.router({
  prepareSession: internalApiProtectedProcedure.input(z.unknown()).mutation(admitted),
  updateSession: internalApiProtectedProcedure.input(z.unknown()).mutation(admitted),
  cleanupSession: internalApiProtectedProcedure.input(z.unknown()).mutation(admitted),
});

function context(
  headers: Record<string, string>,
  mode: string | undefined,
  overrides: Partial<TRPCContext> = {}
): TRPCContext {
  return {
    env: {
      INTERNAL_API_SECRET: SECRET,
      ENVIRONMENT: mode,
      STS_ENVIRONMENT: 'production',
    } as TRPCContext['env'],
    request: new Request('https://cloud-agent-next.test/trpc/prepareSession', { headers }),
    userId: 'usr_1',
    authToken: 'verified-user-token',
    ...overrides,
  };
}

const caller = (
  headers: Record<string, string>,
  mode: string | undefined,
  overrides?: Partial<TRPCContext>
) => router.createCaller(context(headers, mode, overrides));

describe('internalApiProtectedProcedure with STS', () => {
  it('admits each procedure with its own scope and keeps the user from the user token', async () => {
    vi.spyOn(console, 'log');
    const web = { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({ scope: prepare }) };
    await expect(caller(web, 'development').prepareSession({})).resolves.toEqual({
      userId: 'usr_1',
      workload: 'web',
    });
    const codeReview = {
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({
        scope: update,
        workload: 'kilo-code-review-worker',
      }),
    };
    await expect(caller(codeReview, 'production').updateSession({})).resolves.toEqual({
      userId: 'usr_1',
      workload: 'kilo-code-review-worker',
    });
    const lines = vi
      .mocked(console.log)
      .mock.calls.map(([line]) => JSON.parse(String(line)))
      .filter(line => line.event === INTERNAL_AUTH_OBSERVATION_EVENT)
      .map(({ route, auth, caller: label }) => ({ route, auth, caller: label }));
    expect(lines).toEqual([
      { route: 'prepareSession', auth: 'sts', caller: 'web' },
      { route: 'updateSession', auth: 'sts', caller: 'kilo-code-review-worker' },
    ]);
  });

  it('admits an sts webhook prepare beside a work grant', async () => {
    const workload = 'cloudflare-webhook-agent-ingest';
    const headers = {
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({ scope: prepare, workload }),
    };
    await expect(caller(headers, 'development').prepareSession({})).resolves.toEqual({
      userId: 'usr_1',
      workload,
    });
    await expect(caller(headers, 'development').updateSession({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const bypass = {
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({
        scope: 'cloud-agent-next:balance.bypass',
        workload,
      }),
    };
    await expect(caller(bypass, 'development').prepareSession({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('still requires the user token', async () => {
    const web = { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({ scope: prepare }) };
    await expect(
      caller(web, 'production', { userId: '', authToken: '' }).prepareSession({})
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'Invalid customer token' });
  });

  it('admits Security Auto Analysis beside a work grant', async () => {
    const service = {
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({
        scope: prepare,
        workload: 'security-auto-analysis',
      }),
    };
    await expect(caller(service, 'development').prepareSession({})).resolves.toEqual({
      userId: 'usr_1',
      workload: 'security-auto-analysis',
    });
    await expect(
      caller({ ...service, 'x-internal-api-key': SECRET }, 'development').prepareSession({})
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it.each(['cloudflare-webhook-agent-ingest', 'security-auto-analysis'])(
    'admits the legacy control bearer for %s',
    async workload => {
      const ctx = context(
        { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({ scope: prepare, workload }) },
        'development'
      );
      await expect(router.createCaller(ctx).prepareSession({})).resolves.toEqual({
        userId: 'usr_1',
        workload,
      });
    }
  );

  it.each([
    ['updateSession', update],
    ['cleanupSession', cleanup],
  ] as const)('does not let Security Auto Analysis call %s', async (path, scope) => {
    const service = {
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({
        scope,
        workload: 'security-auto-analysis',
      }),
    };
    await expect(caller(service, 'development')[path]({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('does not let Security Auto Analysis bypass the preparation balance check', async () => {
    const ctx = context(
      {
        [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await token({
          scope: BALANCE_BYPASS.scope,
          workload: 'security-auto-analysis',
        }),
      },
      'development'
    );
    await expect(
      decideBalanceBypass({
        site: 'authority_preflight',
        request: ctx.request,
        env: ctx.env,
        executionCtx: ctx.executionCtx,
        userId: ctx.userId,
        authToken: ctx.authToken,
        delegatedAuthority: true,
        actionWorkload: 'security-auto-analysis',
      })
    ).resolves.toEqual({ kind: 'refused', reason: 'workload_not_allowed' });
  });

  it('refuses another action scope and a workload the procedure does not admit', async () => {
    const cleanupToken = {
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({ scope: cleanup }),
    };
    await expect(caller(cleanupToken, 'production').prepareSession({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const webUpdate = { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({ scope: update }) };
    await expect(caller(webUpdate, 'production').updateSession({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const codeReviewCleanup = {
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({
        scope: cleanup,
        workload: 'kilo-code-review-worker',
      }),
    };
    await expect(caller(codeReviewCleanup, 'production').cleanupSession({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('refuses a forged token with no fallback, and mixed credentials with 400', async () => {
    const forged = {
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({ scope: prepare }, otherSigner),
    };
    await expect(caller(forged, 'development').prepareSession({})).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Service token refused',
    });
    await expect(
      caller({ ...forged, 'x-internal-api-key': SECRET }, 'development').prepareSession({})
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('challenges prepareSession without a service bearer on the local broker profile', async () => {
    await expect(
      caller({ 'x-internal-api-key': SECRET }, 'development', {
        env: {
          ENVIRONMENT: 'development',
          SECRETS_SOURCE: 'sts',
          STS_ENVIRONMENT: 'development',
          STS_ISSUER: 'http://localhost:8825',
        } as TRPCContext['env'],
      }).prepareSession({})
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      cause: {
        headers: {
          'www-authenticate': expect.stringContaining(
            'resource_metadata="http://localhost:8794/.well-known/oauth-protected-resource/internal"'
          ),
        },
      },
    });
  });

  it('never reads the secret in sts-only', async () => {
    await expect(
      caller({ 'x-internal-api-key': SECRET }, 'production', {
        env: {
          ENVIRONMENT: 'production',
          STS_ENVIRONMENT: 'production',
        } as TRPCContext['env'],
      }).prepareSession({})
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('keeps the Cloud Agent authority checks after STS admission', async () => {
    const authority = {
      version: 1 as const,
      ownerId: 'someone-else',
      parentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc',
      organizationId: null,
      authorizationId: '12345678-1234-4234-8234-123456789abc',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
    const web = { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({ scope: prepare }) };
    await expect(
      caller(web, 'production', { cloudAgentAuthority: authority }).prepareSession({})
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('checks each call of a batch against its own scope', async () => {
    const response = await fetchRequestHandler({
      endpoint: '/trpc',
      req: new Request('https://cloud-agent-next.test/trpc/prepareSession,cleanupSession?batch=1', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({ scope: prepare }),
        },
        body: JSON.stringify({ 0: {}, 1: {} }),
      }),
      router,
      createContext: ({ req }) => ({
        ...context({}, 'production'),
        request: req,
      }),
    });
    const [first, second] = (await response.json()) as Array<Record<string, unknown>>;
    expect(first).toMatchObject({ result: { data: { userId: 'usr_1', workload: 'web' } } });
    expect(second).toMatchObject({ error: { data: { code: 'FORBIDDEN' } } });
  });
});
