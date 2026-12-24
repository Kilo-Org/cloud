import { beforeEach, describe, expect, test } from '@jest/globals';
import { OrganizationDomainState } from '@workos-inc/node';
import { getWorkOsClient } from '@/lib/workos';
import {
  ORGANIZATION_SSO_STATUS_MAX_ENTRIES,
  ORGANIZATION_SSO_STATUS_TTL_MS,
  invalidateOrganizationSsoStatus,
  readOrganizationSsoStatus,
} from './sso-status';

jest.mock('@/lib/workos', () => ({
  getWorkOsClient: jest.fn(),
}));

const mockedGetWorkOsClient = jest.mocked(getWorkOsClient);

type MockClient = {
  organizations: { getOrganizationByExternalId: jest.Mock };
  sso: { listConnections: jest.Mock };
};

function makeOrganization(id: string) {
  return {
    id,
    name: 'SSO Organization',
    domains: [
      {
        domain: 'example.com',
        state: OrganizationDomainState.Verified,
      },
    ],
  };
}

describe('readOrganizationSsoStatus', () => {
  let client: MockClient;

  beforeEach(() => {
    client = {
      organizations: { getOrganizationByExternalId: jest.fn() },
      sso: { listConnections: jest.fn() },
    };
    mockedGetWorkOsClient.mockReset();
    mockedGetWorkOsClient.mockResolvedValue(client as never);
    client.sso.listConnections.mockResolvedValue({ data: [{ id: 'connection_1' }] });
  });

  test('requests at most one connection and caches the status read', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    const workosOrganization = makeOrganization('workos_org_1');
    client.organizations.getOrganizationByExternalId.mockResolvedValue(workosOrganization);

    const first = await readOrganizationSsoStatus(organizationId);
    const second = await readOrganizationSsoStatus(organizationId);

    expect(first).toEqual(second);
    expect(first).toMatchObject({
      status: { isDomainVerified: true, hasConnection: true, domain: 'example.com' },
    });
    expect(client.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(1);
    expect(client.sso.listConnections).toHaveBeenCalledTimes(1);
    expect(client.sso.listConnections).toHaveBeenCalledWith({
      organizationId: 'workos_org_1',
      limit: 1,
    });
  });

  test('caches a missing WorkOS organization as false', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000002';
    client.organizations.getOrganizationByExternalId.mockResolvedValue(null);

    await expect(readOrganizationSsoStatus(organizationId)).resolves.toBe(false);
    await expect(readOrganizationSsoStatus(organizationId)).resolves.toBe(false);

    expect(client.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(1);
    expect(client.sso.listConnections).not.toHaveBeenCalled();
  });

  test('expires cached entries after the TTL', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    let now = 1_000;
    client.organizations.getOrganizationByExternalId.mockResolvedValue(
      makeOrganization('workos_org_3')
    );

    await readOrganizationSsoStatus(organizationId, { now: () => now });
    now += ORGANIZATION_SSO_STATUS_TTL_MS - 1;
    await readOrganizationSsoStatus(organizationId, { now: () => now });
    expect(client.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(1);

    now += 1;
    await readOrganizationSsoStatus(organizationId, { now: () => now });
    expect(client.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(2);
  });

  test('evicts the least recently used entry beyond the size bound', async () => {
    const ids = Array.from(
      { length: ORGANIZATION_SSO_STATUS_MAX_ENTRIES + 1 },
      (_, index) => `00000000-0000-4000-8000-${String(index + 1001).padStart(12, '0')}`
    );
    client.organizations.getOrganizationByExternalId.mockImplementation(async (id: string) =>
      makeOrganization(id)
    );

    for (const organizationId of ids) {
      await readOrganizationSsoStatus(organizationId);
    }
    expect(client.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(
      ORGANIZATION_SSO_STATUS_MAX_ENTRIES + 1
    );

    await readOrganizationSsoStatus(ids[0]);
    expect(client.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(
      ORGANIZATION_SSO_STATUS_MAX_ENTRIES + 2
    );
    await readOrganizationSsoStatus(ids[ids.length - 1]);
    expect(client.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(
      ORGANIZATION_SSO_STATUS_MAX_ENTRIES + 2
    );
  });

  test('coalesces concurrent reads for one organization', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000004';
    const { promise: pendingOrganization, resolve } =
      Promise.withResolvers<ReturnType<typeof makeOrganization>>();
    client.organizations.getOrganizationByExternalId.mockReturnValue(pendingOrganization);

    const first = readOrganizationSsoStatus(organizationId);
    const second = readOrganizationSsoStatus(organizationId);
    resolve(makeOrganization('workos_org_4'));

    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ status: expect.objectContaining({ hasConnection: true }) }),
      expect.objectContaining({ status: expect.objectContaining({ hasConnection: true }) }),
    ]);
    expect(client.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(1);
    expect(client.sso.listConnections).toHaveBeenCalledTimes(1);
  });

  test('does not cache thrown errors', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000005';
    client.organizations.getOrganizationByExternalId
      .mockRejectedValueOnce(new Error('WorkOS unavailable'))
      .mockResolvedValueOnce(makeOrganization('workos_org_5'));

    await expect(readOrganizationSsoStatus(organizationId)).rejects.toThrow('WorkOS unavailable');
    await expect(readOrganizationSsoStatus(organizationId)).resolves.toMatchObject({
      status: { hasConnection: true },
    });
    expect(client.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(2);
  });

  test('invalidates cached status for one organization', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000006';
    const otherOrganizationId = '00000000-0000-4000-8000-000000000007';
    client.organizations.getOrganizationByExternalId.mockImplementation(async (id: string) =>
      makeOrganization(id)
    );

    await readOrganizationSsoStatus(organizationId);
    await readOrganizationSsoStatus(otherOrganizationId);
    invalidateOrganizationSsoStatus(organizationId);
    await readOrganizationSsoStatus(organizationId);
    await readOrganizationSsoStatus(otherOrganizationId);

    expect(client.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(3);
  });

  test('does not cache an in-flight read invalidated before it completes', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000008';
    const { promise: pendingOrganization, resolve } =
      Promise.withResolvers<ReturnType<typeof makeOrganization>>();
    client.organizations.getOrganizationByExternalId
      .mockReturnValueOnce(pendingOrganization)
      .mockResolvedValueOnce(makeOrganization('workos_org_8'));

    const first = readOrganizationSsoStatus(organizationId);
    invalidateOrganizationSsoStatus(organizationId);
    resolve(makeOrganization('workos_org_8'));
    await first;

    await expect(readOrganizationSsoStatus(organizationId)).resolves.toMatchObject({
      status: { hasConnection: true },
    });
    expect(client.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(2);
  });
});
