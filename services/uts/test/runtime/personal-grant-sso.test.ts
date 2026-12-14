import { afterEach, describe, expect, it, vi } from 'vitest';
import { personalGrantSsoAllows } from '../../src/grants/personal-sso';
import type { OrgAuthority } from '../../src/sso-authority/ports';

/**
 * The personal-grant SSO decision every grant statement shares. The statement-level wiring
 * (prefetch, outcome mapping) is covered in test/db/personal-grant-sso.test.ts; the
 * original-connection half is pinned here because a personal grant's stored proof cannot be
 * seeded in the schema (`refresh_grants_selected_sso_shape` reserves selected proofs to
 * organization-bound rows) while the decision must still refuse one where it exists.
 */

const authority = (
  overrides: Partial<Extract<OrgAuthority, { kind: 'ok' }>> = {}
): OrgAuthority => ({
  kind: 'ok',
  appOrganizationId: 'app-org',
  orgName: 'Corp',
  workosOrganizationId: 'workos-org',
  workosConnectionIds: ['conn-live'],
  workosConnectionId: 'conn-live',
  verifiedDomains: ['corp.example'],
  enforcement: 'required',
  ...overrides,
});

const proof = { connection: 'conn-live', organization: 'workos-org' };
const meta = { flow: 'first_party_refresh', clientKind: 'first_party' } as const;

afterEach(() => vi.restoreAllMocks());

describe('personalGrantSsoAllows original connection', () => {
  it('allows a proof whose original connection is still live', () => {
    expect(
      personalGrantSsoAllows(
        { mode: 'enforce', sessionSso: authority(), domainSso: null },
        proof,
        meta
      )
    ).toBe(true);
  });

  it('refuses a proof whose original connection is no longer live, in both modes', () => {
    for (const mode of ['observe', 'enforce'] as const) {
      expect(
        personalGrantSsoAllows(
          { mode, sessionSso: { kind: 'absent' }, domainSso: null },
          proof,
          meta
        )
      ).toBe(false);
      expect(
        personalGrantSsoAllows(
          {
            mode,
            sessionSso: authority({ workosConnectionIds: ['conn-rotated'] }),
            domainSso: null,
          },
          proof,
          meta
        )
      ).toBe(false);
    }
  });

  it('answers retryable when the original-connection read failed', () => {
    let thrown: unknown;
    try {
      personalGrantSsoAllows(
        { mode: 'observe', sessionSso: { kind: 'unavailable' }, domainSso: null },
        proof,
        meta
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ failure: 'retryable' });
  });

  it('needs no connection answer for a grant carrying no proof', () => {
    expect(
      personalGrantSsoAllows(
        { mode: 'enforce', sessionSso: { kind: 'unavailable' }, domainSso: { kind: 'absent' } },
        { connection: null, organization: null },
        meta
      )
    ).toBe(true);
  });
});

describe('personalGrantSsoAllows domain requirement', () => {
  it('allows a proof naming the domain authority', () => {
    expect(
      personalGrantSsoAllows(
        { mode: 'enforce', sessionSso: authority(), domainSso: authority() },
        proof,
        meta
      )
    ).toBe(true);
  });

  it('logs the cohort without PII and allows under observe, refuses under enforce', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const noProof = { connection: null, organization: null };
    expect(
      personalGrantSsoAllows(
        { mode: 'observe', sessionSso: null, domainSso: authority() },
        noProof,
        meta
      )
    ).toBe(true);
    expect(
      personalGrantSsoAllows(
        { mode: 'enforce', sessionSso: null, domainSso: authority() },
        noProof,
        meta
      )
    ).toBe(false);
    expect(warn.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([
      {
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'first_party_refresh',
        mode: 'observe',
        hasProof: false,
        clientKind: 'first_party',
      },
      {
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'first_party_refresh',
        mode: 'enforce',
        hasProof: false,
        clientKind: 'first_party',
      },
    ]);
  });
});
