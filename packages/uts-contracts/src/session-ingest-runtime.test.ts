import { describe, expect, it } from 'vitest';
import {
  SESSION_INGEST_RUNTIME_ACTOR,
  SESSION_INGEST_RUNTIME_WRITE_SCOPE,
} from './session-ingest-runtime';
import { utsScopeEntry } from './scopes';
import { UtsAccessTokenClaimsSchema } from './token';
import { workflowScopeEligible } from './workflow-grants';

const NOW = 1_800_000_000;
const runtimeClaims = {
  iss: 'http://localhost:8800',
  aud: 'session-ingest',
  scope: SESSION_INGEST_RUNTIME_WRITE_SCOPE,
  sub: 'owner-1',
  client_id: SESSION_INGEST_RUNTIME_ACTOR,
  req: SESSION_INGEST_RUNTIME_ACTOR,
  act: { sub: SESSION_INGEST_RUNTIME_ACTOR },
  sid: '0f1e2d3c-4b5a-4968-8776-655443322110',
  jti: '9f1e2d3c-4b5a-4968-8776-655443322110',
  root_session_id: 'ses_0123456789abcdefghijklmnop',
  iat: NOW,
  exp: NOW + 300,
  env: 'development',
};

describe('the runtime Session Ingest token claims', () => {
  it('admit a five-minute token its one workload holds for one root session', () => {
    expect(UtsAccessTokenClaimsSchema.safeParse(runtimeClaims).success).toBe(true);
    expect(
      UtsAccessTokenClaimsSchema.safeParse({
        ...runtimeClaims,
        org: '1f1e2d3c-4b5a-4968-8776-655443322110',
      }).success
    ).toBe(true);
  });

  it.each([
    ['no root session', { root_session_id: undefined }],
    ['a malformed root session', { root_session_id: 'ses_short' }],
    ['no parent sid', { sid: undefined }],
    ['another actor', { act: { sub: 'kilo-mcp' } }],
    ['a nested actor', { act: { sub: SESSION_INGEST_RUNTIME_ACTOR, act: { sub: 'kilo-mcp' } } }],
    ['another requester', { req: 'kilo-mcp' }],
    ['another client', { client_id: 'kilo-cli' }],
    ['a bot marker', { bot_user: true }],
    ['a longer lifetime', { exp: NOW + 301 }],
  ] as const)('refuse %s', (_name, overrides) => {
    expect(UtsAccessTokenClaimsSchema.safeParse({ ...runtimeClaims, ...overrides }).success).toBe(
      false
    );
  });

  it('keep the root session claim off every other token', () => {
    expect(
      UtsAccessTokenClaimsSchema.safeParse({
        ...runtimeClaims,
        scope: 'session-ingest:sessions.write',
        client_id: 'kilo-cli',
        act: undefined,
        req: undefined,
      }).success
    ).toBe(false);
  });
});

describe('the runtime Session Ingest scope', () => {
  it('is never eligible for a durable workflow grant', () => {
    const entry = utsScopeEntry(SESSION_INGEST_RUNTIME_WRITE_SCOPE);
    if (entry === null) throw new Error('runtime scope is not registered');
    expect(entry.delegable).toBe(true);
    expect(workflowScopeEligible(SESSION_INGEST_RUNTIME_WRITE_SCOPE, entry)).toBe(false);
  });
});
