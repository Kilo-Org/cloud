import { describe, expect, it } from 'vitest';

import { utsScopeEntry } from '@kilocode/uts-contracts';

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
});
