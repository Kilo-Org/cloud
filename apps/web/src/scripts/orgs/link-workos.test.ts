import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import type * as LinkWorkosModule from '@/lib/organizations/link-workos';
import type * as WorkOsOrganizationLinkModule from '@/lib/organizations/workos-organization-link';
import type * as LinkWorkosScriptModule from './link-workos';

const linkWorkosMock = jest.fn<(organizationId: string, workosOrgId: string) => Promise<boolean>>();
const linkWorkOsOrganizationMock =
  jest.fn<(organizationId: string, workosOrgId: string) => Promise<void>>();

jest.mock('@/lib/organizations/link-workos', () => {
  class LinkWorkosRefused extends Error {
    constructor(
      readonly reason: string,
      message: string
    ) {
      super(message);
      this.name = 'LinkWorkosRefused';
    }
  }
  return {
    LinkWorkosRefused,
    linkWorkos: (organizationId: string, workosOrgId: string) =>
      linkWorkosMock(organizationId, workosOrgId),
  };
});

jest.mock('@/lib/organizations/workos-organization-link', () => {
  class WorkOsOrganizationLinkError extends Error {}
  return {
    WorkOsOrganizationLinkError,
    linkWorkOsOrganization: (organizationId: string, workosOrgId: string) =>
      linkWorkOsOrganizationMock(organizationId, workosOrgId),
  };
});

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const WORKOS_ORG_ID = 'org_workos_test';

let run: typeof LinkWorkosScriptModule.run;
let LinkWorkosRefused: typeof LinkWorkosModule.LinkWorkosRefused;
let WorkOsOrganizationLinkError: typeof WorkOsOrganizationLinkModule.WorkOsOrganizationLinkError;

beforeAll(async () => {
  ({ run } = await import('./link-workos'));
  ({ LinkWorkosRefused } = await import('@/lib/organizations/link-workos'));
  ({ WorkOsOrganizationLinkError } = await import('@/lib/organizations/workos-organization-link'));
});

describe('link-workos script run outcomes', () => {
  let errorSpy: jest.SpiedFunction<typeof console.error>;
  let logSpy: jest.SpiedFunction<typeof console.log>;
  let exitSpy: jest.SpiedFunction<typeof process.exit>;

  beforeEach(() => {
    linkWorkosMock.mockReset();
    linkWorkOsOrganizationMock.mockReset();
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    expect(exitSpy).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  test.each([
    { organizationId: '', workosOrgId: WORKOS_ORG_ID, label: 'missing organization id' },
    { organizationId: ORGANIZATION_ID, workosOrgId: '', label: 'missing WorkOS organization id' },
  ])('returns exit code 1 and logs usage for $label', async ({ organizationId, workosOrgId }) => {
    const outcome = await run(organizationId, workosOrgId);

    expect(outcome).toEqual({ exitCode: 1 });
    expect(errorSpy).toHaveBeenCalledWith(
      'Usage: pnpm script src/scripts/orgs/link-workos.ts <organization_id> <workos_org_id>'
    );
    expect(linkWorkosMock).not.toHaveBeenCalled();
    expect(linkWorkOsOrganizationMock).not.toHaveBeenCalled();
  });

  test('returns exit code 1 when the organization is not found', async () => {
    linkWorkosMock.mockResolvedValue(false);

    const outcome = await run(ORGANIZATION_ID, WORKOS_ORG_ID);

    expect(outcome).toEqual({ exitCode: 1 });
    expect(errorSpy).toHaveBeenCalledWith('Organization not found:', ORGANIZATION_ID);
    expect(linkWorkosMock).toHaveBeenCalledWith(ORGANIZATION_ID, WORKOS_ORG_ID);
    expect(linkWorkOsOrganizationMock).not.toHaveBeenCalled();
  });

  test('returns exit code 1 and logs refused link errors', async () => {
    const error = new LinkWorkosRefused('binding_conflict', 'binding conflict message');
    linkWorkosMock.mockRejectedValue(error);

    const outcome = await run(ORGANIZATION_ID, WORKOS_ORG_ID);

    expect(outcome).toEqual({ exitCode: 1 });
    expect(errorSpy).toHaveBeenCalledWith('binding conflict message');
    expect(linkWorkOsOrganizationMock).not.toHaveBeenCalled();
  });

  test('returns exit code 1 and logs WorkOS organization link errors', async () => {
    const error = new WorkOsOrganizationLinkError('organization already linked');
    linkWorkosMock.mockResolvedValue(true);
    linkWorkOsOrganizationMock.mockRejectedValue(error);

    const outcome = await run(ORGANIZATION_ID, WORKOS_ORG_ID);

    expect(outcome).toEqual({ exitCode: 1 });
    expect(errorSpy).toHaveBeenCalledWith('organization already linked');
    expect(linkWorkosMock).toHaveBeenCalledWith(ORGANIZATION_ID, WORKOS_ORG_ID);
    expect(linkWorkOsOrganizationMock).toHaveBeenCalledWith(ORGANIZATION_ID, WORKOS_ORG_ID);
  });

  test('rethrows unexpected linkWorkos errors unchanged', async () => {
    const error = new Error('database unavailable');
    linkWorkosMock.mockRejectedValue(error);

    await expect(run(ORGANIZATION_ID, WORKOS_ORG_ID)).rejects.toBe(error);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(linkWorkOsOrganizationMock).not.toHaveBeenCalled();
  });

  test('rethrows unexpected linkWorkOsOrganization errors unchanged', async () => {
    const error = new Error('database unavailable');
    linkWorkosMock.mockResolvedValue(true);
    linkWorkOsOrganizationMock.mockRejectedValue(error);

    await expect(run(ORGANIZATION_ID, WORKOS_ORG_ID)).rejects.toBe(error);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('logs success and resolves undefined after linking', async () => {
    linkWorkosMock.mockResolvedValue(true);
    linkWorkOsOrganizationMock.mockResolvedValue(undefined);

    const outcome = await run(ORGANIZATION_ID, WORKOS_ORG_ID);

    expect(outcome).toBeUndefined();
    expect(linkWorkosMock).toHaveBeenCalledWith(ORGANIZATION_ID, WORKOS_ORG_ID);
    expect(linkWorkOsOrganizationMock).toHaveBeenCalledWith(ORGANIZATION_ID, WORKOS_ORG_ID);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(
      'Successfully linked WorkOS organization to local organization'
    );
  });
});
