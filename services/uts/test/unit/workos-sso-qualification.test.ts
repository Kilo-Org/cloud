import { describe, expect, it } from 'vitest';
import {
  workosSsoQualifies,
  type SsoRequirement,
  type WorkosAnswer,
} from '../../src/subjects/credential-authority';
import type { OrgAuthority } from '../../src/sso-authority/ports';

const EMAIL = 'alice@example.test';
const DOMAIN = 'example.test';
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONNECTION = 'conn_1';

const notRequired: SsoRequirement = { kind: 'not_required' };
const required: SsoRequirement = {
  kind: 'required',
  orgId: ORG,
  workosOrganizationId: 'org_1',
};

function workosAnswer(
  overrides: Partial<Extract<WorkosAnswer, { kind: 'ok' }>> = {}
): WorkosAnswer {
  return {
    kind: 'ok',
    appOrganizationId: ORG,
    workosOrganizationId: 'org_1',
    verifiedDomains: new Set([DOMAIN]),
    ...overrides,
  };
}

function orgAuthority(
  overrides: Partial<Extract<OrgAuthority, { kind: 'ok' }>> = {}
): OrgAuthority {
  return {
    kind: 'ok',
    appOrganizationId: ORG,
    orgName: 'Example',
    workosOrganizationId: 'org_1',
    workosConnectionIds: [CONNECTION],
    workosConnectionId: CONNECTION,
    verifiedDomains: [DOMAIN],
    enforcement: 'required',
    ...overrides,
  };
}

describe('workosSsoQualifies', () => {
  it('accepts an ok WorkosAnswer whose verified domains cover the mailbox domain', () => {
    expect(workosSsoQualifies(workosAnswer(), CONNECTION, EMAIL, notRequired)).toBe(true);
    expect(workosSsoQualifies(workosAnswer(), CONNECTION, EMAIL, required)).toBe(true);
  });

  it('rejects non-ok, missing, and null-connection answers', () => {
    expect(workosSsoQualifies({ kind: 'retry' }, CONNECTION, EMAIL, notRequired)).toBe(false);
    expect(workosSsoQualifies({ kind: 'unusable' }, CONNECTION, EMAIL, notRequired)).toBe(false);
    expect(workosSsoQualifies(null, CONNECTION, EMAIL, notRequired)).toBe(false);
    expect(workosSsoQualifies(undefined, CONNECTION, EMAIL, notRequired)).toBe(false);
    expect(workosSsoQualifies(workosAnswer(), null, EMAIL, notRequired)).toBe(false);
    expect(workosSsoQualifies(workosAnswer(), undefined, EMAIL, notRequired)).toBe(false);
    expect(workosSsoQualifies(orgAuthority(), null, EMAIL, notRequired)).toBe(false);
  });

  it('rejects empty mailbox domains and unverified domains', () => {
    expect(workosSsoQualifies(workosAnswer(), CONNECTION, '', notRequired)).toBe(false);
    expect(
      workosSsoQualifies(
        workosAnswer({ verifiedDomains: new Set(['']) }),
        CONNECTION,
        '',
        notRequired
      )
    ).toBe(false);
    expect(
      workosSsoQualifies(
        workosAnswer({ verifiedDomains: new Set(['other.test']) }),
        CONNECTION,
        EMAIL,
        notRequired
      )
    ).toBe(false);
    expect(workosSsoQualifies(orgAuthority(), CONNECTION, '', notRequired)).toBe(false);
    expect(
      workosSsoQualifies(orgAuthority({ verifiedDomains: [''] }), CONNECTION, '', notRequired)
    ).toBe(false);
    expect(
      workosSsoQualifies(
        orgAuthority({ verifiedDomains: ['other.test'] }),
        CONNECTION,
        EMAIL,
        notRequired
      )
    ).toBe(false);
  });

  it('enforces the required organization and fails closed when its orgId is null', () => {
    expect(
      workosSsoQualifies(
        workosAnswer({ appOrganizationId: 'other-org' }),
        CONNECTION,
        EMAIL,
        required
      )
    ).toBe(false);
    expect(
      workosSsoQualifies(
        orgAuthority({ appOrganizationId: 'other-org' }),
        CONNECTION,
        EMAIL,
        required
      )
    ).toBe(false);
    const misconfigured: SsoRequirement = {
      kind: 'required',
      orgId: null,
      workosOrganizationId: null,
    };
    expect(workosSsoQualifies(workosAnswer(), CONNECTION, EMAIL, misconfigured)).toBe(false);
    expect(workosSsoQualifies(orgAuthority(), CONNECTION, EMAIL, misconfigured)).toBe(false);
  });

  it('requires an OrgAuthority connection id in workosConnectionIds', () => {
    expect(workosSsoQualifies(orgAuthority(), CONNECTION, EMAIL, notRequired)).toBe(true);
    expect(workosSsoQualifies(orgAuthority(), 'conn_other', EMAIL, notRequired)).toBe(false);
    expect(
      workosSsoQualifies(orgAuthority({ workosConnectionIds: [] }), CONNECTION, EMAIL, notRequired)
    ).toBe(false);
  });

  it('rejects non-ok OrgAuthority answers', () => {
    for (const authority of [
      { kind: 'absent' },
      { kind: 'unavailable' },
      { kind: 'misconfigured', reason: 'multiple_connections' },
    ] as OrgAuthority[]) {
      expect(workosSsoQualifies(authority, CONNECTION, EMAIL, notRequired)).toBe(false);
    }
  });
});
