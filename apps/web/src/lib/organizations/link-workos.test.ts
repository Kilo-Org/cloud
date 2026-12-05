import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { and, eq } from 'drizzle-orm';
import { organizations, uts_web_authority_outbox } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { linkWorkos } from './link-workos';

jest.mock('@/lib/workos', () => ({
  getWorkOsClient: async () => ({
    organizations: {
      getOrganization: (id: string) => mockGetOrganization(id),
      updateOrganization: (input: unknown) => mockUpdateOrganization(input),
    },
  }),
}));

const mockGetOrganization =
  jest.fn<(id: string) => Promise<{ id: string; externalId: string | null }>>();
const mockUpdateOrganization = jest.fn<(input: unknown) => Promise<unknown>>();

const initialScrub = process.env.UTS_WEB_AUTHORITY_SCRUB;
const initialOutbox = process.env.UTS_WEB_AUTHORITY_OUTBOX;

beforeAll(async () => {
  // The legacy pair enables the authority outbox; the copy switch also enables it and drags in
  // unrelated config.
  process.env.UTS_WEB_AUTHORITY_SCRUB = 'on';
  process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
});

afterAll(async () => {
  if (initialScrub === undefined) delete process.env.UTS_WEB_AUTHORITY_SCRUB;
  else process.env.UTS_WEB_AUTHORITY_SCRUB = initialScrub;
  if (initialOutbox === undefined) delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
  else process.env.UTS_WEB_AUTHORITY_OUTBOX = initialOutbox;
  await cleanupDbForTest();
});

async function seedOrganization(name: string, ssoDomain: string | null = null) {
  const owner = await insertTestUser();
  const organization = await createTestOrganization(name, owner.id, 0);
  if (ssoDomain !== null)
    await db
      .update(organizations)
      .set({ sso_domain: ssoDomain })
      .where(eq(organizations.id, organization.id));
  return { id: organization.id, ownerId: owner.id };
}

async function ssoEvents(subject: string) {
  return db
    .select({ body: uts_web_authority_outbox.body })
    .from(uts_web_authority_outbox)
    .where(
      and(
        eq(uts_web_authority_outbox.stream, 'organization'),
        eq(uts_web_authority_outbox.subject, subject),
        eq(uts_web_authority_outbox.kind, 'sso-organization')
      )
    );
}

describe('linkWorkos', () => {
  beforeEach(() => {
    mockGetOrganization.mockClear();
    mockUpdateOrganization.mockClear();
  });

  it('moves the WorkOS organization and syncs the SSO tie of both organizations', async () => {
    const target = await seedOrganization(`Link target ${crypto.randomUUID()}`, 'target.test');
    const previous = await seedOrganization(
      `Link previous ${crypto.randomUUID()}`,
      'previous.test'
    );
    mockGetOrganization.mockResolvedValue({ id: 'org_workos', externalId: previous.id });

    await expect(linkWorkos(target.id, 'org_workos')).resolves.toEqual({
      id: 'org_workos',
      previousExternalId: previous.id,
    });

    expect(mockUpdateOrganization).toHaveBeenCalledWith({
      organization: 'org_workos',
      externalId: target.id,
    });
    expect((await ssoEvents(previous.id)).map(row => row.body)).toEqual([
      {
        actor: 'system:link-workos',
        domain: null,
        released: true,
        workosOrganizationId: 'org_workos',
      },
    ]);
    expect((await ssoEvents(target.id)).map(row => row.body)).toEqual([
      {
        actor: 'system:link-workos',
        domain: 'target.test',
        released: false,
        workosOrganizationId: 'org_workos',
      },
    ]);
  });

  it('syncs only the target when the WorkOS organization had no app organization', async () => {
    const target = await seedOrganization(`Link fresh ${crypto.randomUUID()}`);
    mockGetOrganization.mockResolvedValue({ id: 'org_workos_new', externalId: null });

    await expect(linkWorkos(target.id, 'org_workos_new')).resolves.toEqual({
      id: 'org_workos_new',
      previousExternalId: null,
    });

    expect((await ssoEvents(target.id)).map(row => row.body)).toEqual([
      {
        actor: 'system:link-workos',
        domain: null,
        released: false,
        workosOrganizationId: 'org_workos_new',
      },
    ]);
  });

  it('changes nothing for an organization that no longer exists', async () => {
    await expect(linkWorkos(crypto.randomUUID(), 'org_workos_orphan')).resolves.toBeNull();
    expect(mockGetOrganization).not.toHaveBeenCalled();
    expect(mockUpdateOrganization).not.toHaveBeenCalled();
  });
});
