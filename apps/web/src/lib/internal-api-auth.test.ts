import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { createStsSecretRead } from '@kilocode/web-shared/lib/sts-secret-reader';
import type { StsSecretSnapshot } from '@kilocode/web-shared/lib/sts-secret-transport';
import { resetInternalAuthObservation } from '@kilocode/worker-utils/internal-auth-observation';
import { authorizeInternalApiRequest, authorizeInternalServiceRequest } from './internal-api-auth';

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  STS_URL: '',
}));

const DELIVERED = 'sts-delivered-secret';
const readSts = Object.assign(jest.fn<Promise<string>, [string]>(), {
  readMany: jest.fn<Promise<StsSecretSnapshot>, [readonly string[]]>(),
});
let observed: jest.SpyInstance;

function request(headers: Record<string, string>): Request {
  return new Request('https://app.test/api/internal/usage/record', { method: 'POST', headers });
}

async function statusOf(headers: Record<string, string>): Promise<number | null> {
  const refusal = await authorizeInternalApiRequest(request(headers), 'usage_record');
  if (refusal === null) return null;
  expect(await refusal.json()).toEqual({ error: 'Unauthorized' });
  return refusal.status;
}

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'env-only-secret';
  delete process.env.INTERNAL_AUTH_OBSERVATION_ENABLED;
  resetInternalAuthObservation();
  observed = jest.spyOn(console, 'log').mockImplementation(() => {});
  readSts.mockReset();
  readSts.mockResolvedValue(DELIVERED);
  // The web app's own enrolled read with a stand-in STS reader; the shipped wiring is covered in
  // sts-secret-reader.test.ts and installed by instrumentation in the HTTP fixture.
  installServerSecretRead(
    createStsSecretRead({
      names: new Set(['INTERNAL_API_SECRET']),
      readSts,
    })
  );
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
  delete process.env.INTERNAL_AUTH_OBSERVATION_ENABLED;
  observed.mockRestore();
  globalThis.__kilocodeServerSecretRead = undefined;
});

describe('authorizeInternalApiRequest', () => {
  it('answers 401 Unauthorized for a wrong or absent value', async () => {
    expect(await statusOf({ 'x-internal-api-key': 'wrong' })).toBe(401);
    expect(await statusOf({})).toBe(401);
  });

  it('accepts only the delivered value, never the environment value', async () => {
    expect(await statusOf({ 'x-internal-api-key': DELIVERED })).toBeNull();
    expect(await statusOf({ 'x-internal-secret': DELIVERED })).toBeNull();
    expect(await statusOf({ 'x-internal-api-key': 'env-only-secret' })).toBe(401);
    expect(readSts).toHaveBeenCalledWith('INTERNAL_API_SECRET');
  });

  it('refuses a request without a credential before any STS read', async () => {
    readSts.mockRejectedValue(new Error('STS denied the bundle request for this workload'));
    expect(await statusOf({})).toBe(401);
    expect(await statusOf({ 'x-internal-api-key': '' })).toBe(401);
    expect(readSts).not.toHaveBeenCalled();
  });

  it('fails the request instead of accepting the environment value when STS denies', async () => {
    readSts.mockRejectedValue(new Error('STS denied the bundle request for this workload'));
    await expect(
      authorizeInternalApiRequest(request({ 'x-internal-api-key': 'env-only-secret' }), 'x')
    ).rejects.toThrow('STS denied');
  });
});

describe('authorizeInternalApiRequest observation (design 9.4 item 9)', () => {
  it('writes one line for an accepted shared-secret request and never the secret', async () => {
    expect(
      await statusOf({ 'x-internal-api-key': DELIVERED, 'x-kilo-caller': 'usage-ingest' })
    ).toBeNull();

    expect(observed).toHaveBeenCalledTimes(1);
    const line = String(observed.mock.calls[0][0]);
    expect(line).not.toContain(DELIVERED);
    expect(JSON.parse(line)).toMatchObject({
      event: 'kilo_internal_auth',
      v: 1,
      receiver: 'web',
      route: 'usage_record',
      auth: 'legacy_shared_secret',
      caller: 'usage-ingest',
      count: 1,
    });
  });

  it('labels a caller outside the allowlist unknown', async () => {
    await statusOf({ 'x-internal-api-key': DELIVERED, 'x-kilo-caller': 'anyone' });

    expect(JSON.parse(String(observed.mock.calls[0][0])).caller).toBe('unknown');
  });

  it('writes nothing for a refused request', async () => {
    expect(await statusOf({ 'x-internal-api-key': 'wrong' })).toBe(401);
    expect(await statusOf({})).toBe(401);
    expect(observed).not.toHaveBeenCalled();
  });

  it('writes nothing when the observation flag is exactly false', async () => {
    process.env.INTERNAL_AUTH_OBSERVATION_ENABLED = 'false';

    expect(await statusOf({ 'x-internal-api-key': DELIVERED })).toBeNull();
    expect(observed).not.toHaveBeenCalled();
  });
});

describe('authorizeInternalServiceRequest production pinning', () => {
  const edges = [['mcp_catalog_token', 'MCP_CATALOG_TOKEN_RECEIVER_AUTH']] as const;

  beforeEach(() => {
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    for (const [, selector] of edges) delete process.env[selector];
  });

  afterEach(() => {
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    for (const [, selector] of edges) delete process.env[selector];
  });

  it.each(edges)('pins %s to STS on the production target', async (edge, selector) => {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    process.env[selector] = 'dual';
    const legacy = jest.fn(async () => null);

    const refusal = await authorizeInternalServiceRequest(
      request({ authorization: 'Bearer legacy-secret' }),
      edge,
      edge,
      legacy
    );

    // No STS deployment in this fixture, so the pinned edge answers 503 instead of running the
    // legacy check the switch would still select outside production.
    expect(refusal).toBeInstanceOf(Response);
    expect((refusal as Response).status).toBe(503);
    expect(legacy).not.toHaveBeenCalled();
  });

  it.each(edges)('keeps %s on its switch outside production', async (edge, selector) => {
    process.env[selector] = 'legacy';
    const legacy = jest.fn(async () => null);

    expect(
      await authorizeInternalServiceRequest(
        request({ authorization: 'Bearer legacy-secret' }),
        edge,
        edge,
        legacy
      )
    ).toEqual({ credential: 'legacy' });
    expect(legacy).toHaveBeenCalledTimes(1);
  });
});

describe('a dual-phase edge keeps its legacy credential in production', () => {
  const edges = [
    ['uptime_probe', 'UPTIME_PROBE_RECEIVER_AUTH'],
    ['code_review_health', 'CODE_REVIEW_HEALTH_RECEIVER_AUTH'],
    ['dispatch_health', 'DISPATCH_HEALTH_RECEIVER_AUTH'],
  ] as const;

  beforeEach(() => {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    for (const [, selector] of edges) delete process.env[selector];
  });

  afterEach(() => {
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    for (const [, selector] of edges) delete process.env[selector];
  });

  it.each(edges)(
    'admits the legacy bearer on %s whatever its switch says',
    async (edge, selector) => {
      process.env[selector] = 'legacy';
      const legacy = jest.fn(async () => null);

      expect(
        await authorizeInternalServiceRequest(
          request({ authorization: 'Bearer legacy-secret' }),
          edge,
          edge,
          legacy
        )
      ).toEqual({ credential: 'legacy' });
      expect(legacy).toHaveBeenCalledTimes(1);
    }
  );

  it.each(edges)(
    'answers a bearer that cannot be an STS token on %s with the legacy refusal',
    async (edge, selector) => {
      const legacy = jest.fn(
        async () =>
          new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401,
            headers: { 'cache-control': 'no-store' },
          })
      );

      const refusal = await authorizeInternalServiceRequest(
        request({ authorization: `Bearer not-${selector}` }),
        edge,
        edge,
        legacy
      );

      // A stale shared secret keeps the route's exact answer, never a deployment verdict.
      if (!(refusal instanceof Response)) throw new Error('expected the legacy refusal');
      expect(refusal.status).toBe(401);
      expect(refusal.headers.get('cache-control')).toBe('no-store');
      await expect(refusal.json()).resolves.toEqual({ error: 'Unauthorized' });
      expect(legacy).toHaveBeenCalledTimes(1);
    }
  );

  it.each(edges)('answers an opaque dotted bearer on %s with the legacy refusal', async edge => {
    const legacy = jest.fn(async () => new Response(null, { status: 401 }));

    const refusal = await authorizeInternalServiceRequest(
      request({ authorization: `Bearer ${['aaa', 'bbb', 'ccc'].join('.')}` }),
      edge,
      edge,
      legacy
    );

    // Three dotted values are not an STS access token: the route's own answer stays.
    if (!(refusal instanceof Response)) throw new Error('expected the legacy refusal');
    expect(refusal.status).toBe(401);
    expect(legacy).toHaveBeenCalledTimes(1);
  });

  it.each(edges)('sends an STS access-token envelope on %s to the STS arm', async edge => {
    const header = btoa(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt', kid: 'route-test' }));
    const legacy = jest.fn(async () => new Response(null, { status: 401 }));

    const refusal = await authorizeInternalServiceRequest(
      request({ authorization: `Bearer ${header}.payload.signature` }),
      edge,
      edge,
      legacy
    );

    // No STS deployment in this fixture, so the STS arm answers 503 instead of the legacy 401.
    if (!(refusal instanceof Response)) throw new Error('expected the edge to refuse the bearer');
    expect(refusal.status).toBe(503);
    expect(legacy).toHaveBeenCalledTimes(1);
  });
});
