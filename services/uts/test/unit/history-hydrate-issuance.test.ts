import { describe, expect, it } from 'vitest';
import { utsScopeEntry } from '@kilocode/uts-contracts';
import { deployedScopeRegistry } from '../../src/http';
import type { Env } from '../../src/env';

const HYDRATE = 'kilo-api:cloud-agent.session-history.hydrate';

describe('history hydrate issuance selector', () => {
  it('hides exactly the hydrate scope while the selector is off', () => {
    const scopes = deployedScopeRegistry({} as Env);
    expect(scopes(HYDRATE)).toBeNull();
    expect(scopes('kilo-api:profile.read')).toEqual(utsScopeEntry('kilo-api:profile.read'));
  });

  it('serves the registry unchanged while the selector is on', () => {
    const scopes = deployedScopeRegistry({ UTS_HISTORY_HYDRATE_ISSUANCE: 'true' } as Env);
    expect(scopes(HYDRATE)).toEqual(utsScopeEntry(HYDRATE));
  });
});
