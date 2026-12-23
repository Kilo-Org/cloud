import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PERSONAL_DOMAIN_SSO_MODE,
  PersonalDomainSsoModeSchema,
  resolvePersonalDomainSsoMode,
} from '../../src/grants/personal-domain-sso-mode';
import {
  noPersonalGrantSso,
  personalGrantRefOf,
  personalGrantSsoAllows,
  personalOriginalConnectionAllows,
} from '../../src/grants/personal-sso';
import { requiresSsoAuthority, type OrgAuthority } from '../../src/sso-authority/ports';

/**
 * The personal-grant SSO decision every grant statement shares. The statement-level wiring
 * (proof persistence, prefetch, outcome mapping) is covered in
 * test/db/personal-grant-sso.test.ts.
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
const meta = {
  flow: 'first_party_refresh',
  clientKind: 'first_party',
  grantId: 'grant-telemetry-1',
} as const;

afterEach(() => vi.restoreAllMocks());

describe('personal-domain SSO mode contract', () => {
  it('validates only observe and enforce and resolves an absent mode to the shared default', () => {
    expect(PersonalDomainSsoModeSchema.parse('observe')).toBe('observe');
    expect(PersonalDomainSsoModeSchema.parse('enforce')).toBe('enforce');
    expect(PersonalDomainSsoModeSchema.safeParse('off').success).toBe(false);
    expect(DEFAULT_PERSONAL_DOMAIN_SSO_MODE).toBe('observe');
    expect(resolvePersonalDomainSsoMode(undefined)).toBe(DEFAULT_PERSONAL_DOMAIN_SSO_MODE);
    expect(noPersonalGrantSso.mode).toBe(DEFAULT_PERSONAL_DOMAIN_SSO_MODE);
  });
});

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

  it('fails closed (retryable) under enforce when an answer is unresolved, allows under observe', () => {
    const noProof = { connection: null, organization: null };
    for (const [personal, carried] of [
      [{ mode: 'enforce', sessionSso: undefined, domainSso: authority() }, proof],
      // No proof, so only the unresolved domain answer can refuse here.
      [{ mode: 'enforce', sessionSso: null, domainSso: undefined }, noProof],
      [{ mode: 'enforce', sessionSso: undefined, domainSso: undefined }, proof],
    ] as const) {
      let thrown: unknown;
      try {
        personalGrantSsoAllows(personal, carried, meta);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toMatchObject({ failure: 'retryable' });
    }
    expect(
      personalGrantSsoAllows(
        { mode: 'observe', sessionSso: undefined, domainSso: undefined },
        proof,
        meta
      )
    ).toBe(true);
  });

  it('connection-only check (silent-org mint) still refuses a dead connection but ignores the domain', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Domain requires SSO the (absent) proof does not name: the full check refuses under
    // enforce, but a silent-org mint is governed by the requested org's own authority.
    expect(
      personalOriginalConnectionAllows(
        { mode: 'enforce', sessionSso: null, domainSso: authority() },
        { connection: null, organization: null }
      )
    ).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    // A dead original connection still refuses, whatever the requested organization.
    expect(
      personalOriginalConnectionAllows(
        { mode: 'enforce', sessionSso: { kind: 'absent' }, domainSso: authority() },
        proof
      )
    ).toBe(false);
    // An unresolved connection answer is retryable under enforce on this path too.
    let thrown: unknown;
    try {
      personalOriginalConnectionAllows(
        { mode: 'enforce', sessionSso: undefined, domainSso: undefined },
        proof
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

describe('requiresSsoAuthority', () => {
  it.each([
    ['required', authority({ enforcement: 'required' }), true],
    ['optional', authority({ enforcement: 'optional' }), false],
    ['off', authority({ enforcement: 'off' }), false],
    ['misconfigured', { kind: 'misconfigured', reason: 'organization_not_found' }, true],
    ['unavailable', { kind: 'unavailable' }, false],
    ['absent', { kind: 'absent' }, false],
  ] as const)('treats %s as SSO-required=%s', (_kind, answer, expected) => {
    expect(requiresSsoAuthority(answer as OrgAuthority)).toBe(expected);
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
        orgId: 'app-org',
        grantRef: personalGrantRefOf('grant-telemetry-1'),
      },
      {
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'first_party_refresh',
        mode: 'enforce',
        hasProof: false,
        clientKind: 'first_party',
        orgId: 'app-org',
        grantRef: personalGrantRefOf('grant-telemetry-1'),
      },
    ]);
  });
});
