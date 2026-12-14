import type { UtsOrgsListItem, UtsSsoResolveResponse } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { stsSignInOrgAdmission } from '../../src/sso-authority/sts';
import {
  type AuthorityPorts,
  type OrgAuthorityAnswer,
  resolveOrgAuthority,
} from '../../src/sso-authority/ports';
import {
  browserSessionSatisfiesOrgSso,
  cliOrgAuthorityIsCurrent,
  selectedOrgAuthorityIsCurrent,
} from '../../src/subjects/selected-sso';

/**
 * The one authority read every gated statement hoists, and the proof predicates it feeds. A
 * required policy whose live authority cannot be resolved is a retryable failure, never a terminal
 * denial; a scope that always carries the selected organization's proof asks for that authority
 * even under an optional policy; and a membership that no longer holds admits nobody.
 */

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONNECTION = 'conn_target';
const WORKOS_ORGANIZATION = 'org_target';
const DOMAIN = 'target.example';
const FOREIGN = { connection: 'conn_foreign', organization: 'org_foreign' };

const listed = (ssoEnforcement: UtsOrgsListItem['ssoEnforcement']): UtsOrgsListItem => ({
  id: ORG,
  name: 'Target',
  role: 'member',
  ssoEnforcement,
});

const authority = (enforcement: 'required' | 'optional' | 'off'): UtsSsoResolveResponse => ({
  outcome: 'ok',
  appOrganizationId: ORG,
  orgName: 'Target',
  workosOrganizationId: WORKOS_ORGANIZATION,
  workosConnectionIds: [CONNECTION],
  workosConnectionId: CONNECTION,
  verifiedDomains: [DOMAIN],
  enforcement,
});

function ports(
  member: boolean,
  enforcement: 'required' | 'optional' | 'off',
  sso: UtsSsoResolveResponse = authority(enforcement)
): AuthorityPorts {
  return {
    orgs: async () => ({
      outcome: 'ok',
      organizations: member ? [listed(enforcement)] : [],
    }),
    sso: async () => sso,
  };
}

describe('resolveOrgAuthority', () => {
  it('answers a required authority it cannot resolve with a retryable failure', async () => {
    const answer = await resolveOrgAuthority(
      ports(true, 'required', { outcome: 'retry' }),
      'dev:subject',
      ORG
    );
    expect(answer).toEqual({ kind: 'unavailable' });
  });

  it('answers a missing membership as not_member, and a read failure as unavailable', async () => {
    expect(await resolveOrgAuthority(ports(false, 'off'), 'dev:subject', ORG)).toEqual({
      kind: 'not_member',
    });
    expect(
      await resolveOrgAuthority(
        { orgs: async () => ({ outcome: 'retry' }), sso: async () => authority('off') },
        'dev:subject',
        ORG
      )
    ).toEqual({ kind: 'unavailable' });
  });

  it('resolves the authority an optional policy would otherwise skip when the scope asks for it', async () => {
    const optional = await resolveOrgAuthority(ports(true, 'optional'), 'dev:subject', ORG);
    expect(optional).toEqual({
      kind: 'member',
      organization: listed('optional'),
      sso: { kind: 'not_checked' },
    });
    const required = await resolveOrgAuthority(ports(true, 'optional'), 'dev:subject', ORG, {
      requireSsoAuthority: true,
    });
    expect(required).toMatchObject({ kind: 'member', sso: { kind: 'ok' } });
    // A scope that asks for the proof gets the read's own answer: an organization Web holds no
    // WorkOS authority for is `absent`, never a skipped read that would admit any session.
    const missing = await resolveOrgAuthority(
      ports(true, 'optional', { outcome: 'not_found' }),
      'dev:subject',
      ORG,
      { requireSsoAuthority: true }
    );
    expect(missing).toMatchObject({ kind: 'member', sso: { kind: 'absent' } });
  });
});

describe('selected-organization proof predicates', () => {
  const member = (enforcement: 'required' | 'optional') =>
    ({
      kind: 'member',
      organization: listed(enforcement),
      sso: {
        kind: 'ok',
        appOrganizationId: ORG,
        orgName: 'Target',
        workosOrganizationId: WORKOS_ORGANIZATION,
        workosConnectionIds: [CONNECTION],
        workosConnectionId: CONNECTION,
        verifiedDomains: [DOMAIN],
        enforcement,
      },
    }) satisfies OrgAuthorityAnswer;

  it('requires the matching proof for an optional organization the scope named', () => {
    const answer = member('optional');
    expect(selectedOrgAuthorityIsCurrent(answer, FOREIGN)).toBe(false);
    expect(
      selectedOrgAuthorityIsCurrent(answer, {
        connection: CONNECTION,
        organization: WORKOS_ORGANIZATION,
      })
    ).toBe(true);
  });

  it('refuses every proof when the checked organization has no WorkOS authority', () => {
    // The read ran (a proof-carrying scope named the organization) and Web holds no authority:
    // no stored proof, matching or foreign, may count as current.
    const answer = {
      kind: 'member',
      organization: listed('optional'),
      sso: { kind: 'absent' },
    } satisfies OrgAuthorityAnswer;
    expect(
      selectedOrgAuthorityIsCurrent(answer, {
        connection: CONNECTION,
        organization: WORKOS_ORGANIZATION,
      })
    ).toBe(false);
    expect(selectedOrgAuthorityIsCurrent(answer, FOREIGN)).toBe(false);
  });

  it('admits no session whose membership is gone, and refuses a failed read', () => {
    expect(
      browserSessionSatisfiesOrgSso(
        { kind: 'not_member' },
        { ssoConnectionId: null, ssoOrganizationId: null }
      )
    ).toBe(false);
    expect(
      browserSessionSatisfiesOrgSso(
        { kind: 'member', organization: listed('off'), sso: { kind: 'not_checked' } },
        { ssoConnectionId: FOREIGN.connection, ssoOrganizationId: FOREIGN.organization }
      )
    ).toBe(true);
    let thrown: unknown;
    try {
      browserSessionSatisfiesOrgSso(
        { kind: 'unavailable' },
        {
          ssoConnectionId: null,
          ssoOrganizationId: null,
        }
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ failure: 'retryable' });
  });

  it('keeps the CLI permission-policy grant to one live connection and a verified domain', () => {
    const answer = member('required');
    const proof = { connection: CONNECTION, organization: WORKOS_ORGANIZATION };
    expect(cliOrgAuthorityIsCurrent(answer, proof)).toBe(true);
    if (answer.kind !== 'member' || answer.sso.kind !== 'ok') throw new Error('unexpected answer');
    const two = {
      ...answer,
      sso: {
        ...answer.sso,
        workosConnectionIds: [CONNECTION, 'conn_second'],
      },
    };
    expect(cliOrgAuthorityIsCurrent(two, proof)).toBe(false);
    const noDomain = { ...answer, sso: { ...answer.sso, verifiedDomains: [] } };
    expect(cliOrgAuthorityIsCurrent(noDomain, proof)).toBe(false);
  });
});

describe('stsSignInOrgAdmission', () => {
  const config = { environment: 'production' } as Parameters<typeof stsSignInOrgAdmission>[1];
  const ctx = { waitUntil: () => undefined };
  const stsBinding = {
    mintTokens: vi.fn(async () => ({
      status: 'ok' as const,
      tokens: [
        {
          status: 'issued' as const,
          audience: 'web',
          scope: 'web:uts-orgs.list',
          token: 'sts-test-token',
          jti: 'test-mint-id',
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        },
      ],
    })),
  };

  it('negotiates the explicit body verdict and maps a new writer with no legacy header', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const admission = stsSignInOrgAdmission(
        stsBinding as unknown as Parameters<typeof stsSignInOrgAdmission>[0],
        config,
        ctx
      );

      fetchSpy.mockResolvedValueOnce(
        Response.json({ outcome: 'ok', organizations: [], signInAdmission: 'invited' })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toBe('invited');
      const firstInit = fetchSpy.mock.calls[0]?.[1];
      const sent = new Headers(firstInit?.headers);
      expect(sent.get('x-uts-orgs-purpose')).toBe('signin');
      expect(sent.get('x-uts-signin-admission')).toBe('explicit-v1');

      fetchSpy.mockResolvedValueOnce(
        Response.json({ outcome: 'ok', organizations: [], signInAdmission: 'denied' })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toBe('denied');

      fetchSpy.mockResolvedValueOnce(
        Response.json({
          outcome: 'ok',
          organizations: [listed('required')],
          signInAdmission: 'member',
        })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toBe('member');

      fetchSpy.mockResolvedValueOnce(
        Response.json({ outcome: 'not_found', signInAdmission: 'denied' })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toBe('denied');

      fetchSpy.mockResolvedValueOnce(
        Response.json({ outcome: 'retry', signInAdmission: 'unavailable' })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toBe('unavailable');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('translates an old writer: strict body and pending-invite header, no verdict field', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const admission = stsSignInOrgAdmission(
        stsBinding as unknown as Parameters<typeof stsSignInOrgAdmission>[0],
        config,
        ctx
      );

      fetchSpy.mockResolvedValueOnce(
        Response.json(
          { outcome: 'ok', organizations: [] },
          { headers: { 'x-uts-pending-workos-invite': '1' } }
        )
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toBe('invited');

      fetchSpy.mockResolvedValueOnce(Response.json({ outcome: 'ok', organizations: [] }));
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toBe('denied');

      fetchSpy.mockResolvedValueOnce(
        Response.json({ outcome: 'ok', organizations: [listed('required')] })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toBe('member');

      fetchSpy.mockResolvedValueOnce(Response.json({ outcome: 'not_found' }));
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toBe('denied');

      fetchSpy.mockResolvedValueOnce(Response.json({ outcome: 'retry' }));
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toBe('unavailable');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('lets the body verdict win over a contradictory legacy header', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const admission = stsSignInOrgAdmission(
        stsBinding as unknown as Parameters<typeof stsSignInOrgAdmission>[0],
        config,
        ctx
      );

      fetchSpy.mockResolvedValueOnce(
        Response.json(
          { outcome: 'ok', organizations: [], signInAdmission: 'denied' },
          { headers: { 'x-uts-pending-workos-invite': '1' } }
        )
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toBe('denied');

      // A verdict that contradicts its own list admits nobody: retry, never `member`.
      fetchSpy.mockResolvedValueOnce(
        Response.json({ outcome: 'ok', organizations: [], signInAdmission: 'member' })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toBe('unavailable');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
