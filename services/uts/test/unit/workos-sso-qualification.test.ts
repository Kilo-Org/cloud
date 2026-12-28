import { describe, expect, it } from 'vitest';
import {
  workosConnectionQualifies,
  type SsoRequirement,
  type WorkosAnswer,
} from '../../src/subjects/credential-authority';

const ORG = 'org-1';

const okAnswer = (
  overrides: Partial<Extract<WorkosAnswer, { kind: 'ok' }>> = {}
): WorkosAnswer => ({
  kind: 'ok',
  appOrganizationId: ORG,
  workosOrganizationId: 'workos-org-1',
  verifiedDomains: new Set(['example.com']),
  ...overrides,
});

const notRequired: SsoRequirement = { kind: 'not_required' };
const requiredForOrg: SsoRequirement = {
  kind: 'required',
  orgId: ORG,
  workosOrganizationId: 'workos-org-1',
};

describe('workosConnectionQualifies', () => {
  it('accepts an ok answer whose verified domain covers the mailbox', () => {
    expect(workosConnectionQualifies(okAnswer(), 'user@example.com', notRequired)).toBe(true);
    expect(workosConnectionQualifies(okAnswer(), 'USER@example.com', notRequired)).toBe(true);
    expect(workosConnectionQualifies(okAnswer(), 'user@example.com', requiredForOrg)).toBe(true);
  });

  it('rejects missing, retry, and unusable answers', () => {
    expect(workosConnectionQualifies(undefined, 'user@example.com', notRequired)).toBe(false);
    expect(workosConnectionQualifies({ kind: 'retry' }, 'user@example.com', notRequired)).toBe(
      false
    );
    expect(workosConnectionQualifies({ kind: 'unusable' }, 'user@example.com', notRequired)).toBe(
      false
    );
  });

  it('rejects addresses with an empty mailbox domain even if an empty domain is verified', () => {
    const emptyDomain = okAnswer({ verifiedDomains: new Set(['']) });
    expect(workosConnectionQualifies(emptyDomain, '', notRequired)).toBe(false);
    expect(workosConnectionQualifies(emptyDomain, 'user@', notRequired)).toBe(false);
  });

  it('rejects a domain the connection has not verified', () => {
    expect(workosConnectionQualifies(okAnswer(), 'user@example.org', notRequired)).toBe(false);
  });

  it('enforces the required organization only when SSO is required', () => {
    const otherOrg = okAnswer({ appOrganizationId: 'org-2' });
    expect(workosConnectionQualifies(otherOrg, 'user@example.com', notRequired)).toBe(true);
    expect(workosConnectionQualifies(otherOrg, 'user@example.com', requiredForOrg)).toBe(false);
    expect(workosConnectionQualifies(okAnswer(), 'user@example.com', requiredForOrg)).toBe(true);
    expect(
      workosConnectionQualifies(okAnswer(), 'user@example.com', {
        kind: 'required',
        orgId: null,
        workosOrganizationId: null,
      })
    ).toBe(false);
  });
});
