import { describe, expect, it } from 'vitest';
import type { SessionCredentialGrant } from '../../sandbox-control/session-credentials.js';
import {
  hasAcceptedScopeHandleFromStore,
  listAcceptedHandlesForScopeFromStore,
  lookupAcceptedHandleDigestFromStore,
  type AcceptedHandleFence,
  type AcceptedHandleStore,
} from './accepted-handles.js';
import {
  decideRenewedScopeCandidate,
  selectScopeHandleCandidates,
  type ScopeHandleRoute,
} from './scope-handle-resolution.js';

const DIRECTORY = '/repo';
const MEMBER = { sessionId: 's1', kiloSessionId: 'k1' };

function grantWith(overrides: { expiresAt: number }): SessionCredentialGrant {
  return {
    scopeId: 'scope-1',
    userId: 'user-1',
    orgId: 'org-1',
    directory: DIRECTORY,
    expiresAt: overrides.expiresAt,
    members: [MEMBER, { sessionId: 's2', kiloSessionId: 'k2' }],
  } as unknown as SessionCredentialGrant;
}

function route(sessionId: string, kiloSessionId: string, state = 'ready'): ScopeHandleRoute {
  return { sessionId, state, spec: { kiloSessionId, directory: DIRECTORY } };
}

describe('selectScopeHandleCandidates', () => {
  it('returns no candidates for an expired grant', () => {
    const grant = grantWith({ expiresAt: 1_000 });
    const routes = [route('s1', 'k1'), route('s2', 'k2')];
    expect(
      selectScopeHandleCandidates({ grant, routes, issuerSessionId: 's1', now: 2_000 })
    ).toEqual([]);
  });

  it('rejects a grant at the exact expiration boundary', () => {
    const grant = grantWith({ expiresAt: 2_000 });
    const routes = [route('s1', 'k1')];
    expect(
      selectScopeHandleCandidates({ grant, routes, issuerSessionId: 's1', now: 2_000 })
    ).toEqual([]);
  });

  it('uses Date.now() by default', () => {
    const expired = grantWith({ expiresAt: Date.now() - 1_000 });
    const active = grantWith({ expiresAt: Date.now() + 60_000 });
    const routes = [route('s1', 'k1')];
    expect(selectScopeHandleCandidates({ grant: expired, routes, issuerSessionId: 's1' })).toEqual(
      []
    );
    expect(
      selectScopeHandleCandidates({ grant: active, routes, issuerSessionId: 's1' })
    ).toHaveLength(1);
  });

  it('preserves active-member filtering and ordering for an unexpired grant', () => {
    const grant = grantWith({ expiresAt: 10_000 });
    const routes = [route('s1', 'k1', 'preparing'), route('s2', 'k2', 'ready')];
    const candidates = selectScopeHandleCandidates({
      grant,
      routes,
      issuerSessionId: 's1',
      now: 1_000,
    });
    expect(candidates.map(candidate => candidate.member.sessionId)).toEqual(['s2', 's1']);
    expect(candidates.map(candidate => candidate.ready)).toEqual([true, false]);
  });
});

describe('accepted-handle store selectors', () => {
  const fence: AcceptedHandleFence = {
    plane: 'control',
    allocationId: 'alloc-1',
    providerInstanceId: 'provider-1',
    connectionId: 'conn-1',
    wrapperInstanceId: 'wrapper-1',
  };
  const digest = 'a'.repeat(64);

  it('keeps an expired entry as the adoption marker while serving lookups reject it', () => {
    const store: AcceptedHandleStore = {
      'scope-1': [
        {
          handleDigest: digest,
          issuerSessionId: 's1',
          scopeId: 'scope-1',
          exp: 100,
          fence,
        },
      ],
    };

    expect(hasAcceptedScopeHandleFromStore(store, 'scope-1', fence)).toBe(true);
    expect(listAcceptedHandlesForScopeFromStore(store, 'scope-1', fence, 200)).toEqual([]);
    expect(lookupAcceptedHandleDigestFromStore(store, digest, fence, 200)).toBeUndefined();
  });

  it('serves an unexpired entry under the same control binding', () => {
    const store: AcceptedHandleStore = {
      'scope-1': [
        {
          handleDigest: digest,
          issuerSessionId: 's1',
          scopeId: 'scope-1',
          exp: 300,
          fence,
        },
      ],
    };
    const reconnected = { ...fence, connectionId: 'conn-2' };

    expect(listAcceptedHandlesForScopeFromStore(store, 'scope-1', reconnected, 200)).toHaveLength(
      1
    );
    expect(lookupAcceptedHandleDigestFromStore(store, digest, reconnected, 200)).toMatchObject({
      scopeGrantId: 'scope-1',
    });
  });
});

describe('decideRenewedScopeCandidate', () => {
  it('denies an expired grant after renewal, including at the exact boundary', () => {
    const member = MEMBER;
    const routes = [route('s1', 'k1')];
    expect(
      decideRenewedScopeCandidate({
        bindingMatches: true,
        grant: grantWith({ expiresAt: 1_000 }),
        member,
        route: routes[0],
        now: 2_000,
      })
    ).toBe('deny');
    expect(
      decideRenewedScopeCandidate({
        bindingMatches: true,
        grant: grantWith({ expiresAt: 2_000 }),
        member,
        route: routes[0],
        now: 2_000,
      })
    ).toBe('deny');
  });

  it('uses Date.now() by default when checking expiry', () => {
    expect(
      decideRenewedScopeCandidate({
        bindingMatches: true,
        grant: grantWith({ expiresAt: Date.now() - 1_000 }),
        member: MEMBER,
        route: route('s1', 'k1'),
      })
    ).toBe('deny');
    expect(
      decideRenewedScopeCandidate({
        bindingMatches: true,
        grant: grantWith({ expiresAt: Date.now() + 60_000 }),
        member: MEMBER,
        route: route('s1', 'k1'),
      })
    ).toBe('serve');
  });

  it('preserves deny, skip, and serve outcomes for unexpired grants', () => {
    const grant = grantWith({ expiresAt: 10_000 });
    const now = 1_000;
    expect(
      decideRenewedScopeCandidate({
        bindingMatches: false,
        grant,
        member: MEMBER,
        route: route('s1', 'k1'),
        now,
      })
    ).toBe('deny');
    expect(
      decideRenewedScopeCandidate({
        bindingMatches: true,
        grant: null,
        member: MEMBER,
        route: route('s1', 'k1'),
        now,
      })
    ).toBe('deny');
    expect(
      decideRenewedScopeCandidate({
        bindingMatches: true,
        grant,
        member: { sessionId: 'removed', kiloSessionId: 'k3' },
        route: route('removed', 'k3'),
        now,
      })
    ).toBe('skip');
    expect(
      decideRenewedScopeCandidate({
        bindingMatches: true,
        grant,
        member: MEMBER,
        route: route('s1', 'k1', 'failed'),
        now,
      })
    ).toBe('skip');
    expect(
      decideRenewedScopeCandidate({
        bindingMatches: true,
        grant,
        member: MEMBER,
        route: {
          sessionId: 's1',
          state: 'ready',
          spec: { kiloSessionId: 'k1', directory: '/other' },
        },
        now,
      })
    ).toBe('skip');
    expect(
      decideRenewedScopeCandidate({
        bindingMatches: true,
        grant,
        member: MEMBER,
        route: route('s1', 'k1'),
        now,
      })
    ).toBe('serve');
  });
});
