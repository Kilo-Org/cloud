import { createExecutionContext } from 'cloudflare:test';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE,
  UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH,
  UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import type { JwksSource } from '@kilocode/verify';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRequest, type MintOptions } from '../../src/http';
import { deployedStsCallers, resetStsCallerVerifier } from '../../src/sts-callers';
import { config, env } from './test-env';

/**
 * The selected-organization current-grant `/internal/` routes through the top-level `handleRequest`
 * dispatch: unconditional wiring with no feature-flag variables set, per-route dependency
 * construction, fail-closed unbound-store behavior, and the deployed entrypoint's admissions.
 */

type BuilderState = {
  factoryCalls: number;
  available: boolean;
  answer: boolean;
  requests: unknown[];
};

const builders = vi.hoisted(() => ({
  mcp: { factoryCalls: 0, available: true, answer: true, requests: [] as unknown[] },
  mobile: { factoryCalls: 0, available: true, answer: true, requests: [] as unknown[] },
}));

vi.mock('../../src/subjects/selected-organization-mcp', () => ({
  selectedOrganizationMcpCurrent: () => {
    builders.mcp.factoryCalls += 1;
    if (!builders.mcp.available) return undefined;
    return async (request: unknown) => {
      builders.mcp.requests.push(request);
      return { current: builders.mcp.answer };
    };
  },
}));

vi.mock('../../src/subjects/selected-organization', () => ({
  selectedOrganizationMobileCurrent: () => {
    builders.mobile.factoryCalls += 1;
    if (!builders.mobile.available) return undefined;
    return async (request: unknown) => {
      builders.mobile.requests.push(request);
      return { current: builders.mobile.answer };
    };
  },
}));

const STS_KID = 'sts-test-0';
const stsPair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
const stsJwks: JwksSource = async () => ({
  body: {
    keys: [{ ...(await exportJWK(stsPair.publicKey)), kid: STS_KID, alg: 'EdDSA', use: 'sig' }],
  },
  age: null,
  oldestAge: null,
});

async function stsToken(workload: string, scope: string) {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({ client_id: workload, req: workload, scope, env: 'development' })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: STS_KID })
    .setIssuer(LOCAL_STS_ISSUER)
    .setAudience('uts')
    .setSubject(`service:${workload}`)
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(stsPair.privateKey);
}

function deployedOptions(ctx: ExecutionContext): MintOptions {
  const callers = deployedStsCallers(config, ctx, () => stsJwks);
  return {
    authorizationHandoff: null,
    signer: null,
    scopes: utsScopeEntry,
    recordingMailer: null,
    serviceTokens: callers.serviceTokens,
    botTokenCallers: callers.botTokenCallers,
    runtimeDelegationCallers: callers.runtimeDelegationCallers,
    metadataFetcher: async () => {
      throw new Error('unexpected metadata fetch');
    },
    stsCallers: callers.stsCallers,
  };
}

const GRANT_ID = '00000000-0000-4000-8000-000000000001';
const ORG_ID = '00000000-0000-4000-8000-000000000002';
const mcpBody = {
  subject: 'user-1',
  grantId: GRANT_ID,
  organizationId: ORG_ID,
  clientId: 'https://client.example.com/oauth/client.json',
  scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
};
const mobileBody = {
  subject: 'user-1',
  grantId: GRANT_ID,
  organizationId: ORG_ID,
  clientId: KILO_MOBILE_CLIENT_ID,
  scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
};

const routes = [
  {
    name: 'MCP',
    path: UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH,
    body: mcpBody,
    own: 'mcp',
    sibling: 'mobile',
  },
  {
    name: 'mobile',
    path: UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH,
    body: mobileBody,
    own: 'mobile',
    sibling: 'mcp',
  },
] as const satisfies readonly {
  name: string;
  path: string;
  body: unknown;
  own: keyof typeof builders;
  sibling: keyof typeof builders;
}[];

function request(path: string, init: RequestInit = {}) {
  return new Request(`${config.endpoints.issuer}${path}`, init);
}

function post(path: string, body: unknown, token: string) {
  return request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  for (const state of Object.values(builders) as BuilderState[]) {
    state.factoryCalls = 0;
    state.available = true;
    state.answer = true;
    state.requests = [];
  }
  resetStsCallerVerifier();
});

afterEach(() => {
  resetStsCallerVerifier();
});

describe.each(routes)(
  '$name selected-organization current route dispatch',
  ({ path, body, own, sibling }) => {
    it('serves an authorized web POST unconditionally with { current: true } and no-store', async () => {
      const ctx = createExecutionContext();
      const token = await stsToken('web', UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE);
      const response = await handleRequest(post(path, body, token), env, ctx, deployedOptions(ctx));
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({ current: true });

      expect(builders[own].factoryCalls).toBe(1);
      expect(builders[own].requests).toEqual([body]);
      expect(builders[sibling].factoryCalls).toBe(0);
      expect(builders[sibling].requests).toEqual([]);
    });

    it('fails closed with 503 and Retry-After when its dependency builder returns undefined', async () => {
      builders[own].available = false;
      const ctx = createExecutionContext();
      const token = await stsToken('web', UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE);
      const response = await handleRequest(post(path, body, token), env, ctx, deployedOptions(ctx));
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).not.toBeNull();
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
      expect(builders[own].factoryCalls).toBe(1);
      expect(builders[sibling].factoryCalls).toBe(0);
    });

    it('returns 405 method_not_allowed with Allow: POST for GET through the deployed entrypoint', async () => {
      const response = await handleRequest(
        request(path, { method: 'GET' }),
        env,
        createExecutionContext()
      );
      expect(response.status).toBe(405);
      expect(response.headers.get('Allow')).toBe('POST');
      expect(await response.json()).toEqual({ error: 'method_not_allowed' });
    });

    it('returns 401 invalid_token for an invalid bearer through the deployed entrypoint', async () => {
      const response = await handleRequest(
        post(path, body, 'not-a-token'),
        env,
        createExecutionContext()
      );
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'invalid_token' });
    });

    it('refuses a non-web workload with 403', async () => {
      const ctx = createExecutionContext();
      const token = await stsToken(
        'cloud-agent-next',
        UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE
      );
      const response = await handleRequest(post(path, body, token), env, ctx, deployedOptions(ctx));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'insufficient_scope' });
    });
  }
);
