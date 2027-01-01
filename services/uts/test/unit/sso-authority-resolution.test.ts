import {
  UtsOrgsListResponseSchema,
  type UtsOrgsListItem,
  type UtsOrgsListResponse,
  type UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import {
  stsOrgsDirectory,
  stsSignInOrgAdmission,
  stsSsoAuthority,
} from '../../src/sso-authority/sts';
import {
  type AuthorityPorts,
  type OrgAuthorityAnswer,
  invalidateRequiredSsoHint,
  resetRequiredSsoHints,
  resolveOrgAuthority,
} from '../../src/sso-authority/ports';
import { parseTraceContext, runWithTraceContext } from '../../src/trace';
import {
  assertAuthorityFence,
  assertMembershipAuthorityFence,
  browserSessionSatisfiesOrgSso,
  browserSessionSatisfiesOrgSsoById,
  browserSessionSatisfiesOrgSsoLocked,
  cliOrgAuthorityIsCurrent,
  membershipAuthorityFenced,
  selectedOrgAuthorityIsCurrent,
  selectedOrgSsoFromLockedBrowserSession,
  storedOrgAuthority,
  subjectAuthorityHeld,
} from '../../src/subjects/selected-sso';

const BROKER_PROOF = {
  key: 'synthetic-uts-sso-authority-test-broker-key',
  caller: 'uts',
  environment: 'production',
} as const;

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

beforeEach(() => {
  resetRequiredSsoHints();
});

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

describe('required-SSO prefetch hints', () => {
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(res => {
      resolve = res;
    });
    return { promise, resolve };
  };

  const requiredPorts = (orgId: string): AuthorityPorts => ({
    orgs: async () => ({
      outcome: 'ok',
      organizations: [{ ...listed('required'), id: orgId }],
    }),
    sso: async () => authority('required'),
  });

  it('warms the hint and dispatches both reads before membership resolves', async () => {
    await resolveOrgAuthority(ports(true, 'required'), 'dev:subject', ORG);

    const membership = deferred<UtsOrgsListResponse>();
    let ssoCalls = 0;
    const pending = resolveOrgAuthority(
      {
        orgs: async () => await membership.promise,
        sso: async () => {
          ssoCalls += 1;
          return authority('required');
        },
      },
      'dev:subject',
      ORG
    );
    // Both ports were called synchronously, before the membership answer resolved.
    expect(ssoCalls).toBe(1);
    membership.resolve({ outcome: 'ok', organizations: [listed('required')] });
    await expect(pending).resolves.toMatchObject({ kind: 'member', sso: { kind: 'ok' } });
  });

  it('never calls the SSO port for a cold non-required organization', async () => {
    let ssoCalls = 0;
    const answer = await resolveOrgAuthority(
      {
        orgs: async () => ({ outcome: 'ok', organizations: [listed('optional')] }),
        sso: async () => {
          ssoCalls += 1;
          return authority('optional');
        },
      },
      'dev:subject',
      ORG
    );
    expect(ssoCalls).toBe(0);
    expect(answer).toEqual({
      kind: 'member',
      organization: listed('optional'),
      sso: { kind: 'not_checked' },
    });
  });

  it('invalidates the hint when live membership stops requiring SSO', async () => {
    await resolveOrgAuthority(ports(true, 'required'), 'dev:subject', ORG);

    let speculativeCalls = 0;
    const optional = await resolveOrgAuthority(
      {
        orgs: async () => ({ outcome: 'ok', organizations: [listed('optional')] }),
        sso: async () => {
          speculativeCalls += 1;
          return authority('optional');
        },
      },
      'dev:subject',
      ORG
    );
    expect(speculativeCalls).toBe(1);
    expect(optional).toMatchObject({ kind: 'member', sso: { kind: 'not_checked' } });

    let nextCalls = 0;
    await resolveOrgAuthority(
      {
        orgs: async () => ({ outcome: 'ok', organizations: [listed('optional')] }),
        sso: async () => {
          nextCalls += 1;
          return authority('optional');
        },
      },
      'dev:subject',
      ORG
    );
    expect(nextCalls).toBe(0);
  });

  it('supports explicit invalidate and reset helpers', async () => {
    await resolveOrgAuthority(ports(true, 'required'), 'dev:subject', ORG);
    invalidateRequiredSsoHint(ORG.toUpperCase());

    let calls = 0;
    await resolveOrgAuthority(
      {
        orgs: async () => ({ outcome: 'ok', organizations: [listed('optional')] }),
        sso: async () => {
          calls += 1;
          return authority('optional');
        },
      },
      'dev:subject',
      ORG
    );
    expect(calls).toBe(0);

    await resolveOrgAuthority(ports(true, 'required'), 'dev:subject', ORG);
    resetRequiredSsoHints();
    calls = 0;
    await resolveOrgAuthority(
      {
        orgs: async () => ({ outcome: 'ok', organizations: [listed('optional')] }),
        sso: async () => {
          calls += 1;
          return authority('optional');
        },
      },
      'dev:subject',
      ORG
    );
    expect(calls).toBe(0);
  });

  it('expires hints after five minutes', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      await resolveOrgAuthority(ports(true, 'required'), 'dev:subject', ORG);
      now.mockReturnValue(1_000 + 5 * 60 * 1000);
      let calls = 0;
      await resolveOrgAuthority(
        {
          orgs: async () => ({ outcome: 'ok', organizations: [listed('optional')] }),
          sso: async () => {
            calls += 1;
            return authority('optional');
          },
        },
        'dev:subject',
        ORG
      );
      expect(calls).toBe(0);
    } finally {
      now.mockRestore();
    }
  });

  it('evicts the oldest hint at the bounded size', async () => {
    for (let i = 0; i < 1024; i += 1) {
      await resolveOrgAuthority(requiredPorts(`org-${i}`), 'dev:subject', `org-${i}`);
    }
    await resolveOrgAuthority(requiredPorts('org-1024'), 'dev:subject', 'org-1024');

    let calls = 0;
    const answer = await resolveOrgAuthority(
      {
        orgs: async () => ({ outcome: 'ok', organizations: [] }),
        sso: async () => {
          calls += 1;
          return authority('required');
        },
      },
      'dev:subject',
      'org-0'
    );
    expect(calls).toBe(0);
    expect(answer).toEqual({ kind: 'not_member' });
  });

  it('discards speculative SSO failures and rejections for non-required members', async () => {
    await resolveOrgAuthority(ports(true, 'required'), 'dev:subject', ORG);
    const failed = await resolveOrgAuthority(
      {
        orgs: async () => ({ outcome: 'ok', organizations: [listed('optional')] }),
        sso: async () => ({ outcome: 'retry' }),
      },
      'dev:subject',
      ORG
    );
    expect(failed).toMatchObject({ kind: 'member', sso: { kind: 'not_checked' } });

    await resolveOrgAuthority(ports(true, 'required'), 'dev:subject', ORG);
    const rejected = await resolveOrgAuthority(
      {
        orgs: async () => ({ outcome: 'ok', organizations: [listed('optional')] }),
        sso: async () => {
          throw new Error('speculative sso failure');
        },
      },
      'dev:subject',
      ORG
    );
    expect(rejected).toMatchObject({ kind: 'member', sso: { kind: 'not_checked' } });
  });

  it('waits for a speculative SSO read to settle before early exits', async () => {
    const cases: Array<{
      name: string;
      orgs: () => Promise<UtsOrgsListResponse>;
      expected: OrgAuthorityAnswer;
    }> = [
      {
        name: 'unavailable membership',
        orgs: async () => ({ outcome: 'retry' }),
        expected: { kind: 'unavailable' },
      },
      {
        name: 'absent membership',
        orgs: async () => ({ outcome: 'ok', organizations: [] }),
        expected: { kind: 'not_member' },
      },
      {
        name: 'non-required member',
        orgs: async () => ({ outcome: 'ok', organizations: [listed('optional')] }),
        expected: {
          kind: 'member',
          organization: listed('optional'),
          sso: { kind: 'not_checked' },
        },
      },
    ];
    for (const testCase of cases) {
      await resolveOrgAuthority(ports(true, 'required'), 'dev:subject', ORG);
      const speculative = deferred<UtsSsoResolveResponse>();
      let settled = false;
      const result = resolveOrgAuthority(
        { orgs: testCase.orgs, sso: async () => await speculative.promise },
        'dev:subject',
        ORG
      ).then(answer => {
        settled = true;
        return answer;
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(settled, testCase.name).toBe(false);
      speculative.resolve(authority('required'));
      await expect(result, testCase.name).resolves.toEqual(testCase.expected);
      expect(settled, testCase.name).toBe(true);
    }
  });

  it('waits for a speculative SSO read to settle when membership throws', async () => {
    await resolveOrgAuthority(ports(true, 'required'), 'dev:subject', ORG);
    const speculative = deferred<UtsSsoResolveResponse>();
    let ssoSettled = false;
    let resultSettled = false;
    let ssoSettledWhenResultSettled = false;
    const result = resolveOrgAuthority(
      {
        orgs: async () => {
          throw new Error('membership failed');
        },
        sso: async () => {
          const value = await speculative.promise;
          ssoSettled = true;
          return value;
        },
      },
      'dev:subject',
      ORG
    ).catch(error => {
      resultSettled = true;
      ssoSettledWhenResultSettled = ssoSettled;
      return error as Error;
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(resultSettled).toBe(false);
    speculative.resolve(authority('required'));
    await expect(result).resolves.toBeInstanceOf(Error);
    expect(resultSettled).toBe(true);
    expect(ssoSettledWhenResultSettled).toBe(true);
  });

  it('awaits both required reads before propagating a rejection', async () => {
    const speculative = deferred<UtsSsoResolveResponse>();
    let ssoSettled = false;
    let resultSettled = false;
    let ssoSettledWhenResultSettled = false;
    const result = resolveOrgAuthority(
      {
        orgs: async () => {
          throw new Error('membership failed');
        },
        sso: async () => {
          const value = await speculative.promise;
          ssoSettled = true;
          return value;
        },
      },
      'dev:subject',
      ORG,
      { requireSsoAuthority: true }
    ).catch(error => {
      resultSettled = true;
      ssoSettledWhenResultSettled = ssoSettled;
      return error as Error;
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(resultSettled).toBe(false);
    speculative.resolve(authority('required'));
    await expect(result).resolves.toBeInstanceOf(Error);
    expect(resultSettled).toBe(true);
    expect(ssoSettledWhenResultSettled).toBe(true);
  });

  it('lets membership decide first while discarding a speculative SSO rejection', async () => {
    await resolveOrgAuthority(ports(true, 'required'), 'dev:subject', ORG);
    const unavailable = await resolveOrgAuthority(
      {
        orgs: async () => ({ outcome: 'retry' }),
        sso: async () => {
          throw new Error('speculative sso failure');
        },
      },
      'dev:subject',
      ORG
    );
    expect(unavailable).toEqual({ kind: 'unavailable' });

    await resolveOrgAuthority(ports(true, 'required'), 'dev:subject', ORG);
    const absent = await resolveOrgAuthority(
      {
        orgs: async () => ({ outcome: 'ok', organizations: [] }),
        sso: async () => {
          throw new Error('speculative sso failure');
        },
      },
      'dev:subject',
      ORG
    );
    expect(absent).toEqual({ kind: 'not_member' });
  });
});

describe('authority version propagation', () => {
  it('carries authority_version from the orgs answer onto member and not_member answers', async () => {
    const at = (member: boolean): AuthorityPorts => ({
      orgs: async () => ({
        outcome: 'ok',
        organizations: member ? [listed('off')] : [],
        authority_version: 4242,
      }),
      sso: async () => authority('off'),
    });
    await expect(resolveOrgAuthority(at(true), 'dev:subject', ORG)).resolves.toMatchObject({
      kind: 'member',
      authorityVersion: 4242,
    });
    await expect(resolveOrgAuthority(at(false), 'dev:subject', ORG)).resolves.toEqual({
      kind: 'not_member',
      authorityVersion: 4242,
    });
    // A port that answers without the field carries no version downstream.
    await expect(resolveOrgAuthority(ports(true, 'off'), 'dev:subject', ORG)).resolves.toEqual({
      kind: 'member',
      organization: listed('off'),
      sso: { kind: 'not_checked' },
    });
  });

  it('sends x-uts-authority-version: 1 on orgs-list and sso-resolve and parses the version', async () => {
    const binding = {
      mintTokens: async (request: { tokens: { audience: string; scope: string }[] }) => ({
        status: 'ok' as const,
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued' as const,
          audience,
          scope,
          token: 'sts-test-token',
          jti: `jti-${scope}`,
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      }),
    };
    const config = { environment: 'production' } as Parameters<typeof stsOrgsDirectory>[1];
    const ctx = { waitUntil: () => undefined };
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const orgs = stsOrgsDirectory(
        binding as unknown as Parameters<typeof stsOrgsDirectory>[0],
        config,
        ctx,
        BROKER_PROOF
      );
      fetchSpy.mockResolvedValueOnce(
        Response.json({ outcome: 'ok', organizations: [], authority_version: 77 })
      );
      await expect(orgs({ appUserId: 'user-1' })).resolves.toMatchObject({
        outcome: 'ok',
        authority_version: 77,
      });
      expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).get('x-uts-authority-version')).toBe(
        '1'
      );
      // A membership answer no fence can compare is no answer.
      fetchSpy.mockResolvedValueOnce(Response.json({ outcome: 'ok', organizations: [] }));
      await expect(orgs({ appUserId: 'user-1' })).resolves.toEqual({ outcome: 'retry' });

      const sso = stsSsoAuthority(
        binding as unknown as Parameters<typeof stsSsoAuthority>[0],
        config,
        ctx,
        BROKER_PROOF
      );
      fetchSpy.mockResolvedValueOnce(
        Response.json({ ...authority('required'), organization_authority_version: 9 })
      );
      await expect(sso({ kind: 'organization', appOrganizationId: ORG })).resolves.toMatchObject({
        outcome: 'ok',
        organization_authority_version: 9,
      });
      expect(new Headers(fetchSpy.mock.calls[2]?.[1]?.headers).get('x-uts-authority-version')).toBe(
        '1'
      );
      // A zero version is a real version and passes through; a missing one is no answer.
      fetchSpy.mockResolvedValueOnce(
        Response.json({ ...authority('required'), organization_authority_version: 0 })
      );
      await expect(sso({ kind: 'organization', appOrganizationId: ORG })).resolves.toMatchObject({
        outcome: 'ok',
        organization_authority_version: 0,
      });
      fetchSpy.mockResolvedValueOnce(Response.json(authority('required')));
      await expect(sso({ kind: 'organization', appOrganizationId: ORG })).resolves.toEqual({
        outcome: 'retry',
      });
      fetchSpy.mockResolvedValueOnce(Response.json({ outcome: 'not_found' }));
      await expect(sso({ kind: 'organization', appOrganizationId: ORG })).resolves.toEqual({
        outcome: 'not_found',
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('parses schema-valid organizations directory payloads larger than 256 KiB', async () => {
    const organizations: UtsOrgsListItem[] = Array.from({ length: 500 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      name: '界'.repeat(255),
      role: 'member',
      ssoEnforcement: 'off',
    }));
    const payload: UtsOrgsListResponse = {
      outcome: 'ok',
      organizations,
      authority_version: 7,
    };
    expect(UtsOrgsListResponseSchema.parse(payload)).toEqual(payload);
    const serialized = JSON.stringify(payload);
    expect(new TextEncoder().encode(serialized).byteLength).toBeGreaterThan(256 * 1024);

    const binding = {
      mintTokens: async (request: { tokens: { audience: string; scope: string }[] }) => ({
        status: 'ok' as const,
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued' as const,
          audience,
          scope,
          token: 'sts-test-token',
          jti: `jti-${scope}`,
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      }),
    };
    const config = { environment: 'production' } as Parameters<typeof stsOrgsDirectory>[1];
    const ctx = { waitUntil: () => undefined };
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      fetchSpy.mockResolvedValueOnce(
        new Response(serialized, { headers: { 'content-type': 'application/json' } })
      );
      const orgs = stsOrgsDirectory(
        binding as unknown as Parameters<typeof stsOrgsDirectory>[0],
        config,
        ctx,
        BROKER_PROOF
      );
      await expect(orgs({ appUserId: 'user-1' })).resolves.toEqual(payload);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('authority fence queries', () => {
  const dialect = new PgDialect();

  function fenceTx(options: { locked?: boolean; fenced?: boolean } = {}) {
    const statements: { text: string; params: unknown[] }[] = [];
    const tx = {
      execute: vi.fn(async (query: SQL) => {
        const { sql, params } = dialect.sqlToQuery(query);
        statements.push({ text: sql, params });
        if (sql.includes('pg_try_advisory_xact_lock_shared')) {
          return { rows: [{ locked: options.locked ?? true }] };
        }
        return { rows: [{ fenced: options.fenced ?? false }] };
      }),
    } as unknown as UtsDb;
    return { tx, statements };
  }

  it('acquires the subject lock first, then checks hold and version in one query', async () => {
    const { tx, statements } = fenceTx({ fenced: true });
    await expect(membershipAuthorityFenced(tx, 'dev:subject', 42)).resolves.toBe(true);

    expect(statements).toHaveLength(2);
    expect(statements[0]?.text).toContain('pg_try_advisory_xact_lock_shared');
    const fence = statements[1];
    expect(fence?.text).toMatch(/FROM\s+uts\.authority_holds/i);
    expect(fence?.text).toMatch(/FROM\s+uts\.subject_operations/i);
    expect(fence?.text).toMatch(/state\s*=\s*'prepared'/);
    expect(fence?.text).toMatch(/source_version\s*>\s*\$\d+::bigint/);
    expect(fence?.text).not.toContain('operation_id');
    expect(fence?.params).toContain('dev:subject');
    expect(fence?.params).toContain('42');
  });

  it('queries only authority_holds when the authority version is absent', async () => {
    for (const run of [
      (tx: UtsDb) => subjectAuthorityHeld(tx, 'dev:subject'),
      (tx: UtsDb) => membershipAuthorityFenced(tx, 'dev:subject', undefined),
    ]) {
      const { tx, statements } = fenceTx({ fenced: false });
      await expect(run(tx)).resolves.toBe(false);
      expect(statements).toHaveLength(2);
      expect(statements[1]?.text).toMatch(/uts\.authority_holds/);
      expect(statements[1]?.text).not.toContain('subject_operations');
    }
  });

  it('refuses immediately without table reads when the shared subject lock is contended', async () => {
    const fenced = fenceTx({ locked: false });
    await expect(membershipAuthorityFenced(fenced.tx, 'dev:subject', 42)).resolves.toBe(true);
    expect(fenced.statements).toHaveLength(1);

    const asserted = fenceTx({ locked: false });
    await expect(
      assertMembershipAuthorityFence(asserted.tx, 'dev:subject', 42)
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(asserted.statements).toHaveLength(1);
  });

  it('returns the fence outcome and throws retryable 40001 when a versioned fence is held', async () => {
    const current = fenceTx({ fenced: false });
    await expect(
      assertMembershipAuthorityFence(current.tx, 'dev:subject', 42)
    ).resolves.toBeUndefined();

    const fenced = fenceTx({ fenced: true });
    await expect(
      assertMembershipAuthorityFence(fenced.tx, 'dev:subject', 42)
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
  });

  it('keeps hold-only checks for null and unavailable answers', async () => {
    for (const answer of [
      null,
      { kind: 'unavailable' } as const,
    ] satisfies (OrgAuthorityAnswer | null)[]) {
      const { tx, statements } = fenceTx({ fenced: false });
      await assertAuthorityFence(tx, 'dev:subject', answer);
      expect(statements).toHaveLength(2);
      expect(statements[1]?.text).toMatch(/uts\.authority_holds/);
      expect(statements[1]?.text).not.toContain('subject_operations');
    }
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

  it('fails closed for required-SSO memberships whose authority was not checked', async () => {
    // Minimal counterexample: Web says the organization requires SSO but the authority was never
    // read. Every predicate must refuse rather than treat the skipped read as no proof needed.
    const unchecked = {
      kind: 'member',
      organization: listed('required'),
      sso: { kind: 'not_checked' },
    } satisfies OrgAuthorityAnswer;
    const matchingPair = {
      connection: CONNECTION,
      organization: WORKOS_ORGANIZATION,
    };
    const matchingSession = {
      ssoConnectionId: CONNECTION,
      ssoOrganizationId: WORKOS_ORGANIZATION,
    };

    expect(selectedOrgAuthorityIsCurrent(unchecked, matchingPair)).toBe(false);
    expect(selectedOrgAuthorityIsCurrent(unchecked, FOREIGN)).toBe(false);
    expect(storedOrgAuthority(unchecked, matchingPair).allowed).toBe(false);
    expect(browserSessionSatisfiesOrgSso(unchecked, matchingSession)).toBe(false);
    expect(browserSessionSatisfiesOrgSsoLocked(unchecked, matchingSession)).toBe(false);
    expect(
      selectedOrgSsoFromLockedBrowserSession(unchecked, 'session-1', ORG, {
        ...matchingSession,
        selectedSsoActivation: null,
        authTimeMatches: true,
        amr: ['sso'],
      })
    ).toBeNull();

    const select = vi.fn(() => {
      throw new Error('required organization with no live authority must not query sessions');
    });
    const tx = { select } as unknown as UtsDb;
    await expect(
      browserSessionSatisfiesOrgSsoById(tx, unchecked, 'session-1', 'dev:subject')
    ).resolves.toBe(false);
    expect(select).not.toHaveBeenCalled();
  });

  it('preserves non-required not_checked and checked required answers', () => {
    const optionalUnchecked = {
      kind: 'member',
      organization: listed('optional'),
      sso: { kind: 'not_checked' },
    } satisfies OrgAuthorityAnswer;
    const matchingPair = {
      connection: CONNECTION,
      organization: WORKOS_ORGANIZATION,
    };
    const matchingSession = {
      ssoConnectionId: CONNECTION,
      ssoOrganizationId: WORKOS_ORGANIZATION,
    };

    expect(selectedOrgAuthorityIsCurrent(optionalUnchecked, FOREIGN)).toBe(true);
    expect(storedOrgAuthority(optionalUnchecked, FOREIGN)).toEqual({
      allowed: true,
      role: 'member',
    });
    expect(browserSessionSatisfiesOrgSso(optionalUnchecked, matchingSession)).toBe(true);
    expect(browserSessionSatisfiesOrgSsoLocked(optionalUnchecked, matchingSession)).toBe(true);

    const requiredChecked = member('required');
    expect(selectedOrgAuthorityIsCurrent(requiredChecked, matchingPair)).toBe(true);
    expect(selectedOrgAuthorityIsCurrent(requiredChecked, FOREIGN)).toBe(false);
    expect(browserSessionSatisfiesOrgSso(requiredChecked, matchingSession)).toBe(true);
    expect(browserSessionSatisfiesOrgSsoLocked(requiredChecked, matchingSession)).toBe(true);
    expect(
      selectedOrgSsoFromLockedBrowserSession(requiredChecked, 'session-1', ORG, {
        ...matchingSession,
        selectedSsoActivation: null,
        authTimeMatches: true,
        amr: ['sso'],
      })
    ).toEqual({
      connection: CONNECTION,
      organization: WORKOS_ORGANIZATION,
      activation: expect.any(String),
    });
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

describe('stsSsoAuthority cancellation', () => {
  const config = { environment: 'production' } as Parameters<typeof stsSsoAuthority>[1];
  const ctx = { waitUntil: () => undefined };

  const binding = () => ({
    mintTokens: vi.fn(async () => ({
      status: 'ok' as const,
      tokens: [
        {
          status: 'issued' as const,
          audience: 'web',
          scope: 'web:uts-sso.resolve',
          token: 'sts-test-token',
          jti: 'test-mint-id',
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        },
      ],
    })),
  });

  it('skips the STS mint, fetch and failure log when the caller signal is already aborted', async () => {
    const sts = binding();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const controller = new AbortController();
      controller.abort();
      const authority = stsSsoAuthority(
        sts as unknown as Parameters<typeof stsSsoAuthority>[0],
        config,
        ctx,
        BROKER_PROOF
      );
      expect(
        await authority(
          { kind: 'domain', domain: DOMAIN },
          { signal: controller.signal, timeoutMs: 10 }
        )
      ).toEqual({ outcome: 'retry' });
      expect(sts.mintTokens).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('aborts a stalled Web request promptly on the caller signal without logging a failure', async () => {
    vi.useFakeTimers();
    const sts = binding();
    const fetchCalled = Promise.withResolvers<AbortSignal | undefined>();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      const signal = init?.signal ?? undefined;
      fetchCalled.resolve(signal);
      return new Promise<Response>((_resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const controller = new AbortController();
      const authority = stsSsoAuthority(
        sts as unknown as Parameters<typeof stsSsoAuthority>[0],
        config,
        ctx,
        BROKER_PROOF
      );
      let result: Awaited<ReturnType<typeof authority>> | undefined;
      const pending = authority(
        { kind: 'domain', domain: DOMAIN },
        { signal: controller.signal, timeoutMs: 5_000 }
      ).then(answer => {
        result = answer;
        return answer;
      });
      await vi.advanceTimersByTimeAsync(10);
      const webSignal = await fetchCalled.promise;
      expect(webSignal).toBeInstanceOf(AbortSignal);
      controller.abort();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toEqual({ outcome: 'retry' });
      await expect(pending).resolves.toEqual({ outcome: 'retry' });
      expect(webSignal?.aborted).toBe(true);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      fetchSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('cancels a stalled Web response body when the caller signal aborts without logging a failure', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    vi.useFakeTimers();
    const sts = binding();
    const readStarted = Promise.withResolvers<void>();
    const fetchCalled = Promise.withResolvers<void>();
    const cancelled = vi.fn();
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            // One chunk satisfies the response wrapper's queue; the second pull only runs
            // once the bounded read has consumed it and asks for the next chunk.
            controller.enqueue(new TextEncoder().encode('{'));
            return;
          }
          readStarted.resolve();
          // Never enqueue or close: the response body stalls mid-read.
          return new Promise<void>(() => undefined);
        },
        cancel(reason) {
          cancelled(reason);
        },
      },
      // A zero high-water mark keeps the source from pulling before a reader asks for data.
      { highWaterMark: 0 }
    );
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      fetchCalled.resolve();
      return Promise.resolve(new Response(body, { status: 200 }));
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let guardTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const controller = new AbortController();
      const authority = stsSsoAuthority(
        sts as unknown as Parameters<typeof stsSsoAuthority>[0],
        config,
        ctx,
        BROKER_PROOF
      );
      const pending = authority(
        { kind: 'domain', domain: DOMAIN },
        { signal: controller.signal, timeoutMs: 5_000 }
      );
      await vi.advanceTimersByTimeAsync(10);
      await fetchCalled.promise;
      await readStarted.promise;
      controller.abort();
      const stalled = new Promise<'stalled'>(resolve => {
        guardTimer = realSetTimeout(() => resolve('stalled'), 1_000);
      });
      const outcome = await Promise.race([pending, stalled]);
      expect(outcome).toEqual({ outcome: 'retry' });
      expect(cancelled).toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      if (guardTimer !== undefined) realClearTimeout(guardTimer);
      vi.useRealTimers();
      fetchSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('cancels the Web response body when the caller signal aborts before the bounded read starts', async () => {
    vi.useFakeTimers();
    const sts = binding();
    const controller = new AbortController();
    const cancelled = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      cancel(reason) {
        cancelled(reason);
      },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      queueMicrotask(() => controller.abort());
      return Promise.resolve(new Response(body, { status: 200 }));
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const authority = stsSsoAuthority(
        sts as unknown as Parameters<typeof stsSsoAuthority>[0],
        config,
        ctx,
        BROKER_PROOF
      );
      const pending = authority(
        { kind: 'domain', domain: DOMAIN },
        { signal: controller.signal, timeoutMs: 5_000 }
      );
      await vi.advanceTimersToNextTimerAsync();
      await expect(pending).resolves.toEqual({ outcome: 'retry' });
      expect(cancelled).toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      fetchSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('applies timeoutMs as a whole-call deadline across the STS mint and the Web request', async () => {
    vi.useFakeTimers();
    const sts = binding();
    const fetchCalled = Promise.withResolvers<AbortSignal | undefined>();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      const signal = init?.signal ?? undefined;
      fetchCalled.resolve(signal);
      return new Promise<Response>((_resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const authority = stsSsoAuthority(
        sts as unknown as Parameters<typeof stsSsoAuthority>[0],
        config,
        ctx,
        BROKER_PROOF
      );
      let result: Awaited<ReturnType<typeof authority>> | undefined;
      const pending = authority({ kind: 'domain', domain: DOMAIN }, { timeoutMs: 25 }).then(
        answer => {
          result = answer;
          return answer;
        }
      );
      await vi.advanceTimersByTimeAsync(10);
      const webSignal = await fetchCalled.promise;
      expect(webSignal).toBeInstanceOf(AbortSignal);
      const fetchStartedAt = Date.now();
      await vi.advanceTimersByTimeAsync(14);
      expect(Date.now() - fetchStartedAt).toBe(14);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toEqual({ outcome: 'retry' });
      await expect(pending).resolves.toEqual({ outcome: 'retry' });
      expect(webSignal?.aborted).toBe(true);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.sso_authority.failed',
        stage: 'request',
        error: 'timeout',
      });
    } finally {
      vi.useRealTimers();
      fetchSpy.mockRestore();
      errorSpy.mockRestore();
    }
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
        ctx,
        BROKER_PROOF
      );

      fetchSpy.mockResolvedValueOnce(
        Response.json({
          outcome: 'ok',
          organizations: [],
          authority_version: 17,
          signInAdmission: 'invited',
        })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'invited',
        authorityVersion: 17,
      });
      const firstInit = fetchSpy.mock.calls[0]?.[1];
      const sent = new Headers(firstInit?.headers);
      expect(sent.get('x-uts-authority-version')).toBe('1');
      expect(sent.get('x-uts-orgs-purpose')).toBe('signin');
      expect(sent.get('x-uts-signin-admission')).toBe('explicit-v1');

      fetchSpy.mockResolvedValueOnce(
        Response.json({
          outcome: 'ok',
          organizations: [],
          authority_version: 18,
          signInAdmission: 'denied',
        })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'denied',
        authorityVersion: 18,
      });

      fetchSpy.mockResolvedValueOnce(
        Response.json({
          outcome: 'ok',
          organizations: [listed('required')],
          authority_version: 19,
          signInAdmission: 'member',
        })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'member',
        authorityVersion: 19,
      });

      fetchSpy.mockResolvedValueOnce(
        Response.json({ outcome: 'not_found', signInAdmission: 'denied' })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'denied',
      });

      fetchSpy.mockResolvedValueOnce(
        Response.json({ outcome: 'retry', signInAdmission: 'unavailable' })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'unavailable',
      });

      // An explicit ok answer without the requested version is no admission.
      fetchSpy.mockResolvedValueOnce(
        Response.json({ outcome: 'ok', organizations: [], signInAdmission: 'invited' })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'unavailable',
      });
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
        ctx,
        BROKER_PROOF
      );

      fetchSpy.mockResolvedValueOnce(
        Response.json(
          { outcome: 'ok', organizations: [], authority_version: 0 },
          { headers: { 'x-uts-pending-workos-invite': '1' } }
        )
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'invited',
        authorityVersion: 0,
      });

      fetchSpy.mockResolvedValueOnce(
        Response.json({ outcome: 'ok', organizations: [], authority_version: 1 })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'denied',
        authorityVersion: 1,
      });

      fetchSpy.mockResolvedValueOnce(
        Response.json({
          outcome: 'ok',
          organizations: [listed('required')],
          authority_version: 2,
        })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'member',
        authorityVersion: 2,
      });

      // Legacy ok answers without the requested version cannot be fenced either way.
      fetchSpy.mockResolvedValueOnce(
        Response.json(
          { outcome: 'ok', organizations: [] },
          { headers: { 'x-uts-pending-workos-invite': '1' } }
        )
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'unavailable',
      });

      fetchSpy.mockResolvedValueOnce(
        Response.json({ outcome: 'ok', organizations: [listed('required')] })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'unavailable',
      });

      fetchSpy.mockResolvedValueOnce(Response.json({ outcome: 'not_found' }));
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'denied',
      });

      fetchSpy.mockResolvedValueOnce(Response.json({ outcome: 'retry' }));
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'unavailable',
      });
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
        ctx,
        BROKER_PROOF
      );

      fetchSpy.mockResolvedValueOnce(
        Response.json(
          { outcome: 'ok', organizations: [], authority_version: 5, signInAdmission: 'denied' },
          { headers: { 'x-uts-pending-workos-invite': '1' } }
        )
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'denied',
        authorityVersion: 5,
      });

      // A verdict that contradicts its own list admits nobody: retry, never `member`.
      fetchSpy.mockResolvedValueOnce(
        Response.json({
          outcome: 'ok',
          organizations: [],
          authority_version: 6,
          signInAdmission: 'member',
        })
      );
      expect(await admission({ appUserId: 'user-1', appOrganizationId: ORG })).toEqual({
        kind: 'unavailable',
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('sts authority log trace correlation', () => {
  const config = { environment: 'production' } as Parameters<typeof stsSsoAuthority>[1];
  const ctx = { waitUntil: () => undefined };
  const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const TRACESTATE = 'vendor=value';
  const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

  const binding = () => ({
    mintTokens: vi.fn(async (request: { tokens: { audience: string; scope: string }[] }) => ({
      status: 'ok' as const,
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: 'sts-test-token',
        jti: `jti-${scope}`,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    })),
  });

  const failAuthority = async () => {
    const sts = binding();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('synthetic network failure'));
    try {
      const authority = stsSsoAuthority(
        sts as unknown as Parameters<typeof stsSsoAuthority>[0],
        config,
        ctx,
        BROKER_PROOF
      );
      await expect(authority({ kind: 'organization', appOrganizationId: ORG })).resolves.toEqual({
        outcome: 'retry',
      });
    } finally {
      fetchSpy.mockRestore();
    }
  };

  const failOrgsDirectory = async () => {
    const sts = binding();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('synthetic network failure'));
    try {
      const orgs = stsOrgsDirectory(
        sts as unknown as Parameters<typeof stsOrgsDirectory>[0],
        config,
        ctx,
        BROKER_PROOF
      );
      await expect(orgs({ appUserId: 'user-1' })).resolves.toEqual({ outcome: 'retry' });
    } finally {
      fetchSpy.mockRestore();
    }
  };

  it('adds the ambient traceId to authority failure logs without leaking raw trace headers', async () => {
    const trace = parseTraceContext(
      new Headers({ traceparent: TRACEPARENT, tracestate: TRACESTATE })
    );
    expect(trace?.traceId).toBe(TRACE_ID);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await runWithTraceContext(trace, async () => {
        await failAuthority();
        await failOrgsDirectory();
      });
      expect(errorSpy).toHaveBeenCalledTimes(2);
      const entries = errorSpy.mock.calls.map(call => JSON.parse(String(call[0])));
      expect(entries).toEqual([
        expect.objectContaining({ event: 'uts.sso_authority.failed', traceId: TRACE_ID }),
        expect.objectContaining({ event: 'uts.orgs_directory.failed', traceId: TRACE_ID }),
      ]);
      for (const call of errorSpy.mock.calls) {
        const raw = String(call[0]);
        expect(raw).not.toContain(TRACEPARENT);
        expect(raw).not.toContain(TRACESTATE);
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('adds traceId to misconfigured warnings when traced and omits it when untraced', async () => {
    const trace = parseTraceContext(new Headers({ traceparent: TRACEPARENT }));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const sts = binding();
      const authority = stsSsoAuthority(
        sts as unknown as Parameters<typeof stsSsoAuthority>[0],
        config,
        ctx,
        BROKER_PROOF
      );
      const ask = () => authority({ kind: 'organization', appOrganizationId: ORG });

      fetchSpy.mockResolvedValueOnce(
        Response.json({ outcome: 'misconfigured', reason: 'ambiguous_domain' })
      );
      await runWithTraceContext(trace, ask);
      fetchSpy.mockResolvedValueOnce(
        Response.json({ outcome: 'misconfigured', reason: 'ambiguous_domain' })
      );
      await ask();

      expect(warnSpy).toHaveBeenCalledTimes(2);
      const traced = JSON.parse(String(warnSpy.mock.calls[0]?.[0]));
      expect(traced).toMatchObject({
        event: 'uts.sso_authority.misconfigured',
        reason: 'ambiguous_domain',
        traceId: TRACE_ID,
      });
      const untraced = JSON.parse(String(warnSpy.mock.calls[1]?.[0]));
      expect(untraced).toMatchObject({
        event: 'uts.sso_authority.misconfigured',
        reason: 'ambiguous_domain',
      });
      expect(Object.prototype.hasOwnProperty.call(untraced, 'traceId')).toBe(false);
    } finally {
      fetchSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('omits traceId from authority failure logs when untraced or malformed', async () => {
    const malformed = parseTraceContext(new Headers({ traceparent: 'malformed' }));
    expect(malformed).toBeUndefined();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await failAuthority();
      await runWithTraceContext(malformed, failAuthority);
      expect(errorSpy).toHaveBeenCalledTimes(2);
      for (const call of errorSpy.mock.calls) {
        const entry = JSON.parse(String(call[0]));
        expect(entry.event).toBe('uts.sso_authority.failed');
        expect(Object.prototype.hasOwnProperty.call(entry, 'traceId')).toBe(false);
      }
    } finally {
      errorSpy.mockRestore();
    }
  });
});
