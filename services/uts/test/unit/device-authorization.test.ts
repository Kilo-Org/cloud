import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_CLIENT_ATTESTATION_HEADERS,
  UTS_SCOPE_REGISTRY,
} from '@kilocode/uts-contracts';
import { type ClientAttesters, clientAttesters } from '../../src/attest/client-attestation';
import { type DeviceDeps, handleDeviceAuthorization } from '../../src/signin/device/authorization';
import { anonymousWriteRetryAfter } from '../../src/signin/limits';

const ISSUER = 'https://uts.example.test';
const ATTESTER = 'https://attester.example.test';
const THIRD_PARTY_CLIENT_ID = 'https://client.example.com/oauth/client.json';
const USER_CODE_SECRET = 'A'.repeat(43);

let attester: Awaited<ReturnType<typeof generateKeyPair>>;
let instance: Awaited<ReturnType<typeof generateKeyPair>>;
let instanceJwk: Record<string, unknown>;
let attesters: ClientAttesters;

beforeAll(async () => {
  attester = await generateKeyPair('ES256', { extractable: true });
  instance = await generateKeyPair('ES256', { extractable: true });
  instanceJwk = await exportJWK(instance.publicKey);
  attesters = clientAttesters({
    UTS_CLIENT_ATTESTERS: JSON.stringify({
      [ATTESTER]: {
        keys: [{ ...(await exportJWK(attester.publicKey)), alg: 'ES256', kid: 'attester-1' }],
      },
    }),
  });
});

async function attestedHeaders(clientId: string): Promise<Record<string, string>> {
  const now = Math.floor(Date.now() / 1000);
  const attestation = await new SignJWT({ cnf: { jwk: instanceJwk } })
    .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation+jwt' })
    .setIssuer(ATTESTER)
    .setSubject(clientId)
    .setExpirationTime(now + 3600)
    .sign(attester.privateKey);
  const pop = await new SignJWT({ jti: crypto.randomUUID() })
    .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation-pop+jwt' })
    .setIssuer(clientId)
    .setAudience(ISSUER)
    .setIssuedAt(now)
    .sign(instance.privateKey);
  return {
    [UTS_CLIENT_ATTESTATION_HEADERS.attestation]: attestation,
    [UTS_CLIENT_ATTESTATION_HEADERS.pop]: pop,
  };
}

function formRequest(
  path: string,
  fields: Record<string, string | string[]>,
  headers: Record<string, string> = {}
): Request {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    for (const item of Array.isArray(value) ? value : [value]) body.append(name, item);
  }
  return new Request(`${ISSUER}${path}`, {
    method: 'POST',
    body: body.toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
  });
}

function deviceDeps() {
  const createInputs: Array<Record<string, unknown>> = [];
  const state = { clients: 0, consumeJti: 0 };
  const consumed = new Set<string>();
  const grants = (async (
    work: (g: { consumeJti: (use: { jti: string }) => Promise<boolean> }) => Promise<unknown>
  ) =>
    work({
      consumeJti: async use => {
        state.consumeJti += 1;
        if (consumed.has(use.jti)) return false;
        consumed.add(use.jti);
        return true;
      },
    })) as never;
  const deps: DeviceDeps = {
    config: { endpoints: { issuer: ISSUER }, environment: 'production' },
    userCodeSecret: USER_CODE_SECRET,
    scopes: (scope: string) => UTS_SCOPE_REGISTRY[scope] ?? null,
    signIn: async (
      work: (store: {
        createDeviceCode: (
          input: Record<string, unknown>
        ) => Promise<{ outcome: 'created'; expiresAt: Date; interval: number }>;
      }) => Promise<unknown>
    ) =>
      work({
        createDeviceCode: async input => {
          createInputs.push(input);
          return { outcome: 'created', expiresAt: new Date(Date.now() + 600_000), interval: 5 };
        },
      }),
    thirdParty: {
      clients: async () => {
        state.clients += 1;
        throw new Error('unexpected third-party client lookup');
      },
      store: {},
    },
    clientAttesters: () => attesters,
    grants,
  } as never;
  return { deps, createInputs, state };
}

describe('POST /device_authorization resources', () => {
  it('deduplicates and sorts RFC 8707 resource indicators in ascending byte order', async () => {
    const { deps, createInputs } = deviceDeps();
    const response = await handleDeviceAuthorization(
      formRequest(
        '/device_authorization',
        {
          client_id: 'kilo-cli',
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          resource: [
            'urn:kilo:service:kilo-gateway',
            'https://ai-gateway.kilo.ai/api/v1/responses',
            'https://ai-gateway.kilo.ai',
            'https://ai-gateway.kilo.ai/api/v1/responses',
          ],
        },
        { 'CF-Connecting-IP': '198.51.100.11' }
      ),
      deps
    );
    expect(response.status).toBe(200);
    expect(createInputs).toHaveLength(1);
    expect(createInputs[0]).toMatchObject({
      resources: [
        'https://ai-gateway.kilo.ai',
        'https://ai-gateway.kilo.ai/api/v1/responses',
        'urn:kilo:service:kilo-gateway',
      ],
    });
  });

  it('applies the 16-resource cap after deduplication and rejects 17 distinct resources', async () => {
    const gatewayResources = [
      'https://ai-gateway.kilo.ai',
      'https://ai-gateway.kilo.ai/api/v1/chat/completions',
      'https://ai-gateway.kilo.ai/api/v1/responses',
      'https://ai-gateway.kilo.ai/api/v1/messages',
      'https://ai-gateway.kilo.ai/api/v1/embeddings',
      'https://ai-gateway.kilo.ai/api/v1/audio/transcriptions',
      'https://ai-gateway.kilo.ai/api/v1/systemone',
      'urn:kilo:service:kilo-gateway',
    ];
    const optionalResources = [
      'https://app.kilo.ai',
      'urn:kilo:service:kilo-api',
      'https://session-sync.kiloapps.io',
      'urn:kilo:service:session-sync',
      'https://auto-routing.kiloapps.io',
      'urn:kilo:service:auto-routing',
      'https://events.kiloapps.io',
      'urn:kilo:service:event-service',
    ];
    const sixteen = [...gatewayResources, ...optionalResources];
    const scopes = [
      KILO_GATEWAY_INFERENCE_SCOPE,
      'kilo-api:organizations.read',
      'session-sync:grants.exchange',
      'auto-routing:custom-router.decide',
      'event-service:events.subscribe',
    ];

    const atLimit = deviceDeps();
    const collapsed = await handleDeviceAuthorization(
      formRequest(
        '/device_authorization',
        {
          client_id: 'kilo-cli',
          scope: scopes.join(' '),
          // 32 raw parameters collapse to 16 distinct valid resources.
          resource: [...sixteen, ...[...sixteen].reverse()],
        },
        { 'CF-Connecting-IP': '198.51.100.12' }
      ),
      atLimit.deps
    );
    expect(collapsed.status).toBe(200);
    expect(atLimit.createInputs).toHaveLength(1);
    const expected = [...sixteen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(atLimit.createInputs[0]).toMatchObject({ resources: expected });

    const overLimit = deviceDeps();
    const rejected = await handleDeviceAuthorization(
      formRequest(
        '/device_authorization',
        {
          client_id: 'kilo-cli',
          scope: [...scopes, 'latency-ingest:telemetry.write'].join(' '),
          resource: [...sixteen, 'https://latency.kiloapps.io'],
        },
        { 'CF-Connecting-IP': '198.51.100.13', ...(await attestedHeaders('kilo-cli')) }
      ),
      overLimit.deps
    );
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: 'invalid_target' });
    expect(overLimit.createInputs).toEqual([]);
    expect(overLimit.state.consumeJti).toBe(0);
    expect(overLimit.state.clients).toBe(0);
  });
});

describe('POST /device_authorization client authentication guards', () => {
  it('refuses mixed attestation and confidential client authentication before client lookup', async () => {
    const basic = 'Basic a2lsbzpzZWNyZXQ=';
    const cases: Array<{
      name: string;
      headers?: Record<string, string>;
      fields?: Record<string, string>;
      status: number;
      challenge?: string;
    }> = [
      {
        name: 'attestation beside Basic Authorization',
        headers: { Authorization: basic },
        status: 401,
        challenge: 'Basic realm="uts"',
      },
      {
        name: 'attestation beside Bearer Authorization',
        headers: { Authorization: 'Bearer token' },
        status: 400,
      },
      {
        name: 'attestation beside body client_secret',
        fields: { client_secret: 'secret' },
        status: 400,
      },
      {
        name: 'Basic Authorization alone',
        headers: { Authorization: basic },
        status: 401,
        challenge: 'Basic realm="uts"',
      },
      {
        name: 'Authorization beside body client_secret',
        headers: { Authorization: 'Bearer token' },
        fields: { client_secret: 'secret' },
        status: 400,
      },
      {
        name: 'body client_secret',
        fields: { client_secret: 'secret' },
        status: 400,
      },
      {
        name: 'body client_assertion',
        fields: { client_assertion: 'assertion' },
        status: 400,
      },
      {
        name: 'body client_assertion_type',
        fields: { client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' },
        status: 400,
      },
    ];

    for (const testCase of cases) {
      const { deps, createInputs, state } = deviceDeps();
      const withAttestation = testCase.name.startsWith('attestation');
      const headers = {
        ...(withAttestation ? await attestedHeaders(THIRD_PARTY_CLIENT_ID) : {}),
        ...testCase.headers,
        'CF-Connecting-IP': '198.51.100.14',
      };
      const response = await handleDeviceAuthorization(
        formRequest(
          '/device_authorization',
          {
            client_id: THIRD_PARTY_CLIENT_ID,
            scope: KILO_GATEWAY_INFERENCE_SCOPE,
            ...testCase.fields,
          },
          headers
        ),
        deps
      );
      expect(response.status, testCase.name).toBe(testCase.status);
      expect(await response.json(), testCase.name).toMatchObject({ error: 'invalid_client' });
      if (testCase.challenge !== undefined) {
        expect(response.headers.get('WWW-Authenticate'), testCase.name).toBe(testCase.challenge);
      }
      expect(state.clients, testCase.name).toBe(0);
      expect(state.consumeJti, testCase.name).toBe(0);
      expect(createInputs, testCase.name).toEqual([]);
    }
  });
});

describe('POST /device_authorization PoP jti ordering', () => {
  it('does not consume the PoP jti when request validation answers 400', async () => {
    const { deps, createInputs, state } = deviceDeps();
    const headers = {
      ...(await attestedHeaders('kilo-cli')),
      'CF-Connecting-IP': '198.51.100.21',
    };
    const invalid = await handleDeviceAuthorization(
      formRequest('/device_authorization', { client_id: 'kilo-cli' }, headers),
      deps
    );
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: 'invalid_scope' });
    expect(state.consumeJti).toBe(0);
    expect(createInputs).toEqual([]);

    const valid = await handleDeviceAuthorization(
      formRequest(
        '/device_authorization',
        { client_id: 'kilo-cli', scope: KILO_GATEWAY_INFERENCE_SCOPE },
        headers
      ),
      deps
    );
    expect(valid.status).toBe(200);
    expect(state.consumeJti).toBe(1);
    expect(createInputs).toHaveLength(1);
  });

  it('does not consume the PoP jti when the anonymous write limit answers 429', async () => {
    const { deps, createInputs, state } = deviceDeps();
    const exhaustedIp = '198.51.100.22';
    const freshIp = '198.51.100.23';
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(anonymousWriteRetryAfter(exhaustedIp, 'device_authorization', Date.now())).toBeNull();
    }
    expect(
      anonymousWriteRetryAfter(exhaustedIp, 'device_authorization', Date.now())
    ).not.toBeNull();

    const headers = await attestedHeaders('kilo-cli');
    const limited = await handleDeviceAuthorization(
      formRequest(
        '/device_authorization',
        { client_id: 'kilo-cli', scope: KILO_GATEWAY_INFERENCE_SCOPE },
        { ...headers, 'CF-Connecting-IP': exhaustedIp }
      ),
      deps
    );
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: 'rate_limited' });
    expect(state.consumeJti).toBe(0);
    expect(createInputs).toEqual([]);

    const valid = await handleDeviceAuthorization(
      formRequest(
        '/device_authorization',
        { client_id: 'kilo-cli', scope: KILO_GATEWAY_INFERENCE_SCOPE },
        { ...headers, 'CF-Connecting-IP': freshIp }
      ),
      deps
    );
    expect(valid.status).toBe(200);
    expect(state.consumeJti).toBe(1);
    expect(createInputs).toHaveLength(1);
  });
});
