import type { MintBinding } from '@kilocode/service-token-client';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { describe, expect, it, vi } from 'vitest';
import type { SessionIngestBinding } from './session-ingest-binding.js';
import {
  SESSION_INGEST_SERVICE_AUTHORIZATION_HEADER,
  sessionIngest,
  sessionIngestAuthHeaders,
} from './session-ingest-auth.js';

const BROKER_KEY = 'synthetic-cloud-agent-next-test-broker-key';
const stsEnv = (STS: MintBinding) => ({
  STS,
  STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY,
  STS_ENVIRONMENT: 'production',
});

function mintingSts(token: string) {
  const requested: { audience: string; scope: string }[] = [];
  const binding: MintBinding = {
    async mintTokens({ tokens }) {
      requested.push(...tokens.map(({ audience, scope }) => ({ audience, scope })));
      return {
        status: 'ok',
        tokens: tokens.map(entry => ({
          ...entry,
          status: 'issued',
          token,
          jti: crypto.randomUUID(),
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      };
    },
  };
  return { binding, requested };
}

function fakeIngest() {
  const createSessionForCloudAgent = vi.fn(async () => ({ status: 'ready' }));
  const resolveTenantCloudAgentRootSession = vi.fn(async () => null);
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  const binding = {
    createSessionForCloudAgent,
    resolveTenantCloudAgentRootSession,
    fetch,
  } as unknown as SessionIngestBinding;
  return { binding, createSessionForCloudAgent, resolveTenantCloudAgentRootSession, fetch };
}

const createParams = {
  sessionId: 'ses_12345678901234567890123456',
  kiloUserId: 'usr_owner',
  cloudAgentSessionId: 'agent_owned_root',
} as never;

describe('sessionIngest', () => {
  it('passes the minted session-ingest:rpc.cloud-agent token as the trailing auth argument', async () => {
    const sts = mintingSts('sts-session-ingest-token');
    const ingest = fakeIngest();
    const waitUntil = vi.fn();
    const env = { SESSION_INGEST: ingest.binding, ...stsEnv(sts.binding) };

    await sessionIngest(env, { waitUntil }).createSessionForCloudAgent(createParams);
    await sessionIngest(env, { waitUntil }).resolveTenantCloudAgentRootSession(null, {
      kiloUserId: 'usr_owner',
      kiloSessionId: 'ses_12345678901234567890123456',
    });

    expect(ingest.createSessionForCloudAgent).toHaveBeenCalledWith(
      createParams,
      'sts-session-ingest-token'
    );
    expect(ingest.resolveTenantCloudAgentRootSession).toHaveBeenCalledWith(
      null,
      { kiloUserId: 'usr_owner', kiloSessionId: 'ses_12345678901234567890123456' },
      'sts-session-ingest-token'
    );
    expect(sts.requested).toContainEqual({
      audience: 'session-ingest',
      scope: 'session-ingest:rpc.cloud-agent',
    });
  });

  it('keeps the legacy tokenless call when the deployment has no STS binding', async () => {
    const ingest = fakeIngest();
    await sessionIngest({ SESSION_INGEST: ingest.binding }).createSessionForCloudAgent(
      createParams
    );
    expect(ingest.createSessionForCloudAgent).toHaveBeenCalledWith(createParams);
    expect(ingest.createSessionForCloudAgent.mock.calls[0]).toHaveLength(1);
  });

  it('keeps the legacy tokenless call when the broker key is not provisioned', async () => {
    const sts = mintingSts('unused');
    const ingest = fakeIngest();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await sessionIngest({
        SESSION_INGEST: ingest.binding,
        STS: sts.binding,
      }).createSessionForCloudAgent(createParams);
    } finally {
      warn.mockRestore();
    }
    expect(ingest.createSessionForCloudAgent.mock.calls[0]).toEqual([createParams]);
    expect(sts.requested).toEqual([]);
  });

  it('forwards fetch untouched', async () => {
    const sts = mintingSts('sts-session-ingest-token');
    const ingest = fakeIngest();
    const request = new Request('https://session-ingest/internal/session/x/export');
    await sessionIngest({ SESSION_INGEST: ingest.binding, ...stsEnv(sts.binding) }).fetch(request);
    expect(ingest.fetch.mock.calls).toEqual([[request]]);
    expect(sts.requested).toEqual([]);
  });
});

describe('sessionIngestAuthHeaders', () => {
  it('carries the minted token as a bearer service authorization header', async () => {
    const sts = mintingSts('sts-export-token');
    await expect(sessionIngestAuthHeaders(stsEnv(sts.binding))).resolves.toEqual({
      [SESSION_INGEST_SERVICE_AUTHORIZATION_HEADER]: 'Bearer sts-export-token',
    });
    expect(SESSION_INGEST_SERVICE_AUTHORIZATION_HEADER).toBe(INTERNAL_SERVICE_AUTHORIZATION_HEADER);
  });

  it('is empty without an STS binding', async () => {
    await expect(sessionIngestAuthHeaders({})).resolves.toEqual({});
  });
});
