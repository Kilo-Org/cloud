import { describe, expect, it } from 'vitest';

import {
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  utsScopeEntry,
} from '@kilocode/uts-contracts';

import { scopeRefusal, type NativeSignInDeps } from '../../src/signin/native/routes';

const deps = { scopes: utsScopeEntry } as NativeSignInDeps;
const ORG = '4a091774-1b6e-49c9-9e13-899dffac2452';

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

  it('refuses an organization-bound pending-interactions scope beside another scope', async () => {
    const result = scopeRefusal(
      {
        client_id: 'kilo-mobile',
        scope: [KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE, 'kilo-api:profile.read'],
        org: ORG,
      },
      deps
    );
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
  });

  it('admits the personal pending-interactions scope beside another scope without an organization', () => {
    expect(
      scopeRefusal(
        {
          client_id: 'kilo-mobile',
          scope: [KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE, 'kilo-api:profile.read'],
        },
        deps
      )
    ).toEqual({
      scopes: [KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE, 'kilo-api:profile.read'].sort(),
      audiences: ['kilo-api'],
    });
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
