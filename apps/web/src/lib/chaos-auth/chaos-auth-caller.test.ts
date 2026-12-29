import {
  verifyServiceToken,
  webStsDeployment,
  type WebStsDeployment,
} from '@/lib/internal-api-auth';
import { CHAOS_AUTH_CALLBACK_ORIGIN_ENV, CHAOS_AUTH_AUDIENCE } from './chaos-auth-clients';
import {
  CHAOS_AUTH_EXCHANGE_SCOPE,
  chaosAuthCaller,
  chaosAuthMetadataUrl,
} from './chaos-auth-caller';

jest.mock('@/lib/internal-api-auth', () => ({
  webStsDeployment: jest.fn(),
  verifyServiceToken: jest.fn(),
}));

const mockedWebStsDeployment = jest.mocked(webStsDeployment);
const mockedVerifyServiceToken = jest.mocked(verifyServiceToken);

const STS_DEPLOYMENT: WebStsDeployment = {
  environment: 'production',
  issuer: 'https://sts.test',
  origin: 'http://localhost:3000',
};
const BEARER = 'synthetic-sts-bearer';
const ENV_KEYS = [
  'CHAOS_AUTH_CALLBACK_ORIGIN',
  'VERCEL',
  'VERCEL_ENV',
  'VERCEL_TARGET_ENV',
] as const;
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

function request(authorization: string | null = `Bearer ${BEARER}`) {
  return new Request('http://localhost:3000/api/chaos-auth/exchange', {
    method: 'POST',
    headers: authorization === null ? {} : { authorization },
  });
}

describe('chaosAuthCaller', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    process.env[CHAOS_AUTH_CALLBACK_ORIGIN_ENV] = 'http://localhost:3100';
    jest.clearAllMocks();
    mockedWebStsDeployment.mockResolvedValue(STS_DEPLOYMENT);
    mockedVerifyServiceToken.mockImplementation(async (_request, _deployment, grants) => ({
      ok: true,
      grant: grants[0]!,
    }));
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      const value = ORIGINAL_ENV[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('admits the registered audience with the dedicated exchange grant and metadata', async () => {
    const result = await chaosAuthCaller(request(), CHAOS_AUTH_AUDIENCE);

    expect(result).toEqual({ auth: 'sts', caller: 'kilo-chaos' });
    expect(mockedVerifyServiceToken).toHaveBeenCalledWith(
      expect.any(Request),
      STS_DEPLOYMENT,
      [
        {
          scope: CHAOS_AUTH_EXCHANGE_SCOPE,
          workload: 'kilo-chaos',
          caller: 'kilo-chaos',
        },
      ],
      chaosAuthMetadataUrl('http://localhost:3000')
    );
  });

  it('refuses an unregistered audience before checking the token', async () => {
    const result = await chaosAuthCaller(request(), 'pages');

    expect('refusal' in result && result.refusal.status).toBe(401);
    expect('refusal' in result && (await result.refusal.json())).toEqual({
      error: 'invalid_client',
    });
    expect(mockedVerifyServiceToken).not.toHaveBeenCalled();
  });

  it('refuses a missing bearer before checking the token', async () => {
    const result = await chaosAuthCaller(request(null), CHAOS_AUTH_AUDIENCE);

    expect('refusal' in result && result.refusal.status).toBe(401);
    expect(mockedVerifyServiceToken).not.toHaveBeenCalled();
  });

  it('returns the STS refusal unchanged', async () => {
    mockedVerifyServiceToken.mockResolvedValue({
      ok: false,
      response: Response.json({ error: 'insufficient_scope' }, { status: 403 }),
      status: 403,
      error: 'insufficient_scope',
      reason: 'insufficient_grant',
    });

    const result = await chaosAuthCaller(request(), CHAOS_AUTH_AUDIENCE);

    expect('refusal' in result && result.refusal.status).toBe(403);
    expect('refusal' in result && (await result.refusal.json())).toEqual({
      error: 'insufficient_scope',
    });
  });

  it('answers unavailable when STS is not configured', async () => {
    mockedWebStsDeployment.mockResolvedValue(null);

    const result = await chaosAuthCaller(request(), CHAOS_AUTH_AUDIENCE);

    expect('refusal' in result && result.refusal.status).toBe(503);
    expect('refusal' in result && (await result.refusal.json())).toEqual({
      error: 'temporarily_unavailable',
    });
  });
});
