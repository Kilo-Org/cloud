import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import {
  organization_sso_domains,
  organizations,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import { UTS_AUTHORITY_VERSION_HEADER, UtsSsoResolveResponseSchema } from '@kilocode/uts-contracts';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import { POST } from './route';

jest.mock('@/lib/internal-api-auth', () => ({
  verifyInternalServiceCall: jest.fn(),
}));

const mockWorkos = jest.fn();
jest.mock('@/lib/workos', () => ({
  getWorkOsClient: (...args: unknown[]) => mockWorkos(...args),
}));

const mockGetConnection = jest.fn();
const mockListConnections = jest.fn();
const mockGetOrganization = jest.fn();
const mockGetOrganizationByExternalId = jest.fn();
const workosClient = {
  sso: {
    getConnection: (...args: unknown[]) => mockGetConnection(...args),
    listConnections: (...args: unknown[]) => mockListConnections(...args),
  },
  organizations: {
    getOrganization: (...args: unknown[]) => mockGetOrganization(...args),
    getOrganizationByExternalId: (...args: unknown[]) => mockGetOrganizationByExternalId(...args),
  },
};

type OrganizationFixture = {
  id: string;
  externalId: string;
  domains: { state: string; domain: string }[];
};
type ConnectionFixture = { id: string; state: string; organizationId: string | null };

/** The provider state the mocked SDK client serves, keyed the way each lookup asks for it. */
const provider = {
  organizationsByExternalId: new Map<string, OrganizationFixture>(),
  organizationsById: new Map<string, OrganizationFixture>(),
  connectionsById: new Map<string, ConnectionFixture>(),
  connectionsByOrganization: new Map<string, ConnectionFixture[]>(),
};

const organizationIds: string[] = [];
const development = {
  environment: 'development',
  issuer: 'http://localhost:3000',
  origin: 'http://localhost:3000',
} as const;
// Calls opt in to the authority-version field by default; pass `false` to send the exact
// legacy request an un-updated UTS Worker sends (no `x-uts-authority-version` header).
const call = (body: object, includeAuthorityVersion = true) =>
  POST(
    new Request('http://localhost:3000/api/internal/uts/sso/resolve', {
      method: 'POST',
      headers: includeAuthorityVersion ? { [UTS_AUTHORITY_VERSION_HEADER]: '1' } : undefined,
      body: JSON.stringify(body),
    })
  );
const callJson = async (body: object, includeAuthorityVersion = true) => {
  const response = await call(body, includeAuthorityVersion);
  return {
    status: response.status,
    cache: response.headers.get('cache-control'),
    body: await response.json(),
  };
};
const deployment = jest.mocked(verifyInternalServiceCall);

function queryText(call: unknown[]): string {
  const config: unknown = call[0];
  if (typeof config === 'string') return config;
  if (config !== null && typeof config === 'object' && 'text' in config) {
    const { text } = config;
    return typeof text === 'string' ? text : '';
  }
  return '';
}

async function recordQueries<T>(
  run: () => Promise<T>
): Promise<{ result: T; statements: string[] }> {
  const query = jest.spyOn(Client.prototype, 'query');
  const before = query.mock.calls.length;
  try {
    const result = await run();
    return {
      result,
      statements: query.mock.calls.slice(before).map(call => queryText(call)),
    };
  } finally {
    query.mockRestore();
  }
}

function workosNotFound(): Error {
  return Object.assign(new Error('Not Found'), { status: 404 });
}

function workosOrganizationId() {
  return `org_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

/** Serves every provider lookup from the fixtures, page by page the way WorkOS does. */
function resetProvider() {
  provider.organizationsByExternalId.clear();
  provider.organizationsById.clear();
  provider.connectionsById.clear();
  provider.connectionsByOrganization.clear();
  mockGetOrganizationByExternalId.mockImplementation(async (externalId: string) => {
    const organization = provider.organizationsByExternalId.get(externalId);
    if (!organization) throw workosNotFound();
    return organization;
  });
  mockGetOrganization.mockImplementation(async (id: string) => {
    const organization = provider.organizationsById.get(id);
    if (!organization) throw workosNotFound();
    return organization;
  });
  mockGetConnection.mockImplementation(async (id: string) => {
    const connection = provider.connectionsById.get(id);
    if (!connection) throw workosNotFound();
    return connection;
  });
  mockListConnections.mockImplementation(
    async (input: { organizationId: string; limit: number; after?: string }) => {
      const all = provider.connectionsByOrganization.get(input.organizationId) ?? [];
      const start = input.after === undefined ? 0 : Number.parseInt(input.after, 10);
      const data = all.slice(start, start + input.limit);
      const next = start + data.length;
      return { data, listMetadata: next < all.length ? { after: String(next) } : {} };
    }
  );
}

beforeEach(() => {
  deployment.mockReset().mockResolvedValue({ ok: true, deployment: development });
  mockWorkos.mockReset().mockResolvedValue(workosClient);
  mockGetConnection.mockReset();
  mockListConnections.mockReset();
  mockGetOrganization.mockReset();
  mockGetOrganizationByExternalId.mockReset();
  resetProvider();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  jest.restoreAllMocks();
  if (organizationIds.length > 0) {
    await db
      .delete(uts_web_authority_versions)
      .where(inArray(uts_web_authority_versions.subject, organizationIds));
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
  externalOrgId?: string | null;
  deleted?: boolean;
}) {
  const id = randomUUID();
  organizationIds.push(id);
  await db.insert(organizations).values({
    id,
    name: input.name ?? `Org ${id.slice(0, 8)}`,
    require_seats: false,
    parent_organization_id: input.parentId ?? null,
    external_org_id: input.externalOrgId ?? null,
    ...(input.deleted ? { deleted_at: new Date().toISOString() } : {}),
  });
  if (input.domains !== undefined && input.domains.length > 0) {
    await db
      .insert(organization_sso_domains)
      .values(input.domains.map(domain => ({ organization_id: id, domain })));
  }
  return id;
}

/** The WorkOS organization an app organization maps to, with its domains and connections. */
function seedWorkosOrganization(input: {
  appOrganizationId: string;
  workosOrganizationId?: string;
  domains?: string[];
  connections?: readonly { id: string; state?: string }[];
}) {
  const id = input.workosOrganizationId ?? workosOrganizationId();
  const organization: OrganizationFixture = {
    id,
    externalId: input.appOrganizationId,
    domains: (input.domains ?? []).map(domain => ({ state: 'verified', domain })),
  };
  provider.organizationsByExternalId.set(input.appOrganizationId, organization);
  provider.organizationsById.set(id, organization);
  const connections = (input.connections ?? []).map(item => ({
    id: item.id,
    state: item.state ?? 'active',
    organizationId: id,
  }));
  provider.connectionsByOrganization.set(id, connections);
  for (const connection of connections) provider.connectionsById.set(connection.id, connection);
  return { workosOrganizationId: id, connections };
}

describe('the domain branch', () => {
  it('carries the exact stored organization authority version, and 0 when no version row exists', async () => {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ name: 'Versioned', domains: [domain] });
    seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: [domain],
      connections: [{ id: 'conn_versioned1' }],
    });

    const before = await callJson({ kind: 'domain', domain });
    expect(UtsSsoResolveResponseSchema.parse(before.body)).toMatchObject({
      outcome: 'ok',
      appOrganizationId: organizationId,
      organization_authority_version: 0,
    });

    await db.insert(uts_web_authority_versions).values({
      stream: 'organization',
      subject: organizationId,
      source_version: 424_242,
    });

    const after = await callJson({ kind: 'domain', domain });
    expect(UtsSsoResolveResponseSchema.parse(after.body)).toMatchObject({
      outcome: 'ok',
      appOrganizationId: organizationId,
      organization_authority_version: 424_242,
    });
  });

  it('omits organization_authority_version without the opt-in header, even when a row exists', async () => {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ name: 'Legacy', domains: [domain] });
    const { workosOrganizationId } = seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: [domain],
      connections: [{ id: 'conn_legacy1' }],
    });
    await db.insert(uts_web_authority_versions).values({
      stream: 'organization',
      subject: organizationId,
      source_version: 424_242,
    });

    const { body } = await callJson({ kind: 'domain', domain }, false);

    expect(UtsSsoResolveResponseSchema.parse(body)).toEqual({
      outcome: 'ok',
      appOrganizationId: organizationId,
      orgName: 'Legacy',
      workosOrganizationId,
      workosConnectionIds: ['conn_legacy1'],
      workosConnectionId: 'conn_legacy1',
      verifiedDomains: [domain],
      enforcement: 'required',
    });
    expect(body).not.toHaveProperty('organization_authority_version');
  });

  it('answers not_found without a provider call when no policy claims the domain', async () => {
    const { status, cache, body } = await callJson({ kind: 'domain', domain: uniqueDomain() });

    expect({ status, cache, body }).toEqual({
      status: 200,
      cache: 'no-store',
      body: { outcome: 'not_found' },
    });
    expect(mockWorkos).not.toHaveBeenCalled();
    expect(mockGetOrganizationByExternalId).not.toHaveBeenCalled();
  });

  it('answers the authority of the organization whose policy claims the domain', async () => {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ name: 'Acme', domains: [domain] });
    seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: [domain],
      connections: [{ id: 'conn_bbb222' }, { id: 'conn_aaa111' }],
    });

    const { body } = await callJson({ kind: 'domain', domain });

    expect(UtsSsoResolveResponseSchema.parse(body)).toEqual({
      outcome: 'ok',
      appOrganizationId: organizationId,
      orgName: 'Acme',
      workosOrganizationId: expect.stringMatching(/^org_/),
      workosConnectionIds: ['conn_aaa111', 'conn_bbb222'],
      workosConnectionId: null,
      verifiedDomains: [domain],
      enforcement: 'required',
      organization_authority_version: 0,
    });
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledWith(organizationId);
  });

  it('names the one connection that serves the authority', async () => {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ name: 'Acme', domains: [domain] });
    seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: [domain],
      connections: [{ id: 'conn_abc123' }],
    });

    const { body } = await callJson({ kind: 'domain', domain });

    expect(body).toMatchObject({ workosConnectionId: 'conn_abc123' });
  });

  it('refuses a domain a child organization claims', async () => {
    const domain = uniqueDomain();
    const parentId = await seedOrganization({ name: 'Parent' });
    await seedOrganization({ name: 'Child', parentId, domains: [domain] });

    const { body } = await callJson({ kind: 'domain', domain });

    expect(body).toEqual({ outcome: 'misconfigured', reason: 'conflicting_child_policy' });
    expect(mockWorkos).not.toHaveBeenCalled();
  });

  it('refuses a domain the request cannot normalize', async () => {
    const { status, body } = await callJson({ kind: 'domain', domain: 'Acme.Example' });

    expect({ status, body }).toEqual({ status: 400, body: { error: 'invalid_request' } });
  });

  it('resolves an unclaimed domain in one statement', async () => {
    const { result, statements } = await recordQueries(() =>
      callJson({ kind: 'domain', domain: uniqueDomain() })
    );

    expect(result).toEqual({
      status: 200,
      cache: 'no-store',
      body: { outcome: 'not_found' },
    });
    expect(mockWorkos).not.toHaveBeenCalled();
    expect(statements.filter(text => /^\s*select\b/i.test(text))).toHaveLength(1);
    expect(statements.filter(text => /^\s*(?:begin|commit|rollback)\b/i.test(text))).toHaveLength(
      0
    );
    expect(statements).toHaveLength(1);
  });

  it('resolves a claimed domain and its version in one statement', async () => {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ name: 'Versioned Domain', domains: [domain] });
    const { workosOrganizationId } = seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: [domain],
      connections: [{ id: 'conn_versioned2' }],
    });
    await db.insert(uts_web_authority_versions).values([
      { stream: 'organization', subject: organizationId, source_version: 424_242 },
      // Same subject on the user stream must never be read as the organization version.
      { stream: 'user', subject: organizationId, source_version: 999_999 },
    ]);

    const { result, statements } = await recordQueries(() => callJson({ kind: 'domain', domain }));

    expect(UtsSsoResolveResponseSchema.parse(result.body)).toEqual({
      outcome: 'ok',
      appOrganizationId: organizationId,
      orgName: 'Versioned Domain',
      workosOrganizationId,
      workosConnectionIds: ['conn_versioned2'],
      workosConnectionId: 'conn_versioned2',
      verifiedDomains: [domain],
      enforcement: 'required',
      organization_authority_version: 424_242,
    });
    expect(statements.filter(text => /^\s*select\b/i.test(text))).toHaveLength(1);
    expect(statements.filter(text => /^\s*(?:begin|commit|rollback)\b/i.test(text))).toHaveLength(
      0
    );
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/uts_web_authority_versions/i);
  });

  it('resolves a legacy claimed domain in one statement without version joins', async () => {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({
      name: 'Legacy Domain Statement',
      domains: [domain],
    });
    seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: [domain],
      connections: [{ id: 'conn_legacydomain1' }],
    });

    const { result, statements } = await recordQueries(() =>
      callJson({ kind: 'domain', domain }, false)
    );

    expect(UtsSsoResolveResponseSchema.parse(result.body)).toMatchObject({
      outcome: 'ok',
      appOrganizationId: organizationId,
    });
    expect(result.body).not.toHaveProperty('organization_authority_version');
    expect(statements.filter(text => /^\s*select\b/i.test(text))).toHaveLength(1);
    expect(statements.filter(text => /^\s*(?:begin|commit|rollback)\b/i.test(text))).toHaveLength(
      0
    );
    expect(statements).toHaveLength(1);
    expect(statements[0]).not.toMatch(/uts_web_authority_versions/i);
  });
});

describe('the organization branch', () => {
  it('omits the version without the opt-in header and carries it when opted in', async () => {
    const organizationId = await seedOrganization({ name: 'Acme' });
    const { workosOrganizationId } = seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: ['acme.example.test'],
      connections: [{ id: 'conn_abc123' }],
    });
    await db.insert(uts_web_authority_versions).values({
      stream: 'organization',
      subject: organizationId,
      source_version: 777_000,
    });

    const legacy = await callJson(
      { kind: 'organization', appOrganizationId: organizationId },
      false
    );
    expect(UtsSsoResolveResponseSchema.parse(legacy.body)).toEqual({
      outcome: 'ok',
      appOrganizationId: organizationId,
      orgName: 'Acme',
      workosOrganizationId,
      workosConnectionIds: ['conn_abc123'],
      workosConnectionId: 'conn_abc123',
      verifiedDomains: ['acme.example.test'],
      enforcement: 'optional',
    });
    expect(legacy.body).not.toHaveProperty('organization_authority_version');

    const optedIn = await callJson({ kind: 'organization', appOrganizationId: organizationId });
    expect(UtsSsoResolveResponseSchema.parse(optedIn.body)).toMatchObject({
      outcome: 'ok',
      appOrganizationId: organizationId,
      organization_authority_version: 777_000,
    });
  });

  it('answers the authority of an organization whose own policy requires SSO', async () => {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ name: 'Acme', domains: [domain] });
    seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: [domain],
      connections: [{ id: 'conn_abc123' }],
    });

    const { body } = await callJson({ kind: 'organization', appOrganizationId: organizationId });

    expect(body).toMatchObject({
      outcome: 'ok',
      appOrganizationId: organizationId,
      enforcement: 'required',
      verifiedDomains: [domain],
    });
  });

  it('answers the parent authority a child organization inherits', async () => {
    const domain = uniqueDomain();
    const parentId = await seedOrganization({ name: 'Parent', domains: [domain] });
    const childId = await seedOrganization({ name: 'Child', parentId });
    seedWorkosOrganization({
      appOrganizationId: parentId,
      domains: [domain],
      connections: [{ id: 'conn_abc123' }],
    });
    await db.insert(uts_web_authority_versions).values({
      stream: 'organization',
      subject: parentId,
      source_version: 666_000,
    });

    const { body } = await callJson({ kind: 'organization', appOrganizationId: childId });

    expect(body).toMatchObject({
      outcome: 'ok',
      appOrganizationId: parentId,
      orgName: 'Parent',
      enforcement: 'required',
      organization_authority_version: 666_000,
    });
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledWith(parentId);
  });

  it('reads inherited source facts in one statement', async () => {
    const domain = uniqueDomain();
    const parentId = await seedOrganization({ name: 'Inherited Parent', domains: [domain] });
    const childId = await seedOrganization({ name: 'Inheriting Child', parentId });
    seedWorkosOrganization({
      appOrganizationId: parentId,
      domains: [domain],
      connections: [{ id: 'conn_parent1' }],
    });
    await db.insert(uts_web_authority_versions).values([
      { stream: 'organization', subject: parentId, source_version: 666_000 },
      { stream: 'organization', subject: childId, source_version: 111_111 },
    ]);

    const { result, statements } = await recordQueries(() =>
      callJson({ kind: 'organization', appOrganizationId: childId })
    );

    expect(UtsSsoResolveResponseSchema.parse(result.body)).toMatchObject({
      outcome: 'ok',
      appOrganizationId: parentId,
      orgName: 'Inherited Parent',
      enforcement: 'required',
      organization_authority_version: 666_000,
    });
    expect(statements.filter(text => /^\s*select\b/i.test(text))).toHaveLength(1);
    expect(statements.filter(text => /^\s*(?:begin|commit|rollback)\b/i.test(text))).toHaveLength(
      0
    );
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/uts_web_authority_versions/i);
  });

  it('reads an optional organization in one statement', async () => {
    const organizationId = await seedOrganization({ name: 'Optional Read' });
    seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: ['optional-read.example.test'],
      connections: [{ id: 'conn_optread1' }],
    });

    const { result, statements } = await recordQueries(() =>
      callJson({ kind: 'organization', appOrganizationId: organizationId })
    );

    expect(UtsSsoResolveResponseSchema.parse(result.body)).toMatchObject({
      outcome: 'ok',
      appOrganizationId: organizationId,
      orgName: 'Optional Read',
      enforcement: 'optional',
    });
    expect(statements.filter(text => /^\s*select\b/i.test(text))).toHaveLength(1);
    expect(statements.filter(text => /^\s*(?:begin|commit|rollback)\b/i.test(text))).toHaveLength(
      0
    );
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/uts_web_authority_versions/i);
  });

  it('reads a legacy organization in one statement without version joins', async () => {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ name: 'Legacy Organization Statement' });
    seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: [domain],
      connections: [{ id: 'conn_legacyorg1' }],
    });

    const { result, statements } = await recordQueries(() =>
      callJson({ kind: 'organization', appOrganizationId: organizationId }, false)
    );

    expect(UtsSsoResolveResponseSchema.parse(result.body)).toMatchObject({
      outcome: 'ok',
      appOrganizationId: organizationId,
    });
    expect(result.body).not.toHaveProperty('organization_authority_version');
    expect(statements.filter(text => /^\s*select\b/i.test(text))).toHaveLength(1);
    expect(statements.filter(text => /^\s*(?:begin|commit|rollback)\b/i.test(text))).toHaveLength(
      0
    );
    expect(statements).toHaveLength(1);
    expect(statements[0]).not.toMatch(/uts_web_authority_versions/i);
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
    expect(mockWorkos).not.toHaveBeenCalled();
  });

  it('reports zero for an optional organization without a version row and omits it on a legacy request', async () => {
    const organizationId = await seedOrganization({ name: 'Unversioned Optional' });
    const { workosOrganizationId } = seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: ['unversioned.example.test'],
      connections: [{ id: 'conn_unvers1' }],
    });

    const optedIn = await callJson({
      kind: 'organization',
      appOrganizationId: organizationId,
    });
    expect(UtsSsoResolveResponseSchema.parse(optedIn.body)).toEqual({
      outcome: 'ok',
      appOrganizationId: organizationId,
      orgName: 'Unversioned Optional',
      workosOrganizationId,
      workosConnectionIds: ['conn_unvers1'],
      workosConnectionId: 'conn_unvers1',
      verifiedDomains: ['unversioned.example.test'],
      enforcement: 'optional',
      organization_authority_version: 0,
    });

    const legacy = await callJson(
      { kind: 'organization', appOrganizationId: organizationId },
      false
    );
    expect(UtsSsoResolveResponseSchema.parse(legacy.body)).toMatchObject({
      outcome: 'ok',
      appOrganizationId: organizationId,
      orgName: 'Unversioned Optional',
    });
    expect(legacy.body).not.toHaveProperty('organization_authority_version');
  });

  it('answers an organization whose SSO is optional with the provider domains', async () => {
    const organizationId = await seedOrganization({ name: 'Acme' });
    const { workosOrganizationId } = seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: ['acme.example.test'],
      connections: [{ id: 'conn_abc123' }],
    });

    const { body } = await callJson({ kind: 'organization', appOrganizationId: organizationId });

    expect(UtsSsoResolveResponseSchema.parse(body)).toEqual({
      outcome: 'ok',
      appOrganizationId: organizationId,
      orgName: 'Acme',
      workosOrganizationId,
      workosConnectionIds: ['conn_abc123'],
      workosConnectionId: 'conn_abc123',
      verifiedDomains: ['acme.example.test'],
      enforcement: 'optional',
      organization_authority_version: 0,
    });
  });

  it('answers the same authority for an uppercase organization id', async () => {
    const organizationId = await seedOrganization({ name: 'Acme' });
    seedWorkosOrganization({ appOrganizationId: organizationId });
    await db.insert(uts_web_authority_versions).values({
      stream: 'organization',
      subject: organizationId,
      source_version: 555_000,
    });

    const { body } = await callJson({
      kind: 'organization',
      appOrganizationId: organizationId.toUpperCase(),
    });

    expect(UtsSsoResolveResponseSchema.parse(body)).toMatchObject({
      outcome: 'ok',
      appOrganizationId: organizationId,
      organization_authority_version: 555_000,
    });
  });

  it('bounds an over-long organization name to the wire contract', async () => {
    const organizationId = await seedOrganization({ name: 'a'.repeat(300) });
    seedWorkosOrganization({ appOrganizationId: organizationId });

    const { body } = await callJson({ kind: 'organization', appOrganizationId: organizationId });

    const parsed = UtsSsoResolveResponseSchema.parse(body);
    expect(parsed).toMatchObject({ outcome: 'ok', orgName: 'a'.repeat(255) });
  });

  it('trims the name it carries', async () => {
    const organizationId = await seedOrganization({ name: '  Acme  ' });
    seedWorkosOrganization({ appOrganizationId: organizationId });

    const { body } = await callJson({ kind: 'organization', appOrganizationId: organizationId });

    expect(UtsSsoResolveResponseSchema.parse(body)).toMatchObject({
      outcome: 'ok',
      orgName: 'Acme',
    });
  });

  it('answers not_found for an optional organization with no provider organization', async () => {
    const organizationId = await seedOrganization({ name: 'Acme' });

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

    const { body } = await callJson({ kind: 'organization', appOrganizationId: organizationId });

    expect(body).toEqual({ outcome: 'misconfigured', reason: 'workos_organization_missing' });
  });

  it('refuses a policy domain the provider has not verified', async () => {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ domains: [domain] });
    seedWorkosOrganization({ appOrganizationId: organizationId, domains: [] });

    const { body } = await callJson({ kind: 'organization', appOrganizationId: organizationId });

    expect(body).toEqual({ outcome: 'misconfigured', reason: 'domain_not_workos_verified' });
  });

  it('answers retry when the provider read fails', async () => {
    const organizationId = await seedOrganization({ name: 'Acme' });
    mockGetOrganizationByExternalId.mockRejectedValue(new Error('provider unavailable'));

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

describe('the connection list the provider pages through', () => {
  async function seedPaginated(input: {
    inactive: number;
    active: number;
  }): Promise<{ organizationId: string; activeIds: string[] }> {
    const domain = uniqueDomain();
    const organizationId = await seedOrganization({ name: 'Acme', domains: [domain] });
    const connections: { id: string; state?: string }[] = [
      ...Array.from({ length: input.inactive }, (_value, index) => ({
        id: `conn_inact${String(index).padStart(3, '0')}`,
        state: 'inactive',
      })),
      ...Array.from({ length: input.active }, (_value, index) => ({
        id: `conn_activ${String(index).padStart(3, '0')}`,
      })),
    ];
    seedWorkosOrganization({ appOrganizationId: organizationId, domains: [domain], connections });
    return {
      organizationId,
      activeIds: connections
        .filter(connection => connection.state !== 'inactive')
        .map(connection => connection.id)
        .sort(),
    };
  }

  it('answers every active connection across pages, however many inactive ones precede it', async () => {
    const fixture = await seedPaginated({ inactive: 110, active: 10 });

    const { body } = await callJson({
      kind: 'organization',
      appOrganizationId: fixture.organizationId,
    });

    expect(UtsSsoResolveResponseSchema.parse(body)).toMatchObject({
      outcome: 'ok',
      workosConnectionIds: fixture.activeIds,
    });
    expect(mockListConnections.mock.calls.length).toBeGreaterThan(1);
  });

  it('refuses more active connections than the contract carries, across pages', async () => {
    const fixture = await seedPaginated({ inactive: 100, active: 17 });

    const { body } = await callJson({
      kind: 'organization',
      appOrganizationId: fixture.organizationId,
    });

    expect(body).toEqual({ outcome: 'misconfigured', reason: 'multiple_connections' });
  });
});

describe('the connection branch', () => {
  async function seedConnectedOrganization(input: { domains?: string[] } = {}) {
    const domain = input.domains?.[0] ?? uniqueDomain();
    const organizationId = await seedOrganization({ name: 'Acme', domains: [domain] });
    const { workosOrganizationId } = seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: input.domains ?? [domain],
      connections: [{ id: 'conn_abc123' }],
    });
    return { organizationId, domain, workosOrganizationId, connectionId: 'conn_abc123' };
  }

  it('answers a linked organization in one statement without getOrganization', async () => {
    const domain = uniqueDomain();
    const workosId = workosOrganizationId();
    const organizationId = await seedOrganization({
      name: 'Linked',
      domains: [domain],
      externalOrgId: workosId,
    });
    seedWorkosOrganization({
      appOrganizationId: organizationId,
      workosOrganizationId: workosId,
      domains: [domain],
      connections: [{ id: 'conn_linked1' }],
    });
    await db.insert(uts_web_authority_versions).values({
      stream: 'organization',
      subject: organizationId,
      source_version: 123_456,
    });

    const { result, statements } = await recordQueries(() =>
      callJson({ kind: 'connection', workosConnectionId: 'conn_linked1' })
    );

    expect(UtsSsoResolveResponseSchema.parse(result.body)).toEqual({
      outcome: 'ok',
      appOrganizationId: organizationId,
      orgName: 'Linked',
      workosOrganizationId: workosId,
      workosConnectionIds: ['conn_linked1'],
      workosConnectionId: 'conn_linked1',
      verifiedDomains: [domain],
      enforcement: 'required',
      organization_authority_version: 123_456,
    });
    expect(mockGetOrganization).not.toHaveBeenCalled();
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledWith(organizationId);
    expect(statements.filter(text => /^\s*select\b/i.test(text))).toHaveLength(1);
    expect(statements.filter(text => /^\s*(?:begin|commit|rollback)\b/i.test(text))).toHaveLength(
      0
    );
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/uts_web_authority_versions/i);
  });

  it('answers a legacy linked connection in one statement without version joins', async () => {
    const domain = uniqueDomain();
    const workosId = workosOrganizationId();
    const organizationId = await seedOrganization({
      name: 'Legacy Linked',
      domains: [domain],
      externalOrgId: workosId,
    });
    seedWorkosOrganization({
      appOrganizationId: organizationId,
      workosOrganizationId: workosId,
      domains: [domain],
      connections: [{ id: 'conn_legacylinked1' }],
    });

    const { result, statements } = await recordQueries(() =>
      callJson({ kind: 'connection', workosConnectionId: 'conn_legacylinked1' }, false)
    );

    expect(UtsSsoResolveResponseSchema.parse(result.body)).toMatchObject({
      outcome: 'ok',
      appOrganizationId: organizationId,
    });
    expect(result.body).not.toHaveProperty('organization_authority_version');
    expect(statements.filter(text => /^\s*select\b/i.test(text))).toHaveLength(1);
    expect(statements.filter(text => /^\s*(?:begin|commit|rollback)\b/i.test(text))).toHaveLength(
      0
    );
    expect(statements).toHaveLength(1);
    expect(statements[0]).not.toMatch(/uts_web_authority_versions/i);
  });

  it('answers not_found when a linked external_org_id names a missing provider organization', async () => {
    const domain = uniqueDomain();
    const missingWorkosId = workosOrganizationId();
    const organizationId = await seedOrganization({
      name: 'Stale Link',
      domains: [domain],
      externalOrgId: missingWorkosId,
    });
    seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: [domain],
      connections: [{ id: 'conn_stale404' }],
    });
    provider.connectionsById.set('conn_stale404', {
      id: 'conn_stale404',
      state: 'active',
      organizationId: missingWorkosId,
    });

    const { body } = await callJson({ kind: 'connection', workosConnectionId: 'conn_stale404' });

    expect(body).toEqual({ outcome: 'not_found' });
    expect(mockGetOrganization).toHaveBeenCalledWith(missingWorkosId);
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledWith(organizationId);
    expect(mockGetOrganizationByExternalId).not.toHaveBeenCalledWith(missingWorkosId);
  });

  it('falls back when external_org_id moved to another app organization', async () => {
    const domainA = uniqueDomain();
    const domainB = uniqueDomain();
    const staleWorkosId = workosOrganizationId();
    const aWorkosId = workosOrganizationId();
    const organizationA = await seedOrganization({
      name: 'Moved A',
      domains: [domainA],
      externalOrgId: staleWorkosId,
    });
    seedWorkosOrganization({
      appOrganizationId: organizationA,
      workosOrganizationId: aWorkosId,
      domains: [domainA],
      connections: [{ id: 'conn_moved1' }],
    });
    const organizationB = await seedOrganization({ name: 'Moved B', domains: [domainB] });
    const staleWorkosOrganization: OrganizationFixture = {
      id: staleWorkosId,
      externalId: organizationB,
      domains: [{ state: 'verified', domain: domainB }],
    };
    provider.organizationsById.set(staleWorkosId, staleWorkosOrganization);
    provider.organizationsByExternalId.set(organizationB, staleWorkosOrganization);
    provider.connectionsByOrganization.set(staleWorkosId, [
      { id: 'conn_moved1', state: 'active', organizationId: staleWorkosId },
    ]);
    provider.connectionsById.set('conn_moved1', {
      id: 'conn_moved1',
      state: 'active',
      organizationId: staleWorkosId,
    });

    const { body } = await callJson({ kind: 'connection', workosConnectionId: 'conn_moved1' });

    expect(UtsSsoResolveResponseSchema.parse(body)).toEqual({
      outcome: 'ok',
      appOrganizationId: organizationB,
      orgName: 'Moved B',
      workosOrganizationId: staleWorkosId,
      workosConnectionIds: ['conn_moved1'],
      workosConnectionId: 'conn_moved1',
      verifiedDomains: [domainB],
      enforcement: 'required',
      organization_authority_version: 0,
    });
  });

  it('falls back past a misconfigured linked organization without reading its provider binding', async () => {
    const domainB = uniqueDomain();
    const staleWorkosId = workosOrganizationId();
    const deletedParent = await seedOrganization({ name: 'Deleted Parent', deleted: true });
    const organizationA = await seedOrganization({
      name: 'Misconfigured Child',
      parentId: deletedParent,
      externalOrgId: staleWorkosId,
    });
    const organizationB = await seedOrganization({ name: 'Healthy B', domains: [domainB] });
    const staleWorkosOrganization: OrganizationFixture = {
      id: staleWorkosId,
      externalId: organizationB,
      domains: [{ state: 'verified', domain: domainB }],
    };
    provider.organizationsById.set(staleWorkosId, staleWorkosOrganization);
    provider.organizationsByExternalId.set(organizationB, staleWorkosOrganization);
    provider.connectionsByOrganization.set(staleWorkosId, [
      { id: 'conn_misconf1', state: 'active', organizationId: staleWorkosId },
    ]);
    provider.connectionsById.set('conn_misconf1', {
      id: 'conn_misconf1',
      state: 'active',
      organizationId: staleWorkosId,
    });

    const { body } = await callJson({ kind: 'connection', workosConnectionId: 'conn_misconf1' });

    expect(UtsSsoResolveResponseSchema.parse(body)).toMatchObject({
      outcome: 'ok',
      appOrganizationId: organizationB,
      orgName: 'Healthy B',
      workosOrganizationId: staleWorkosId,
      workosConnectionIds: ['conn_misconf1'],
      enforcement: 'required',
    });
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledWith(organizationB);
    expect(mockGetOrganizationByExternalId).not.toHaveBeenCalledWith(organizationA);
  });

  it('refuses a split-brain provider mapping with one reverse lookup', async () => {
    const domain = uniqueDomain();
    const connectionWorkosId = workosOrganizationId();
    const lookupWorkosId = workosOrganizationId();
    const organizationId = await seedOrganization({
      name: 'Split Brain',
      domains: [domain],
      externalOrgId: connectionWorkosId,
    });
    seedWorkosOrganization({
      appOrganizationId: organizationId,
      workosOrganizationId: lookupWorkosId,
      domains: [domain],
      connections: [{ id: 'conn_split1' }],
    });
    provider.organizationsById.set(connectionWorkosId, {
      id: connectionWorkosId,
      externalId: organizationId,
      domains: [{ state: 'verified', domain }],
    });
    provider.connectionsById.set('conn_split1', {
      id: 'conn_split1',
      state: 'active',
      organizationId: connectionWorkosId,
    });

    const { body } = await callJson({ kind: 'connection', workosConnectionId: 'conn_split1' });

    expect(body).toEqual({
      outcome: 'misconfigured',
      reason: 'connection_organization_mismatch',
    });
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(1);
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledWith(organizationId);
  });

  it('refuses a linked connection the live organization connection list does not serve', async () => {
    const domain = uniqueDomain();
    const workosId = workosOrganizationId();
    const organizationId = await seedOrganization({
      name: 'Unserved',
      domains: [domain],
      externalOrgId: workosId,
    });
    seedWorkosOrganization({
      appOrganizationId: organizationId,
      workosOrganizationId: workosId,
      domains: [domain],
      connections: [],
    });
    provider.connectionsById.set('conn_unserved1', {
      id: 'conn_unserved1',
      state: 'active',
      organizationId: workosId,
    });

    const { body } = await callJson({ kind: 'connection', workosConnectionId: 'conn_unserved1' });

    expect(body).toEqual({
      outcome: 'misconfigured',
      reason: 'connection_organization_mismatch',
    });
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(1);
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledWith(organizationId);
  });

  it('answers not_found for a linked optional organization with no verified domain', async () => {
    const workosId = workosOrganizationId();
    const organizationId = await seedOrganization({
      name: 'Optional Linked',
      externalOrgId: workosId,
    });
    seedWorkosOrganization({
      appOrganizationId: organizationId,
      workosOrganizationId: workosId,
      domains: [],
      connections: [{ id: 'conn_optlinked1' }],
    });

    const { body } = await callJson({
      kind: 'connection',
      workosConnectionId: 'conn_optlinked1',
    });

    expect(body).toEqual({ outcome: 'not_found' });
    expect(mockGetOrganization).not.toHaveBeenCalled();
  });

  it('answers the authority of the organization the connection is bound to', async () => {
    const fixture = await seedConnectedOrganization();
    await db.insert(uts_web_authority_versions).values({
      stream: 'organization',
      subject: fixture.organizationId,
      source_version: 777_111,
    });
    mockWorkos
      .mockResolvedValueOnce(workosClient)
      .mockRejectedValue(new Error('client unavailable'));

    const { body } = await callJson({
      kind: 'connection',
      workosConnectionId: fixture.connectionId,
    });

    expect(UtsSsoResolveResponseSchema.parse(body)).toEqual({
      outcome: 'ok',
      appOrganizationId: fixture.organizationId,
      orgName: 'Acme',
      workosOrganizationId: fixture.workosOrganizationId,
      workosConnectionIds: [fixture.connectionId],
      workosConnectionId: fixture.connectionId,
      verifiedDomains: [fixture.domain],
      enforcement: 'required',
      organization_authority_version: 777_111,
    });
  });

  it('answers not_found for an inactive connection', async () => {
    const fixture = await seedConnectedOrganization();
    provider.connectionsById.set(fixture.connectionId, {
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
    provider.connectionsById.set('conn_abc123', {
      id: 'conn_abc123',
      state: 'active',
      organizationId: null,
    });

    const { body } = await callJson({ kind: 'connection', workosConnectionId: 'conn_abc123' });

    expect(body).toEqual({ outcome: 'not_found' });
  });

  it('answers not_found for an active optional connection with no verified domain', async () => {
    const organizationId = await seedOrganization({ name: 'Acme' });
    seedWorkosOrganization({
      appOrganizationId: organizationId,
      domains: [],
      connections: [{ id: 'conn_abc123' }],
    });

    const { body } = await callJson({ kind: 'connection', workosConnectionId: 'conn_abc123' });

    expect(body).toEqual({ outcome: 'not_found' });
  });

  it('answers not_found for an organization that names no app organization', async () => {
    const fixture = await seedConnectedOrganization();
    provider.organizationsById.set(fixture.workosOrganizationId, {
      id: fixture.workosOrganizationId,
      externalId: 'not-an-app-organization',
      domains: [],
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
    const fixture = await seedConnectedOrganization();
    provider.connectionsByOrganization.set(fixture.workosOrganizationId, []);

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
    // The app organization's external id now resolves to a second WorkOS organization, which does
    // not serve the connection the identity provider named.
    seedWorkosOrganization({
      appOrganizationId: fixture.organizationId,
      domains: [fixture.domain],
    });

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

  it('logs a structured error without request identifiers when a provider lookup fails', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockGetConnection.mockRejectedValue(
      Object.assign(new Error('provider unavailable for conn_abc123'), {
        status: 503,
        code: 'E_PROVIDER',
      })
    );

    const { status, cache, body } = await callJson({
      kind: 'connection',
      workosConnectionId: 'conn_abc123',
    });

    expect({ status, cache, body }).toEqual({
      status: 503,
      cache: 'no-store',
      body: { outcome: 'retry' },
    });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(logged).toEqual({
      event: 'uts.sso_resolve.error',
      kind: 'connection',
      error: { name: 'Error', status: 503, code: 'E_PROVIDER' },
    });
    expect(JSON.stringify(logged)).not.toContain('conn_abc123');
  });
});

describe('the route itself', () => {
  it('answers 503 without an STS deployment', async () => {
    deployment.mockImplementationOnce(async (_request, _grants, body) => ({
      ok: false,
      response: Response.json(body, { status: 503, headers: { 'cache-control': 'no-store' } }),
    }));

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

  it('logs a structured error without request identifiers when a database lookup fails', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const domain = uniqueDomain();
    const querySpy = jest.spyOn(Client.prototype, 'query');
    querySpy.mockImplementationOnce(() => {
      throw Object.assign(new Error(`database unavailable for ${domain}`), { code: '57P01' });
    });

    const { status, cache, body } = await callJson({ kind: 'domain', domain });

    expect({ status, cache, body }).toEqual({
      status: 503,
      cache: 'no-store',
      body: { outcome: 'retry' },
    });
    expect(querySpy).toHaveBeenCalledTimes(1);
    expect(queryText(querySpy.mock.calls[0])).toMatch(/organization_sso_domains/i);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(logged).toEqual({
      event: 'uts.sso_resolve.error',
      kind: 'domain',
      error: { name: 'Error', code: '57P01' },
    });
    expect(JSON.stringify(logged)).not.toContain(domain);
  });
});
