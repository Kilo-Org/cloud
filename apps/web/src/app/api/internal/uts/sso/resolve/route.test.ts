import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { organization_sso_domains, organizations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { lookupSso } from '@/lib/organizations/workos-authority';
import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';
import { POST } from './route';

jest.mock('@/lib/internal-api-auth', () => ({
  webStsDeployment: jest.fn(),
  verifyServiceToken: jest.fn(),
}));
jest.mock('@/lib/organizations/workos-authority', () => ({
  ...jest.requireActual('@/lib/organizations/workos-authority'),
  lookupSso: jest.fn(),
}));
const mockWorkos = jest.fn();
jest.mock('@/lib/workos', () => ({
  getWorkOsClient: (...args: unknown[]) => mockWorkos(...args),
}));

const mockGetConnection = jest.fn();
const mockGetOrganization = jest.fn();
const workosClient = {
  sso: { getConnection: (...args: unknown[]) => mockGetConnection(...args) },
  organizations: { getOrganization: (...args: unknown[]) => mockGetOrganization(...args) },
};

const organizationIds: string[] = [];
const grant = { workload: 'uts', caller: 'uts', scope: 'web:uts-sso.resolve' };
const staging = {
  environment: 'staging',
  issuer: 'http://localhost:3000',
  origin: 'http://localhost:3000',
} as const;
const call = (body: object) =>
  POST(
    new Request('http://localhost:3000/api/internal/uts/sso/resolve', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  );
const callJson = async (body: object) => {
  const response = await call(body);
  return {
    status: response.status,
    cache: response.headers.get('cache-control'),
    body: await response.json(),
  };
};
const lookup = jest.mocked(lookupSso);
const deployment = jest.mocked(webStsDeployment);

beforeEach(() => {
  jest.mocked(verifyServiceToken).mockResolvedValue({ ok: true, grant });
  deployment.mockReset().mockResolvedValue(staging);
  lookup.mockReset();
  mockWorkos.mockReset().mockResolvedValue(workosClient);
  mockGetConnection.mockReset();
  mockGetOrganization.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  jest.restoreAllMocks();
  if (organizationIds.length > 0) {
    // A child's `parent_organization_id` is a RESTRICT reference, so break the links first.
    await db
      .update(organizations)
      .set({ parent_organization_id: null })
      .where(inArray(organizations.id, organizationIds));
    await db.delete(organizations).where(inArray(organizations.id, organizationIds));
    organizationIds.length = 0;
  }
});

function uniqueDomain() {
  return `${randomUUID()}.example.test`;
}

async function seedOrganization(input: {
  name?: string;
  parentId?: string | null;
  domains?: string[];
  deleted?: boolean;
}) {
  const id = randomUUID();
  organizationIds.push(id);
  await db.insert(organizations).values({
    id,
    name: input.name ?? `Org ${id.slice(0, 8)}`,
    require_seats: false,
    parent_organization_id: input.parentId ?? null,
    ...(input.deleted ? { deleted_at: new Date().toISOString() } : {}),
  });
  if (input.domains !== undefined && input.domains.length > 0) {
    await db
      .insert(organization_sso_domains)
      .values(input.domains.map(domain => ({ organization_id: id, domain })));
  }
  return id;
}

function workosAuthority(input: { id?: string; connections: string[]; domains: string[] }) {
  return {
    id: input.id ?? `org_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
    connectionIds: input.connections,
    verifiedDomains: input.domains,
  };
}

function workosNotFound(): Error {
  return Object.assign(new Error('Not Found'), { status: 404 });
}

describe('the domain branch', () => {
  it('answers not_found without a provider call when no policy claims the domain', async () => {
    const { status, cache, body } = await callJson({ kind: 'domain', domain: uniqueDomain() });

    expect({ status, cache, body }).toEqual({
      status: 200,
      cache: 'no-store',
      body: { outcome: 'not_found' },
    });
    expect(lookup).not.toHaveBeenCalled();
    expect(mockWorkos).not.toHaveBeenCalled();
  });

  it('answers the authority of the organization whose policy claims the domain', async () => {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ name: 'Acme', domains: [domain] });
    lookup.mockResolvedValue(
      workosAuthority({ connections: ['conn_bbb222', 'conn_aaa111'], domains: [domain] })
    );

    const { body } = await callJson({ kind: 'domain', domain });

    expect(body).toEqual({
      outcome: 'ok',
      appOrganizationId: organizationId,
      orgName: 'Acme',
      workosOrganizationId: expect.stringMatching(/^org_/),
      workosConnectionIds: ['conn_aaa111', 'conn_bbb222'],
      workosConnectionId: null,
      verifiedDomains: [domain],
      enforcement: 'required',
    });
    expect(lookup).toHaveBeenCalledWith(organizationId);
  });

  it('names the one connection that serves the authority', async () => {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ name: 'Acme', domains: [domain] });
    lookup.mockResolvedValue(workosAuthority({ connections: ['conn_abc123'], domains: [domain] }));

    const { body } = await callJson({ kind: 'domain', domain });

    expect(body).toMatchObject({ workosConnectionId: 'conn_abc123' });
    expect(lookup).toHaveBeenCalledWith(organizationId);
  });

  it('refuses a domain a child organization claims', async () => {
    const domain = uniqueDomain();
    const parentId = await seedOrganization({ name: 'Parent' });
    await seedOrganization({ name: 'Child', parentId, domains: [domain] });

    const { body } = await callJson({ kind: 'domain', domain });

    expect(body).toEqual({ outcome: 'misconfigured', reason: 'conflicting_child_policy' });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('refuses a domain the request cannot normalize', async () => {
    const { status, body } = await callJson({ kind: 'domain', domain: 'Acme.Example' });

    expect({ status, body }).toEqual({ status: 400, body: { error: 'invalid_request' } });
  });
});

describe('the organization branch', () => {
  it('answers the authority of an organization whose own policy requires SSO', async () => {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ name: 'Acme', domains: [domain] });
    lookup.mockResolvedValue(workosAuthority({ connections: ['conn_abc123'], domains: [domain] }));

    const { body } = await callJson({ kind: 'organization', appOrganizationId: organizationId });

    expect(body).toMatchObject({
      outcome: 'ok',
      appOrganizationId: organizationId,
      enforcement: 'required',
      verifiedDomains: [domain],
    });
    expect(lookup).toHaveBeenCalledWith(organizationId);
  });

  it('answers the parent authority a child organization inherits', async () => {
    const domain = uniqueDomain();
    const parentId = await seedOrganization({ name: 'Parent', domains: [domain] });
    const childId = await seedOrganization({ name: 'Child', parentId });
    lookup.mockResolvedValue(workosAuthority({ connections: ['conn_abc123'], domains: [domain] }));

    const { body } = await callJson({ kind: 'organization', appOrganizationId: childId });

    expect(body).toMatchObject({
      outcome: 'ok',
      appOrganizationId: parentId,
      orgName: 'Parent',
      enforcement: 'required',
    });
    expect(lookup).toHaveBeenCalledWith(parentId);
  });

  it('refuses a child organization whose required policy names a deleted parent', async () => {
    const parentId = await seedOrganization({ name: 'Parent', domains: [uniqueDomain()] });
    const childId = await seedOrganization({ name: 'Child', parentId });
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(inArray(organizations.id, [parentId]));

    const { body } = await callJson({ kind: 'organization', appOrganizationId: childId });

    expect(body).toEqual({ outcome: 'misconfigured', reason: 'deleted_parent' });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('answers an organization whose SSO is optional with the provider domains', async () => {
    const organizationId = await seedOrganization({ name: 'Acme' });
    lookup.mockResolvedValue(
      workosAuthority({ connections: ['conn_abc123'], domains: ['acme.example.test'] })
    );

    const { body } = await callJson({ kind: 'organization', appOrganizationId: organizationId });

    expect(body).toEqual({
      outcome: 'ok',
      appOrganizationId: organizationId,
      orgName: 'Acme',
      workosOrganizationId: expect.stringMatching(/^org_/),
      workosConnectionIds: ['conn_abc123'],
      workosConnectionId: 'conn_abc123',
      verifiedDomains: ['acme.example.test'],
      enforcement: 'optional',
    });
  });

  it('answers not_found for an optional organization with no provider organization', async () => {
    const organizationId = await seedOrganization({ name: 'Acme' });
    lookup.mockResolvedValue(null);

    const { body } = await callJson({ kind: 'organization', appOrganizationId: organizationId });

    expect(body).toEqual({ outcome: 'not_found' });
  });

  it.each([
    ['an id no organization holds', undefined],
    ['a soft-deleted organization', true],
  ])('refuses %s', async (_label, deleted) => {
    const organizationId = deleted
      ? await seedOrganization({ name: 'Gone', deleted: true })
      : randomUUID();

    const { body } = await callJson({ kind: 'organization', appOrganizationId: organizationId });

    expect(body).toEqual({ outcome: 'misconfigured', reason: 'organization_not_found' });
  });

  it('refuses a required policy whose provider organization does not exist', async () => {
    const organizationId = await seedOrganization({ domains: [uniqueDomain()] });
    lookup.mockResolvedValue(null);

    const { body } = await callJson({ kind: 'organization', appOrganizationId: organizationId });

    expect(body).toEqual({ outcome: 'misconfigured', reason: 'workos_organization_missing' });
  });

  it('refuses a policy domain the provider has not verified', async () => {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ domains: [domain] });
    lookup.mockResolvedValue(workosAuthority({ connections: ['conn_abc123'], domains: [] }));

    const { body } = await callJson({ kind: 'organization', appOrganizationId: organizationId });

    expect(body).toEqual({ outcome: 'misconfigured', reason: 'domain_not_workos_verified' });
  });

  it('refuses more connections than the contract carries', async () => {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ domains: [domain] });
    lookup.mockResolvedValue(
      workosAuthority({
        connections: Array.from({ length: 17 }, (_value, index) => `conn_aaaaa${index}`),
        domains: [domain],
      })
    );

    const { body } = await callJson({ kind: 'organization', appOrganizationId: organizationId });

    expect(body).toEqual({ outcome: 'misconfigured', reason: 'multiple_connections' });
  });

  it('answers retry when the provider read fails', async () => {
    const organizationId = await seedOrganization({ name: 'Acme' });
    lookup.mockRejectedValue(new Error('provider unavailable'));

    const { status, cache, body } = await callJson({
      kind: 'organization',
      appOrganizationId: organizationId,
    });

    expect({ status, cache, body }).toEqual({
      status: 503,
      cache: 'no-store',
      body: { outcome: 'retry' },
    });
  });
});

describe('the connection branch', () => {
  async function seedConnectedOrganization(connectionId = 'conn_abc123') {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ name: 'Acme', domains: [domain] });
    const workosOrganizationId = `org_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    mockGetConnection.mockResolvedValue({
      id: connectionId,
      state: 'active',
      organizationId: workosOrganizationId,
    });
    mockGetOrganization.mockResolvedValue({
      id: workosOrganizationId,
      externalId: organizationId,
      domains: [{ domain, state: 'verified' }],
    });
    lookup.mockResolvedValue(
      workosAuthority({ id: workosOrganizationId, connections: [connectionId], domains: [domain] })
    );
    return { organizationId, domain, workosOrganizationId, connectionId };
  }

  it('answers the authority of the organization the connection is bound to', async () => {
    const fixture = await seedConnectedOrganization();

    const { body } = await callJson({
      kind: 'connection',
      workosConnectionId: fixture.connectionId,
    });

    expect(body).toEqual({
      outcome: 'ok',
      appOrganizationId: fixture.organizationId,
      orgName: 'Acme',
      workosOrganizationId: fixture.workosOrganizationId,
      workosConnectionIds: [fixture.connectionId],
      workosConnectionId: fixture.connectionId,
      verifiedDomains: [fixture.domain],
      enforcement: 'required',
    });
  });

  it('answers not_found for an inactive connection', async () => {
    const fixture = await seedConnectedOrganization();
    mockGetConnection.mockResolvedValue({
      id: fixture.connectionId,
      state: 'inactive',
      organizationId: fixture.workosOrganizationId,
    });

    const { body } = await callJson({
      kind: 'connection',
      workosConnectionId: fixture.connectionId,
    });

    expect(body).toEqual({ outcome: 'not_found' });
    expect(mockGetOrganization).not.toHaveBeenCalled();
  });

  it('answers not_found for a connection the provider does not hold', async () => {
    mockGetConnection.mockRejectedValue(workosNotFound());

    const { body } = await callJson({ kind: 'connection', workosConnectionId: 'conn_abc123' });

    expect(body).toEqual({ outcome: 'not_found' });
  });

  it('answers not_found for a connection outside an organization', async () => {
    mockGetConnection.mockResolvedValue({
      id: 'conn_abc123',
      state: 'active',
      organizationId: null,
    });

    const { body } = await callJson({ kind: 'connection', workosConnectionId: 'conn_abc123' });

    expect(body).toEqual({ outcome: 'not_found' });
  });

  it('answers not_found for an organization that names no app organization', async () => {
    const fixture = await seedConnectedOrganization();
    mockGetOrganization.mockResolvedValue({
      id: fixture.workosOrganizationId,
      externalId: 'not-an-app-organization',
    });

    const { body } = await callJson({
      kind: 'connection',
      workosConnectionId: fixture.connectionId,
    });

    expect(body).toEqual({ outcome: 'not_found' });
  });

  it('answers not_found for an organization the provider does not hold', async () => {
    const fixture = await seedConnectedOrganization();
    mockGetOrganization.mockRejectedValue(workosNotFound());

    const { body } = await callJson({
      kind: 'connection',
      workosConnectionId: fixture.connectionId,
    });

    expect(body).toEqual({ outcome: 'not_found' });
  });

  it('refuses a connection the organization policy does not serve', async () => {
    const fixture = await seedConnectedOrganization('conn_abc123');
    lookup.mockResolvedValue(
      workosAuthority({
        id: fixture.workosOrganizationId,
        connections: ['conn_other1'],
        domains: [fixture.domain],
      })
    );

    const { body } = await callJson({
      kind: 'connection',
      workosConnectionId: fixture.connectionId,
    });

    expect(body).toEqual({
      outcome: 'misconfigured',
      reason: 'connection_organization_mismatch',
    });
  });

  it('refuses a connection bound to another provider organization', async () => {
    const fixture = await seedConnectedOrganization();
    lookup.mockResolvedValue(
      workosAuthority({
        id: `org_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
        connections: [fixture.connectionId],
        domains: [fixture.domain],
      })
    );

    const { body } = await callJson({
      kind: 'connection',
      workosConnectionId: fixture.connectionId,
    });

    expect(body).toEqual({
      outcome: 'misconfigured',
      reason: 'connection_organization_mismatch',
    });
  });

  it('answers retry when the connection read fails', async () => {
    mockGetConnection.mockRejectedValue(new Error('provider unavailable'));

    const { status, body } = await callJson({
      kind: 'connection',
      workosConnectionId: 'conn_abc123',
    });

    expect({ status, body }).toEqual({ status: 503, body: { outcome: 'retry' } });
  });
});

describe('the route itself', () => {
  it('answers 503 without an STS deployment', async () => {
    deployment.mockResolvedValue(null);

    const { status, cache, body } = await callJson({ kind: 'domain', domain: uniqueDomain() });

    expect({ status, cache, body }).toEqual({
      status: 503,
      cache: 'no-store',
      body: { outcome: 'retry' },
    });
  });

  it('refuses a body that names no supported lookup', async () => {
    for (const body of [{ kind: 'email' }, {}, { kind: 'domain', domain: 'x' }]) {
      expect((await call(body)).status).toBe(400);
    }
  });
});
