import { describe, expect, it } from 'vitest';

import {
  KILO_API_AUDIENCE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  KILO_MOBILE_REDIRECT_URI,
  utsScopeEntry,
} from '@kilocode/uts-contracts';

import { scopeRefusal, type NativeSignInDeps } from '../../src/signin/native/routes';

const deps = { scopes: utsScopeEntry } as NativeSignInDeps;
const ORG = '4a091774-1b6e-49c9-9e13-899dffac2452';
const MOBILE_SCOPE = KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE;

type MobileBody = {
  client_id: string;
  scope: string[];
  org?: string;
  redirect_uri?: string;
  state?: string;
};

function mobileBody(overrides: Partial<MobileBody> = {}): MobileBody {
  return {
    client_id: KILO_MOBILE_CLIENT_ID,
    scope: [MOBILE_SCOPE],
    org: ORG,
    redirect_uri: KILO_MOBILE_REDIRECT_URI,
    state: 'native-state',
    ...overrides,
  };
}

function body(org: string | undefined) {
  return {
    client_id: 'kilo-mobile',
    scope: ['session-ingest:sessions.diff'],
    ...(org === undefined ? {} : { org }),
  };
}

describe('native sign-in scope policy', () => {
  it('refuses an organization-bound personal-only scope before storing a code', async () => {
    const result = scopeRefusal(body(ORG), deps);
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
  });

  it('admits the same personal scope without an organization', () => {
    expect(scopeRefusal(body(undefined), deps)).toEqual({
      scopes: ['session-ingest:sessions.diff'],
      audiences: ['session-ingest'],
    });
  });

  it('admits the mobile org-pending scope for its client, callback and state', () => {
    expect(scopeRefusal(mobileBody(), deps)).toEqual({
      scopes: [MOBILE_SCOPE],
      audiences: [KILO_API_AUDIENCE],
    });
  });

  it('refuses a bundled mobile org-pending scope before settling a sign-in', async () => {
    const result = scopeRefusal(mobileBody({ scope: [MOBILE_SCOPE, 'kilo-api:todos.read'] }), deps);
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
  });

  it('refuses a mobile org-pending request without state before settling a sign-in', async () => {
    const { state: _state, ...withoutState } = mobileBody();
    const result = scopeRefusal(withoutState, deps);
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('refuses a blank mobile org-pending state before settling a sign-in', async () => {
    const result = scopeRefusal(mobileBody({ state: '   ' }), deps);
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('refuses a mobile org-pending request on another redirect URI', async () => {
    const result = scopeRefusal(
      mobileBody({ redirect_uri: 'https://client.example/callback' }),
      deps
    );
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
  });

  it('validates named resources against scopes without the scope audience cap', async () => {
    const fixture = utsScopeEntry('session-ingest:sessions.diff');
    if (fixture === null) throw new Error('missing fixture scope');
    const resourceDeps = {
      config: { environment: 'development' },
      scopes: (scope: string) => ({ ...fixture, audience: scope.split(':')[0] }),
    } as NativeSignInDeps;
    const result = scopeRefusal(
      {
        client_id: 'kilo-mobile',
        scope: Array.from({ length: 9 }, (_, index) => `service${index}:read`),
        resource: ['urn:kilo:service:service0'],
      },
      resourceDeps
    );
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: 'invalid_target',
      error_description: 'each resource must name a Kilo service that a scope belongs to',
    });
  });
});
