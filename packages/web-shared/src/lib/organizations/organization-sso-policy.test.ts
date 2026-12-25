import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';

import {
  organization_sso_domains,
  organizations,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { admitsSsoPolicy, browserSsoProof } from '@kilocode/app-shared/organizations/sso-policy';
import { assertOrganizationsSso } from '@kilocode/web-shared/routers/organizations/utils';
import {
  assertOrganizationSso,
  type EffectiveOrganizationSsoPolicy,
  resolveEffectiveOrganizationSsoPolicy,
  resolveEffectiveOrganizationSsoPolicies,
  resolveOrganizationSsoSnapshot,
  resolveOrganizationSsoSnapshotByWorkosOrganizationId,
  resolveSsoAuthoritiesForDomains,
  resolveSsoAuthorityForDomain,
  resolveSsoAuthoritySnapshotForDomain,
} from './organization-sso-policy';

const EDGE_SNAPSHOT_ORGANIZATION_ID = '00000000-0000-0000-0000-000000000021';
const EDGE_SNAPSHOT_WORKOS_ORGANIZATION_ID = 'org_snapshot_mixed_case';

type SnapshotQuery = {
  from: () => SnapshotQuery;
  leftJoin: () => SnapshotQuery;
  innerJoin: () => SnapshotQuery;
  where: () => SnapshotQuery;
  limit: () => Promise<unknown[]>;
  then: Promise<unknown[]>['then'];
};

function fakeSnapshotQuery(rows: unknown[]): SnapshotQuery {
  const promise = Promise.resolve(rows);
  const query: SnapshotQuery = {
    from: () => query,
    leftJoin: () => query,
    innerJoin: () => query,
    where: () => query,
    limit: () => promise,
    then: promise.then.bind(promise),
  };
  return query;
}

function edgeSnapshotRow() {
  return {
    id: EDGE_SNAPSHOT_ORGANIZATION_ID,
    deletedAt: null,
    domains: ['example.οΣ'],
    parentOrganizationId: null,
    parentId: null,
    parentDeletedAt: null,
    parentDomains: [],
    parentParentOrganizationId: null,
    workosOrganizationId: EDGE_SNAPSHOT_WORKOS_ORGANIZATION_ID,
    parentWorkosOrganizationId: null,
    authorityRows: [],
    name: 'Mixed Case Snapshot',
    parentName: null,
    sourceVersion: 777,
    parentSourceVersion: null,
  };
}

const edgeAuthorityRow = {
  id: EDGE_SNAPSHOT_ORGANIZATION_ID,
  domain: 'example.ος',
  matchedDomain: 'example.ος',
  parentOrganizationId: null,
  workosOrganizationId: EDGE_SNAPSHOT_WORKOS_ORGANIZATION_ID,
};

const expectedEdgeSnapshot = {
  status: 'required',
  organizationId: EDGE_SNAPSHOT_ORGANIZATION_ID,
  source: 'self',
  sourceOrganizationId: EDGE_SNAPSHOT_ORGANIZATION_ID,
  domains: ['example.xn--0xag'],
  workosOrganizationId: EDGE_SNAPSHOT_WORKOS_ORGANIZATION_ID,
  orgName: 'Mixed Case Snapshot',
  organizationAuthorityVersion: 777,
};

describe('organization SSO policy', () => {
  const createdOrganizationIds: string[] = [];

  async function createOrganization(
    values: typeof organizations.$inferInsert,
    domains: readonly string[] = []
  ) {
    const [organization] = await db.insert(organizations).values(values).returning();
    createdOrganizationIds.push(organization.id);
    if (domains.length > 0) {
      await db.insert(organization_sso_domains).values(
        domains.map(domain => ({
          organization_id: organization.id,
          domain,
        }))
      );
    }
    return organization;
  }

  function trackingClient() {
    const originalSelect = db.select.bind(db);
    let calls = 0;
    const client = {
      select: (...args: unknown[]) => {
        calls += 1;
        return (originalSelect as (...selectArgs: unknown[]) => unknown)(...args);
      },
    } as unknown as typeof db;
    return { client, calls: () => calls };
  }

  afterEach(async () => {
    if (createdOrganizationIds.length > 0) {
      await db
        .delete(uts_web_authority_versions)
        .where(inArray(uts_web_authority_versions.subject, createdOrganizationIds));
    }
    for (const organizationId of createdOrganizationIds.toReversed()) {
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
    createdOrganizationIds.length = 0;
  });

  test('resolves a direct organization SSO policy', async () => {
    const organization = await createOrganization({ name: 'Direct SSO Organization' }, [
      'example.com',
    ]);

    await expect(resolveEffectiveOrganizationSsoPolicy(organization.id)).resolves.toEqual({
      status: 'required',
      organizationId: organization.id,
      source: 'self',
      sourceOrganizationId: organization.id,
      domains: ['example.com'],
    });
  });

  test('reads the SSO policy through a supplied read client', async () => {
    const organization = await createOrganization({ name: 'Custom Client SSO Organization' }, [
      'custom-client.example',
    ]);
    const tracking = trackingClient();
    const primarySelect = jest.spyOn(db, 'select');
    try {
      await expect(
        resolveEffectiveOrganizationSsoPolicy(organization.id, tracking.client)
      ).resolves.toMatchObject({
        status: 'required',
        organizationId: organization.id,
        domains: ['custom-client.example'],
      });
      expect(tracking.calls()).toBeGreaterThan(0);
      expect(primarySelect).not.toHaveBeenCalled();
    } finally {
      primarySelect.mockRestore();
    }
  });

  test('enforces browser SSO through a supplied read client', async () => {
    const organization = await createOrganization({ name: 'Custom Browser SSO Organization' }, [
      'custom-browser.example',
    ]);
    const tracking = trackingClient();
    const primarySelect = jest.spyOn(db, 'select');
    try {
      await expect(
        assertOrganizationSso({ browserSso: {} }, organization.id, tracking.client)
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(tracking.calls()).toBeGreaterThan(0);
      expect(primarySelect).not.toHaveBeenCalled();
    } finally {
      primarySelect.mockRestore();
    }
  });

  test('enforces interactive UTS bearer SSO through a supplied read client', async () => {
    const organization = await createOrganization({ name: 'Custom Bearer SSO Organization' }, [
      'custom-bearer.example',
    ]);
    const tracking = trackingClient();
    const primarySelect = jest.spyOn(db, 'select');
    try {
      await expect(
        assertOrganizationSso(
          { userBearerFamily: 'uts', utsInteractiveSso: { amr: undefined } },
          organization.id,
          tracking.client
        )
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(tracking.calls()).toBeGreaterThan(0);
      expect(primarySelect).not.toHaveBeenCalled();
    } finally {
      primarySelect.mockRestore();
    }
  });

  test('evaluates legacy Kilo API and unwrapped personal UTS bearers against the live policy', async () => {
    const ssoOrganization = await createOrganization({ name: 'Legacy Bearer SSO Organization' }, [
      'legacy-bearer.example',
    ]);
    const plainOrganization = await createOrganization({
      name: 'Legacy Bearer Plain Organization',
    });

    for (const ctx of [
      {},
      { authViaToken: true, tokenSource: null },
      { userBearerFamily: 'uts' },
      { userBearerFamily: 'uts', credential: 'delegated_workload' },
      { credential: 'delegated_workload' },
      { authViaToken: true, tokenSource: 'kilo-chat' },
      { authViaToken: true, tokenSource: 'cloud-agent' },
      {
        authViaToken: true,
        credential: 'delegated_workload',
        tokenSource: 'kilo-chat',
      },
    ]) {
      await expect(assertOrganizationSso(ctx, ssoOrganization.id)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(assertOrganizationSso(ctx, plainOrganization.id)).resolves.toBeUndefined();
    }
  });

  test('keeps grant-based non-interactive admission on an SSO-required organization', async () => {
    const organization = await createOrganization({ name: 'Granted Workload Organization' }, [
      'granted-workload.example',
    ]);

    for (const ctx of [
      { userBearerFamily: 'uts', signedOrganizationId: organization.id },
      { user: { is_bot: true } },
      { botId: 'kilo-bot' },
      { cloudAgentAuthority: {} },
      { delegatedWorkload: true },
      { internalApiUse: true },
      { credential: 'service_assertion' },
      {
        authViaToken: true,
        credential: 'delegated_workload',
        tokenSource: 'kilo-chat',
        cloudAgentAuthority: {},
      },
    ]) {
      await expect(assertOrganizationSso(ctx, organization.id)).resolves.toBeUndefined();
    }
  });

  test('leaves a missing organization to the membership checks for credentials with no SSO proof', async () => {
    const missingOrganizationId = randomUUID();

    for (const ctx of [{}, { userBearerFamily: 'uts' }, { credential: 'delegated_workload' }]) {
      await expect(assertOrganizationSso(ctx, missingOrganizationId)).resolves.toBeUndefined();
    }
    // A credential that carries browser provenance keeps the refusal it had before: only a
    // required or misconfigured policy on a live organization is decided here, and a missing
    // organization still refuses a browser credential at this helper.
    await expect(
      assertOrganizationSso({ browserSso: {} }, missingOrganizationId)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('leaves a missing organization to the membership checks for batched credentials with no SSO proof', async () => {
    const missingOrganizationId = randomUUID();

    for (const ctx of [{}, { userBearerFamily: 'uts' }, { credential: 'delegated_workload' }]) {
      await expect(assertOrganizationsSso(ctx, [missingOrganizationId])).resolves.toBeUndefined();
    }
    await expect(
      assertOrganizationsSso({ browserSso: {} }, [missingOrganizationId])
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test("reads the claiming organization's WorkOS binding", async () => {
    const organization = await createOrganization(
      { name: 'Bound SSO Organization', external_org_id: 'org_sso_policy_fixture' },
      ['bound.example.com']
    );

    await expect(resolveSsoAuthorityForDomain('bound.example.com')).resolves.toEqual({
      status: 'required',
      domain: 'bound.example.com',
      sourceOrganizationId: organization.id,
      workosOrganizationId: 'org_sso_policy_fixture',
    });
  });

  test('resolves every claimed domain of a direct organization', async () => {
    const organization = await createOrganization({ name: 'Multi Domain Organization' }, [
      'beta.example.com',
      'alpha.example.com',
    ]);

    await expect(resolveEffectiveOrganizationSsoPolicy(organization.id)).resolves.toEqual({
      status: 'required',
      organizationId: organization.id,
      source: 'self',
      sourceOrganizationId: organization.id,
      domains: ['alpha.example.com', 'beta.example.com'],
    });
    await expect(resolveSsoAuthorityForDomain('beta.example.com')).resolves.toEqual({
      status: 'required',
      domain: 'beta.example.com',
      sourceOrganizationId: organization.id,
      workosOrganizationId: null,
    });
  });

  test('inherits SSO from a direct parent', async () => {
    const parent = await createOrganization({ name: 'Parent Organization' }, ['example.com']);
    const child = await createOrganization({
      name: 'Child Organization',
      parent_organization_id: parent.id,
    });

    await expect(resolveEffectiveOrganizationSsoPolicy(child.id)).resolves.toEqual({
      status: 'required',
      organizationId: child.id,
      source: 'direct_parent',
      sourceOrganizationId: parent.id,
      domains: ['example.com'],
    });
  });

  test('does not inherit through a nested parent', async () => {
    const root = await createOrganization({ name: 'Root Organization' }, ['example.com']);
    const parent = await createOrganization({
      name: 'Parent Organization',
      parent_organization_id: root.id,
    });
    const child = await createOrganization({
      name: 'Child Organization',
      parent_organization_id: parent.id,
    });

    await expect(resolveEffectiveOrganizationSsoPolicy(child.id)).resolves.toEqual({
      status: 'misconfigured',
      organizationId: child.id,
      reason: 'unsupported_nested_parent',
    });
  });

  test('rejects a child with its own SSO domain', async () => {
    const parent = await createOrganization({ name: 'Parent Organization' }, ['example.com']);
    const child = await createOrganization(
      {
        name: 'Child Organization',
        parent_organization_id: parent.id,
      },
      ['child.example.com']
    );

    await expect(resolveEffectiveOrganizationSsoPolicy(child.id)).resolves.toEqual({
      status: 'misconfigured',
      organizationId: child.id,
      reason: 'conflicting_child_policy',
    });
    await expect(resolveSsoAuthorityForDomain('child.example.com')).resolves.toEqual({
      status: 'misconfigured',
      domain: 'child.example.com',
      reason: 'conflicting_child_policy',
    });
  });

  test('the database refuses a second organization claiming the same domain', async () => {
    await createOrganization({ name: 'First Organization' }, ['example.com']);
    const second = await createOrganization({ name: 'Second Organization' });

    await expect(
      db.insert(organization_sso_domains).values({
        organization_id: second.id,
        domain: 'example.com',
      })
    ).rejects.toMatchObject({ cause: { code: '23505' } });

    const authorities = await db
      .select({ id: organization_sso_domains.id })
      .from(organization_sso_domains)
      .where(eq(organization_sso_domains.domain, 'example.com'));
    expect(authorities).toHaveLength(1);
  });

  test('a domain held by a soft-deleted organization is not a live authority', async () => {
    const retired = await createOrganization({ name: 'Retired Claim Organization' }, [
      'retired-claim.example.com',
    ]);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, retired.id));

    await expect(resolveSsoAuthorityForDomain('retired-claim.example.com')).resolves.toEqual({
      status: 'not_required',
      domain: 'retired-claim.example.com',
    });
  });

  test('fails closed when the direct parent was soft deleted', async () => {
    const parent = await createOrganization({
      name: 'Deleted Parent',
      deleted_at: new Date().toISOString(),
    });
    const child = await createOrganization({
      name: 'Child Organization',
      parent_organization_id: parent.id,
    });

    await expect(resolveEffectiveOrganizationSsoPolicy(child.id)).resolves.toEqual({
      status: 'misconfigured',
      organizationId: child.id,
      reason: 'deleted_parent',
    });
  });

  test('reports no SSO requirement for an unconfigured organization', async () => {
    const organization = await createOrganization({ name: 'Standard Organization' });

    await expect(resolveEffectiveOrganizationSsoPolicy(organization.id)).resolves.toEqual({
      status: 'not_required',
      organizationId: organization.id,
    });
  });

  test('releases domain authority when the claiming organization drops its domain', async () => {
    const organization = await createOrganization({ name: 'Releasing Organization' }, [
      'released-domain.example.com',
    ]);

    await expect(resolveSsoAuthorityForDomain('released-domain.example.com')).resolves.toEqual({
      status: 'required',
      domain: 'released-domain.example.com',
      sourceOrganizationId: organization.id,
      workosOrganizationId: null,
    });

    await db
      .delete(organization_sso_domains)
      .where(eq(organization_sso_domains.organization_id, organization.id));

    await expect(resolveSsoAuthorityForDomain('released-domain.example.com')).resolves.toEqual({
      status: 'not_required',
      domain: 'released-domain.example.com',
    });
    await expect(resolveEffectiveOrganizationSsoPolicy(organization.id)).resolves.toEqual({
      status: 'not_required',
      organizationId: organization.id,
    });
  });

  test('batch resolution preserves scalar semantics for every policy outcome', async () => {
    const direct = await createOrganization({ name: 'Batch Direct SSO Organization' }, [
      'batch-direct.example.com',
    ]);
    const parent = await createOrganization({ name: 'Batch Parent Organization' }, [
      'batch-parent.example.com',
    ]);
    const child = await createOrganization({
      name: 'Batch Child Organization',
      parent_organization_id: parent.id,
    });
    const standard = await createOrganization({ name: 'Batch Standard Organization' });
    const standardParent = await createOrganization({ name: 'Batch Standard Parent' });
    const standardChild = await createOrganization({
      name: 'Batch Standard Child',
      parent_organization_id: standardParent.id,
    });
    const conflictingChild = await createOrganization(
      {
        name: 'Batch Conflicting Child',
        parent_organization_id: parent.id,
      },
      ['batch-conflicting.example.com']
    );
    const nestedRoot = await createOrganization({ name: 'Batch Nested Root' });
    const nestedParent = await createOrganization({
      name: 'Batch Nested Parent',
      parent_organization_id: nestedRoot.id,
    });
    const nestedChild = await createOrganization({
      name: 'Batch Nested Child',
      parent_organization_id: nestedParent.id,
    });
    const deletedParent = await createOrganization({
      name: 'Batch Deleted Parent',
      deleted_at: new Date().toISOString(),
    });
    const deletedParentChild = await createOrganization({
      name: 'Batch Deleted Parent Child',
      parent_organization_id: deletedParent.id,
    });
    const invalidDomain = await createOrganization({ name: 'Batch Invalid Domain' }, [
      'not a domain',
    ]);
    const deletedOrganization = await createOrganization({
      name: 'Batch Deleted Organization',
      deleted_at: new Date().toISOString(),
    });
    const missingOrganizationId = '00000000-0000-4000-8000-000000000001';

    const expectedPolicies: EffectivePolicyExpectation[] = [
      {
        organizationId: direct.id,
        policy: {
          status: 'required',
          organizationId: direct.id,
          source: 'self',
          sourceOrganizationId: direct.id,
          domains: ['batch-direct.example.com'],
        },
      },
      {
        organizationId: child.id,
        policy: {
          status: 'required',
          organizationId: child.id,
          source: 'direct_parent',
          sourceOrganizationId: parent.id,
          domains: ['batch-parent.example.com'],
        },
      },
      {
        organizationId: standard.id,
        policy: { status: 'not_required', organizationId: standard.id },
      },
      {
        organizationId: standardChild.id,
        policy: { status: 'not_required', organizationId: standardChild.id },
      },
      {
        organizationId: conflictingChild.id,
        policy: {
          status: 'misconfigured',
          organizationId: conflictingChild.id,
          reason: 'conflicting_child_policy',
        },
      },
      {
        organizationId: nestedChild.id,
        policy: {
          status: 'misconfigured',
          organizationId: nestedChild.id,
          reason: 'unsupported_nested_parent',
        },
      },
      {
        organizationId: deletedParentChild.id,
        policy: {
          status: 'misconfigured',
          organizationId: deletedParentChild.id,
          reason: 'deleted_parent',
        },
      },
      {
        organizationId: invalidDomain.id,
        policy: {
          status: 'misconfigured',
          organizationId: invalidDomain.id,
          reason: 'invalid_domain',
        },
      },
      {
        organizationId: deletedOrganization.id,
        policy: {
          status: 'misconfigured',
          organizationId: deletedOrganization.id,
          reason: 'organization_not_found',
        },
      },
      {
        organizationId: missingOrganizationId,
        policy: {
          status: 'misconfigured',
          organizationId: missingOrganizationId,
          reason: 'organization_not_found',
        },
      },
    ];
    const organizationIds = expectedPolicies.map(({ organizationId }) => organizationId);

    const policies = await resolveEffectiveOrganizationSsoPolicies(organizationIds);

    expect([...policies.entries()]).toEqual(
      expectedPolicies.map(({ organizationId, policy }) => [organizationId, policy])
    );
    for (const { organizationId, policy } of expectedPolicies) {
      await expect(resolveEffectiveOrganizationSsoPolicy(organizationId)).resolves.toEqual(policy);
    }
  });

  test('batch resolution uses a fixed select count', async () => {
    const direct = await createOrganization({ name: 'Query Count Direct Organization' }, [
      'query-count-direct.example.com',
    ]);
    const parent = await createOrganization({ name: 'Query Count Parent Organization' }, [
      'query-count-parent.example.com',
    ]);
    const child = await createOrganization({
      name: 'Query Count Child Organization',
      parent_organization_id: parent.id,
    });
    const standard = await createOrganization({ name: 'Query Count Standard Organization' });
    const selectSpy = jest.spyOn(db, 'select');

    await resolveEffectiveOrganizationSsoPolicy(direct.id);
    expect(selectSpy).toHaveBeenCalledTimes(1);

    selectSpy.mockClear();
    await resolveEffectiveOrganizationSsoPolicies([direct.id]);
    expect(selectSpy).toHaveBeenCalledTimes(1);

    selectSpy.mockClear();
    await resolveEffectiveOrganizationSsoPolicies([direct.id, child.id, standard.id]);
    expect(selectSpy).toHaveBeenCalledTimes(1);

    selectSpy.mockRestore();
  });

  test('batch resolution deduplicates a shared parent authority across sibling children', async () => {
    const parent = await createOrganization({ name: 'Shared Parent Organization' }, [
      'shared-parent.example.com',
    ]);
    const firstChild = await createOrganization({
      name: 'Shared Parent First Child',
      parent_organization_id: parent.id,
    });
    const secondChild = await createOrganization({
      name: 'Shared Parent Second Child',
      parent_organization_id: parent.id,
    });
    const selectSpy = jest.spyOn(db, 'select');

    const policies = await resolveEffectiveOrganizationSsoPolicies([firstChild.id, secondChild.id]);
    expect(selectSpy).toHaveBeenCalledTimes(1);
    expect(policies.get(firstChild.id)).toEqual({
      status: 'required',
      organizationId: firstChild.id,
      source: 'direct_parent',
      sourceOrganizationId: parent.id,
      domains: ['shared-parent.example.com'],
    });
    expect(policies.get(secondChild.id)).toEqual({
      status: 'required',
      organizationId: secondChild.id,
      source: 'direct_parent',
      sourceOrganizationId: parent.id,
      domains: ['shared-parent.example.com'],
    });

    selectSpy.mockRestore();
  });

  test('skips the authority query when no organization has an SSO domain', async () => {
    const standard = await createOrganization({ name: 'No Domain Standard Organization' });
    const standardParent = await createOrganization({ name: 'No Domain Standard Parent' });
    const standardChild = await createOrganization({
      name: 'No Domain Standard Child',
      parent_organization_id: standardParent.id,
    });
    const invalidDomain = await createOrganization({ name: 'No Domain Invalid Domain' }, [
      'not a domain',
    ]);
    const selectSpy = jest.spyOn(db, 'select');

    const policies = await resolveEffectiveOrganizationSsoPolicies([
      standard.id,
      standardChild.id,
      invalidDomain.id,
    ]);

    expect(selectSpy).toHaveBeenCalledTimes(1);
    expect([...policies.entries()]).toEqual([
      [standard.id, { status: 'not_required', organizationId: standard.id }],
      [standardChild.id, { status: 'not_required', organizationId: standardChild.id }],
      [
        invalidDomain.id,
        { status: 'misconfigured', organizationId: invalidDomain.id, reason: 'invalid_domain' },
      ],
    ]);

    selectSpy.mockRestore();
  });

  test('resolves many domains from one read, bucketed by the database lowercase', async () => {
    const organization = await createOrganization({ name: 'Batch Domain Organization' }, [
      'example.com',
    ]);

    const authorities = await resolveSsoAuthoritiesForDomains([
      'EXAMPLE.com',
      'example.com',
      'unclaimed.example',
    ]);
    const required = {
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: organization.id,
      workosOrganizationId: null,
    };
    expect(authorities.get('EXAMPLE.com')).toEqual(required);
    expect(authorities.get('example.com')).toEqual(required);
    expect(authorities.get('unclaimed.example')).toEqual({
      status: 'not_required',
      domain: 'unclaimed.example',
    });

    // A second live claimant cannot exist: the table's unique key rejects it.
    const second = await createOrganization({ name: 'Second Domain Organization' });
    await expect(
      db.insert(organization_sso_domains).values({
        organization_id: second.id,
        domain: 'example.com',
      })
    ).rejects.toMatchObject({ cause: { code: '23505' } });
  });

  test('resolves a legacy non-ASCII claim from a request whose canonical form is plain ASCII', async () => {
    const suffix = randomUUID();
    const rawDomain = `idn-${suffix}-ｅｘａｍｐｌｅ.com`;
    const canonicalDomain = `idn-${suffix}-example.com`;
    const organization = await createOrganization({ name: 'Compatibility Domain Organization' }, [
      rawDomain,
    ]);

    await expect(resolveSsoAuthorityForDomain(rawDomain)).resolves.toEqual({
      status: 'required',
      domain: canonicalDomain,
      sourceOrganizationId: organization.id,
      workosOrganizationId: null,
    });
    await expect(resolveSsoAuthorityForDomain(canonicalDomain)).resolves.toEqual({
      status: 'required',
      domain: canonicalDomain,
      sourceOrganizationId: organization.id,
      workosOrganizationId: null,
    });
    await expect(resolveSsoAuthoritySnapshotForDomain(canonicalDomain)).resolves.toMatchObject({
      status: 'required',
      domain: canonicalDomain,
      sourceOrganizationId: organization.id,
    });
    await expect(resolveEffectiveOrganizationSsoPolicy(organization.id)).resolves.toEqual({
      status: 'required',
      organizationId: organization.id,
      source: 'self',
      sourceOrganizationId: organization.id,
      domains: [canonicalDomain],
    });
  });

  test('detects an equivalent claim held under another spelling across organizations', async () => {
    const suffix = randomUUID();
    const rawDomain = `idn-${suffix}-ｅｘａｍｐｌｅ.com`;
    const canonicalDomain = `idn-${suffix}-example.com`;
    const canonicalOrganization = await createOrganization(
      { name: 'Canonical Spelling Organization' },
      [canonicalDomain]
    );
    const compatibilityOrganization = await createOrganization(
      { name: 'Compatibility Spelling Organization' },
      [rawDomain]
    );

    await expect(resolveSsoAuthorityForDomain(canonicalDomain)).resolves.toEqual({
      status: 'misconfigured',
      domain: canonicalDomain,
      reason: 'ambiguous_domain',
    });
    await expect(resolveSsoAuthoritySnapshotForDomain(canonicalDomain)).resolves.toEqual({
      status: 'misconfigured',
      domain: canonicalDomain,
      reason: 'ambiguous_domain',
    });
    const expected = {
      status: 'misconfigured',
      organizationId: canonicalOrganization.id,
      reason: 'ambiguous_domain',
    };
    await expect(resolveEffectiveOrganizationSsoPolicy(canonicalOrganization.id)).resolves.toEqual(
      expected
    );
    const policies = await resolveEffectiveOrganizationSsoPolicies([
      canonicalOrganization.id,
      compatibilityOrganization.id,
    ]);
    expect(policies.get(canonicalOrganization.id)).toEqual(expected);
    expect(policies.get(compatibilityOrganization.id)).toEqual({
      status: 'misconfigured',
      organizationId: compatibilityOrganization.id,
      reason: 'ambiguous_domain',
    });
  });

  test('keeps a claim matched by the database lowercase authoritative over JavaScript folding', async () => {
    const organization = await createOrganization({ name: 'Greek Case Organization' }, [
      'example.οσ',
    ]);

    // PostgreSQL lower() maps the final sigma to σ (example.οσ), while JavaScript maps it to ς
    // (example.ος). The claim matches the query through the database expression, so it stays
    // authoritative; bucketing by a JavaScript fold would drop it.
    const authorities = await resolveSsoAuthoritiesForDomains(['Example.Οσ']);
    expect(authorities.get('Example.Οσ')).toEqual({
      status: 'required',
      domain: 'example.xn--0xai',
      sourceOrganizationId: organization.id,
      workosOrganizationId: null,
    });
  });

  test('resolves a fallback authority when normalization changes the stored domain', async () => {
    const organizationId = '00000000-0000-0000-0000-000000000001';
    // PostgreSQL lower() maps the final sigma of 'example.οΣ' to σ, while JavaScript
    // lowercases it to the final ς. The inline read cannot answer for the
    // JavaScript-normalized domain, so the fallback looks up 'example.ος' directly.
    const authorityRow = {
      id: organizationId,
      domain: 'example.ος',
      matchedDomain: 'example.ος',
      parentOrganizationId: null,
      workosOrganizationId: 'org_sso_policy_mixed_case',
    };
    const selectionResults: unknown[][] = [
      [
        {
          id: organizationId,
          deletedAt: null,
          domains: ['example.οΣ'],
          parentOrganizationId: null,
          parentId: null,
          parentDeletedAt: null,
          parentDomains: [],
          parentParentOrganizationId: null,
          workosOrganizationId: 'org_sso_policy_mixed_case',
          parentWorkosOrganizationId: null,
          authorityRows: [],
        },
      ],
      [authorityRow],
    ];
    type FakeQuery = {
      from: () => FakeQuery;
      leftJoin: () => FakeQuery;
      innerJoin: () => FakeQuery;
      where: () => Promise<unknown[]>;
    };
    const select = jest.fn(() => {
      const rows = selectionResults.shift() ?? [];
      const query: FakeQuery = {
        from: () => query,
        leftJoin: () => query,
        innerJoin: () => query,
        where: () => Promise.resolve(rows),
      };
      return query;
    });
    const client = { select } as unknown as typeof db;
    const primarySelect = jest.spyOn(db, 'select');
    try {
      await expect(resolveEffectiveOrganizationSsoPolicy(organizationId, client)).resolves.toEqual({
        status: 'required',
        organizationId,
        source: 'self',
        sourceOrganizationId: organizationId,
        domains: ['example.xn--0xag'],
        workosOrganizationId: 'org_sso_policy_mixed_case',
      });
      expect(select).toHaveBeenCalledTimes(2);
      expect(primarySelect).not.toHaveBeenCalled();
    } finally {
      primarySelect.mockRestore();
    }
  });

  test('matches live claims by stored domain so the unique index stays usable', async () => {
    const firstOrganizationId = '00000000-0000-0000-0000-000000000011';
    const secondOrganizationId = '00000000-0000-0000-0000-000000000012';

    // Temporary tables on the transaction's connection let the fixture insert a case-variant
    // claim that the production table's normalized-domain check constraint rejects. Matching the
    // stored domain directly ignores it, proving the query does not apply lower() to the indexed
    // column.
    const policy = await db.transaction(async tx => {
      await tx.execute(sql`
        CREATE TEMP TABLE organizations (
          id uuid PRIMARY KEY,
          deleted_at timestamptz,
          parent_organization_id uuid,
          external_org_id text
        ) ON COMMIT DROP
      `);
      await tx.execute(sql`
        CREATE TEMP TABLE organization_sso_domains (
          id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
          organization_id uuid NOT NULL,
          domain text NOT NULL
        ) ON COMMIT DROP
      `);
      await tx.execute(sql`
        INSERT INTO organizations (id, deleted_at, parent_organization_id, external_org_id)
        VALUES
          (${firstOrganizationId}, NULL, NULL, NULL),
          (${secondOrganizationId}, NULL, NULL, NULL)
      `);
      await tx.execute(sql`
        INSERT INTO organization_sso_domains (organization_id, domain)
        VALUES
          (${firstOrganizationId}, 'example.com'),
          (${secondOrganizationId}, 'Example.COM')
      `);

      return resolveEffectiveOrganizationSsoPolicy(firstOrganizationId, tx);
    });

    expect(policy).toEqual({
      status: 'required',
      organizationId: firstOrganizationId,
      source: 'self',
      sourceOrganizationId: firstOrganizationId,
      domains: ['example.com'],
    });
  });

  test('admits browser provenance only for the policy source organization', () => {
    const required: EffectiveOrganizationSsoPolicy = {
      status: 'required',
      organizationId: 'child-org',
      source: 'direct_parent',
      sourceOrganizationId: 'parent-org',
      domains: ['example.com'],
      workosOrganizationId: 'org_workos_parent',
    };

    // No SSO provenance, or through another organization, never admits.
    expect(admitsSsoPolicy(required, browserSsoProof({}))).toBe(false);
    expect(
      admitsSsoPolicy(required, browserSsoProof({ kiloSourceOrganizationId: 'other-org' }))
    ).toBe(false);
    expect(
      admitsSsoPolicy(required, browserSsoProof({ workosOrganizationId: 'org_workos_other' }))
    ).toBe(false);
    // The source organization, the organization itself (inherited policy), and
    // the source's WorkOS binding all prove the policy.
    expect(
      admitsSsoPolicy(required, browserSsoProof({ kiloSourceOrganizationId: 'parent-org' }))
    ).toBe(true);
    expect(
      admitsSsoPolicy(required, browserSsoProof({ kiloSourceOrganizationId: 'child-org' }))
    ).toBe(true);
    expect(
      admitsSsoPolicy(required, browserSsoProof({ workosOrganizationId: 'org_workos_parent' }))
    ).toBe(true);
  });

  test('admits every browser credential to a non-SSO organization', () => {
    const notRequired: EffectiveOrganizationSsoPolicy = {
      status: 'not_required',
      organizationId: 'plain-org',
    };
    expect(admitsSsoPolicy(notRequired, browserSsoProof({}))).toBe(true);
    expect(
      admitsSsoPolicy(notRequired, browserSsoProof({ kiloSourceOrganizationId: 'any-org' }))
    ).toBe(true);
  });

  test('reads the direct organization snapshot facts in one statement', async () => {
    const organization = await createOrganization({ name: 'Snapshot Direct' }, [
      'snapshot-direct.example.com',
    ]);
    await db.insert(uts_web_authority_versions).values([
      { stream: 'organization', subject: organization.id, source_version: 321 },
      { stream: 'user', subject: organization.id, source_version: 999 },
    ]);
    const selectSpy = jest.spyOn(db, 'select');

    try {
      await expect(resolveOrganizationSsoSnapshot(organization.id.toUpperCase())).resolves.toEqual({
        status: 'required',
        organizationId: organization.id,
        source: 'self',
        sourceOrganizationId: organization.id,
        domains: ['snapshot-direct.example.com'],
        orgName: 'Snapshot Direct',
        organizationAuthorityVersion: 321,
      });
      expect(selectSpy).toHaveBeenCalledTimes(1);
    } finally {
      selectSpy.mockRestore();
    }
  });

  test('reads inherited parent snapshot facts with the parent authority version', async () => {
    const parent = await createOrganization({ name: 'Snapshot Parent' }, [
      'snapshot-parent.example.com',
    ]);
    const child = await createOrganization({
      name: 'Snapshot Child',
      parent_organization_id: parent.id,
    });
    await db.insert(uts_web_authority_versions).values([
      { stream: 'organization', subject: parent.id, source_version: 222 },
      { stream: 'organization', subject: child.id, source_version: 111 },
      { stream: 'user', subject: parent.id, source_version: 999 },
    ]);

    await expect(resolveOrganizationSsoSnapshot(child.id)).resolves.toEqual({
      status: 'required',
      organizationId: child.id,
      source: 'direct_parent',
      sourceOrganizationId: parent.id,
      domains: ['snapshot-parent.example.com'],
      orgName: 'Snapshot Parent',
      organizationAuthorityVersion: 222,
    });
  });

  test('reads an optional organization snapshot with its own name and version', async () => {
    const organization = await createOrganization({ name: 'Snapshot Optional' });
    await db.insert(uts_web_authority_versions).values([
      { stream: 'organization', subject: organization.id, source_version: 55 },
      { stream: 'user', subject: organization.id, source_version: 999 },
    ]);

    await expect(resolveOrganizationSsoSnapshot(organization.id)).resolves.toEqual({
      status: 'not_required',
      organizationId: organization.id,
      orgName: 'Snapshot Optional',
      organizationAuthorityVersion: 55,
    });
  });

  test('fails closed for a missing or soft-deleted organization snapshot', async () => {
    const deleted = await createOrganization({
      name: 'Snapshot Deleted',
      deleted_at: new Date().toISOString(),
    });
    const missingId = '00000000-0000-4000-8000-000000000099';

    await expect(resolveOrganizationSsoSnapshot(deleted.id)).resolves.toEqual({
      status: 'misconfigured',
      organizationId: deleted.id,
      reason: 'organization_not_found',
    });
    await expect(resolveOrganizationSsoSnapshot(missingId)).resolves.toEqual({
      status: 'misconfigured',
      organizationId: missingId,
      reason: 'organization_not_found',
    });
  });

  test('retries an edge-normalized organization snapshot inside a repeatable-read transaction', async () => {
    const outerSelect = jest.fn(() => fakeSnapshotQuery([edgeSnapshotRow()]));
    const txSelect = jest
      .fn()
      .mockImplementationOnce(() => fakeSnapshotQuery([edgeSnapshotRow()]))
      .mockImplementationOnce(() => fakeSnapshotQuery([edgeAuthorityRow]));
    const transaction = jest.fn(
      async (callback: (tx: unknown) => Promise<unknown>, _config: unknown): Promise<unknown> =>
        callback({ select: txSelect })
    );
    const client = { select: outerSelect, transaction } as unknown as typeof db;
    const primarySelect = jest.spyOn(db, 'select');
    try {
      await expect(
        resolveOrganizationSsoSnapshot(EDGE_SNAPSHOT_ORGANIZATION_ID, client)
      ).resolves.toEqual(expectedEdgeSnapshot);
      expect(outerSelect).toHaveBeenCalledTimes(1);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'repeatable read',
        accessMode: 'read only',
      });
      expect(txSelect).toHaveBeenCalledTimes(2);
      expect(primarySelect).not.toHaveBeenCalled();
    } finally {
      primarySelect.mockRestore();
    }
  });

  test('retries an edge-normalized WorkOS binding snapshot inside a repeatable-read transaction', async () => {
    const outerSelect = jest.fn(() => fakeSnapshotQuery([edgeSnapshotRow()]));
    const txSelect = jest
      .fn()
      .mockImplementationOnce(() => fakeSnapshotQuery([edgeSnapshotRow()]))
      .mockImplementationOnce(() => fakeSnapshotQuery([edgeAuthorityRow]));
    const transaction = jest.fn(
      async (callback: (tx: unknown) => Promise<unknown>, _config: unknown): Promise<unknown> =>
        callback({ select: txSelect })
    );
    const client = { select: outerSelect, transaction } as unknown as typeof db;
    const primarySelect = jest.spyOn(db, 'select');
    try {
      await expect(
        resolveOrganizationSsoSnapshotByWorkosOrganizationId(
          EDGE_SNAPSHOT_WORKOS_ORGANIZATION_ID,
          client
        )
      ).resolves.toEqual({
        organizationId: EDGE_SNAPSHOT_ORGANIZATION_ID,
        snapshot: expectedEdgeSnapshot,
      });
      expect(outerSelect).toHaveBeenCalledTimes(1);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'repeatable read',
        accessMode: 'read only',
      });
      expect(txSelect).toHaveBeenCalledTimes(2);
      expect(primarySelect).not.toHaveBeenCalled();
    } finally {
      primarySelect.mockRestore();
    }
  });

  test('does not start a nested transaction for an active transaction client', async () => {
    const select = jest
      .fn()
      .mockImplementationOnce(() => fakeSnapshotQuery([edgeSnapshotRow()]))
      .mockImplementationOnce(() => fakeSnapshotQuery([edgeAuthorityRow]))
      .mockImplementationOnce(() => fakeSnapshotQuery([edgeSnapshotRow()]))
      .mockImplementationOnce(() => fakeSnapshotQuery([edgeAuthorityRow]));
    const rollback = jest.fn();
    const transaction = jest.fn();
    const client = { select, rollback, transaction } as unknown as typeof db;

    await expect(
      resolveOrganizationSsoSnapshot(EDGE_SNAPSHOT_ORGANIZATION_ID, client)
    ).resolves.toEqual(expectedEdgeSnapshot);
    await expect(
      resolveOrganizationSsoSnapshotByWorkosOrganizationId(
        EDGE_SNAPSHOT_WORKOS_ORGANIZATION_ID,
        client
      )
    ).resolves.toEqual({
      organizationId: EDGE_SNAPSHOT_ORGANIZATION_ID,
      snapshot: expectedEdgeSnapshot,
    });
    expect(select).toHaveBeenCalledTimes(4);
    expect(transaction).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
  });

  test('resolves an organization snapshot by its WorkOS binding', async () => {
    const workosOrganizationId = `org_snapshot_${randomUUID()}`;
    const organization = await createOrganization(
      { name: 'WorkOS Linked', external_org_id: workosOrganizationId },
      ['snapshot-linked.example.com']
    );
    await db.insert(uts_web_authority_versions).values({
      stream: 'organization',
      subject: organization.id,
      source_version: 654,
    });

    await expect(
      resolveOrganizationSsoSnapshotByWorkosOrganizationId(workosOrganizationId)
    ).resolves.toEqual({
      organizationId: organization.id,
      snapshot: {
        status: 'required',
        organizationId: organization.id,
        source: 'self',
        sourceOrganizationId: organization.id,
        domains: ['snapshot-linked.example.com'],
        workosOrganizationId,
        orgName: 'WorkOS Linked',
        organizationAuthorityVersion: 654,
      },
    });
  });

  test('excludes a soft-deleted organization from the WorkOS binding snapshot', async () => {
    const workosOrganizationId = `org_snapshot_deleted_${randomUUID()}`;
    await createOrganization({
      name: 'Deleted Linked',
      external_org_id: workosOrganizationId,
      deleted_at: new Date().toISOString(),
    });

    await expect(
      resolveOrganizationSsoSnapshotByWorkosOrganizationId(workosOrganizationId)
    ).resolves.toBeNull();
  });

  test('returns null when no organization binds a WorkOS organization', async () => {
    await expect(
      resolveOrganizationSsoSnapshotByWorkosOrganizationId(`org_snapshot_missing_${randomUUID()}`)
    ).resolves.toBeNull();
  });
});

type EffectivePolicyExpectation = {
  organizationId: string;
  policy: EffectiveOrganizationSsoPolicy;
};
