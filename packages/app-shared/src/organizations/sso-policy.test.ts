import { describe, expect, it } from 'vitest';

import {
  decideOrganizationSsoPolicy,
  type OrganizationSsoInput,
  type OrganizationSsoRow,
  type SsoAuthorityRow,
} from './sso-policy';

const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
const PARENT_ID = '22222222-2222-4222-8222-222222222222';
const GRANDPARENT_ID = '33333333-3333-4333-8333-333333333333';

function organization(overrides: Partial<OrganizationSsoRow> & { id: string }): OrganizationSsoRow {
  return {
    deletedAt: null,
    domains: [],
    parentOrganizationId: null,
    parentId: null,
    parentDeletedAt: null,
    parentDomains: [],
    parentParentOrganizationId: null,
    ...overrides,
  };
}

function authority(
  id: string,
  matchedDomain: string,
  parentOrganizationId: string | null = null
): SsoAuthorityRow {
  return {
    id,
    domain: matchedDomain,
    matchedDomain,
    parentOrganizationId,
    workosOrganizationId: null,
  };
}

function input(
  rows: readonly OrganizationSsoRow[],
  authorities: readonly SsoAuthorityRow[] = []
): OrganizationSsoInput {
  const authoritiesByDomain = new Map<string, SsoAuthorityRow[]>();
  for (const row of authorities) {
    const matches = authoritiesByDomain.get(row.matchedDomain) ?? [];
    matches.push(row);
    authoritiesByDomain.set(row.matchedDomain, matches);
  }
  return {
    organizationsById: new Map(rows.map(row => [row.id, row])),
    authoritiesByDomain,
  };
}

describe('decideOrganizationSsoPolicy', () => {
  it('requires no SSO for an organization without domains or a parent', () => {
    const policy = decideOrganizationSsoPolicy(
      input([organization({ id: ORGANIZATION_ID })]),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({ status: 'not_required', organizationId: ORGANIZATION_ID });
  });

  it('reports an unknown organization as organization_not_found', () => {
    expect(decideOrganizationSsoPolicy(input([]), ORGANIZATION_ID)).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'organization_not_found',
    });
  });

  it('requires SSO from the organization’s own claimed domain', () => {
    const policy = decideOrganizationSsoPolicy(
      input(
        [organization({ id: ORGANIZATION_ID, domains: ['example.com'] })],
        [authority(ORGANIZATION_ID, 'example.com')]
      ),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'required',
      organizationId: ORGANIZATION_ID,
      source: 'self',
      sourceOrganizationId: ORGANIZATION_ID,
      domains: ['example.com'],
    });
  });

  it('inherits SSO from a live direct parent', () => {
    const policy = decideOrganizationSsoPolicy(
      input(
        [
          organization({
            id: ORGANIZATION_ID,
            parentOrganizationId: PARENT_ID,
            parentId: PARENT_ID,
            parentDomains: ['example.com'],
          }),
        ],
        [authority(PARENT_ID, 'example.com')]
      ),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'required',
      organizationId: ORGANIZATION_ID,
      source: 'direct_parent',
      sourceOrganizationId: PARENT_ID,
      domains: ['example.com'],
    });
  });

  it('reports a soft-deleted parent as deleted_parent', () => {
    const policy = decideOrganizationSsoPolicy(
      input([
        organization({
          id: ORGANIZATION_ID,
          parentOrganizationId: PARENT_ID,
          parentId: PARENT_ID,
          parentDeletedAt: '2024-01-01T00:00:00.000Z',
          parentDomains: ['example.com'],
        }),
      ]),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'deleted_parent',
    });
  });

  it('reports a nested parent as unsupported_nested_parent', () => {
    const policy = decideOrganizationSsoPolicy(
      input([
        organization({
          id: ORGANIZATION_ID,
          parentOrganizationId: PARENT_ID,
          parentId: PARENT_ID,
          parentParentOrganizationId: GRANDPARENT_ID,
          parentDomains: ['example.com'],
        }),
      ]),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'unsupported_nested_parent',
    });
  });

  it('reports a child holding its own domain and a parent as conflicting_child_policy', () => {
    const policy = decideOrganizationSsoPolicy(
      input([
        organization({
          id: ORGANIZATION_ID,
          domains: ['child.example.com'],
          parentOrganizationId: PARENT_ID,
          parentId: PARENT_ID,
          parentDomains: ['example.com'],
        }),
      ]),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'conflicting_child_policy',
    });
  });

  it('reports a domain no live organization claims as domain_unclaimed', () => {
    const policy = decideOrganizationSsoPolicy(
      input([organization({ id: ORGANIZATION_ID, domains: ['example.com'] })]),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'domain_unclaimed',
    });
  });

  it('reports a stored invalid domain as invalid_domain', () => {
    const policy = decideOrganizationSsoPolicy(
      input([organization({ id: ORGANIZATION_ID, domains: ['not a domain'] })]),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'invalid_domain',
    });
  });

  it('reports two live organizations claiming one domain as ambiguous_domain', () => {
    const policy = decideOrganizationSsoPolicy(
      input(
        [organization({ id: ORGANIZATION_ID, domains: ['example.com'] })],
        [authority(ORGANIZATION_ID, 'example.com'), authority(PARENT_ID, 'example.com')]
      ),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'ambiguous_domain',
    });
  });

  it('reports a domain owned by a child organization as conflicting_child_policy', () => {
    const policy = decideOrganizationSsoPolicy(
      input(
        [organization({ id: ORGANIZATION_ID, domains: ['example.com'] })],
        [authority(PARENT_ID, 'example.com', PARENT_ID)]
      ),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'conflicting_child_policy',
    });
  });

  it('reports a domain claimed by another organization as ambiguous_domain', () => {
    const policy = decideOrganizationSsoPolicy(
      input(
        [organization({ id: ORGANIZATION_ID, domains: ['example.com'] })],
        [authority(PARENT_ID, 'example.com')]
      ),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'ambiguous_domain',
    });
  });
});
