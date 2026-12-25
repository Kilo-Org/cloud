import { eq } from 'drizzle-orm';
import { organizations, type Organization, type User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  findOrganizationMembers,
  ORGANIZATION_MEMBER_SEARCH_LIMIT,
  OrganizationMemberSearchEmailSchema,
  OrganizationMemberSearchQuerySchema,
} from './organization-member-search';

async function memberOf(organization: Organization, userData: Partial<User>): Promise<User> {
  const user = await insertTestUser(userData);
  await addUserToOrganization(organization.id, user.id, 'member');
  return user;
}

async function organizationWithOwner(): Promise<{ organization: Organization; owner: User }> {
  const owner = await insertTestUser({ google_user_name: 'Olive Owner' });
  const organization = await createOrganization(`Org ${crypto.randomUUID()}`, owner.id);
  return { organization, owner };
}

const names = (members: { name: string }[] | null) => members?.map(member => member.name);

function mockSelectResult(result: () => Promise<unknown>) {
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: result,
  };
  return chain as unknown as ReturnType<typeof db.select>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('findOrganizationMembers', () => {
  describe('who may search', () => {
    it('lets a direct member search', async () => {
      const { organization, owner } = await organizationWithOwner();
      const searcher = await memberOf(organization, { google_user_name: 'Sam Searcher' });

      expect(
        names(await findOrganizationMembers(searcher.id, organization.id, { query: 'ol' }))
      ).toEqual(['Olive Owner']);
      expect(await findOrganizationMembers(owner.id, organization.id, { query: 'sa' })).not.toBe(
        null
      );
    });

    it('refuses a person with no membership', async () => {
      const { organization } = await organizationWithOwner();
      const outsider = await insertTestUser();

      expect(await findOrganizationMembers(outsider.id, organization.id, { query: 'ol' })).toBe(
        null
      );
    });

    it('refuses a Kilo admin who is not a member', async () => {
      const { organization } = await organizationWithOwner();
      const kiloAdmin = await insertTestUser({ is_admin: true });

      expect(await findOrganizationMembers(kiloAdmin.id, organization.id, { query: 'ol' })).toBe(
        null
      );
    });

    it('refuses an owner of the parent organization who is not in the child', async () => {
      const { organization: parent, owner: parentOwner } = await organizationWithOwner();
      const { organization: child } = await organizationWithOwner();
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));

      expect(await findOrganizationMembers(parentOwner.id, child.id, { query: 'ol' })).toBe(null);
    });

    it('refuses a blocked member', async () => {
      const { organization } = await organizationWithOwner();
      const blocked = await memberOf(organization, {
        blocked_at: new Date().toISOString(),
        blocked_reason: 'test',
      });

      expect(await findOrganizationMembers(blocked.id, organization.id, { query: 'ol' })).toBe(
        null
      );
    });

    it('refuses a member of a deleted organization', async () => {
      const { organization, owner } = await organizationWithOwner();
      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, organization.id));

      expect(await findOrganizationMembers(owner.id, organization.id, { query: 'ol' })).toBe(null);
    });

    it('prefers the membership error when both queries reject and member rows reject first', async () => {
      const membership = deferred<boolean>();
      const rows = deferred<unknown[]>();
      const selectSpy = jest
        .spyOn(db, 'select')
        .mockImplementationOnce(() =>
          mockSelectResult(() => membership.promise as Promise<unknown>)
        )
        .mockImplementationOnce(() => mockSelectResult(() => rows.promise));
      try {
        const result = findOrganizationMembers('searcher-1', 'org-1', { query: 'ol' });
        rows.reject(new Error('member rows failed'));
        await Promise.resolve();
        membership.reject(new Error('membership check failed'));

        await expect(result).rejects.toThrow('membership check failed');
      } finally {
        selectSpy.mockRestore();
      }
    });

    it('returns null for a non-member even when the member rows query rejects first', async () => {
      const membership = deferred<unknown[]>();
      const rows = deferred<unknown[]>();
      const selectSpy = jest
        .spyOn(db, 'select')
        .mockImplementationOnce(() =>
          mockSelectResult(() => membership.promise as Promise<unknown>)
        )
        .mockImplementationOnce(() => mockSelectResult(() => rows.promise));
      try {
        const result = findOrganizationMembers('searcher-1', 'org-1', { query: 'ol' });
        rows.reject(new Error('member rows failed'));
        await Promise.resolve();
        membership.resolve([]);

        await expect(result).resolves.toBe(null);
      } finally {
        selectSpy.mockRestore();
      }
    });

    it('rethrows the membership error when member rows succeed', async () => {
      const selectSpy = jest
        .spyOn(db, 'select')
        .mockImplementationOnce(() =>
          mockSelectResult(() => Promise.reject(new Error('membership check failed')))
        )
        .mockImplementationOnce(() => mockSelectResult(() => Promise.resolve([])));
      try {
        await expect(
          findOrganizationMembers('searcher-1', 'org-1', { query: 'ol' })
        ).rejects.toThrow('membership check failed');
      } finally {
        selectSpy.mockRestore();
      }
    });

    it('rethrows the member rows error when the searcher is an active member', async () => {
      const membership = deferred<unknown[]>();
      const selectSpy = jest
        .spyOn(db, 'select')
        .mockImplementationOnce(() =>
          mockSelectResult(() => membership.promise as Promise<unknown>)
        )
        .mockImplementationOnce(() =>
          mockSelectResult(() => Promise.reject(new Error('member rows failed')))
        );
      try {
        const result = findOrganizationMembers('searcher-1', 'org-1', { query: 'ol' });
        membership.resolve([{ id: 'membership-1' }]);

        await expect(result).rejects.toThrow('member rows failed');
      } finally {
        selectSpy.mockRestore();
      }
    });
  });

  describe('search', () => {
    it('matches a case-insensitive prefix of any word, not the middle of one', async () => {
      const { organization, owner } = await organizationWithOwner();
      await memberOf(organization, { google_user_name: 'Jessica Alvarez' });
      await memberOf(organization, { google_user_name: 'Ana Jessup' });
      await memberOf(organization, { google_user_name: 'Majesty Tic' });

      expect(
        names(await findOrganizationMembers(owner.id, organization.id, { query: 'JES' }))
      ).toEqual(['Ana Jessup', 'Jessica Alvarez']);
    });

    it('returns only id, name and image, with a missing or invalid image as null', async () => {
      const { organization, owner } = await organizationWithOwner();
      const withImage = await memberOf(organization, {
        google_user_name: 'Pat Picture',
        google_user_image_url: 'https://example.com/pat.png',
      });
      const withoutImage = await memberOf(organization, {
        google_user_name: 'Pat Plain',
        google_user_image_url: '',
      });
      const withInvalidImage = await memberOf(organization, {
        google_user_name: 'Pat Private',
        google_user_image_url: 'https://127.0.0.1/avatar.png',
      });
      const withHttpImage = await memberOf(organization, {
        google_user_name: 'Pat Insecure',
        google_user_image_url: 'http://example.com/pat.png',
      });

      expect(await findOrganizationMembers(owner.id, organization.id, { query: 'pat' })).toEqual([
        { id: withHttpImage.id, name: 'Pat Insecure', image_url: null },
        { id: withImage.id, name: 'Pat Picture', image_url: 'https://example.com/pat.png' },
        { id: withoutImage.id, name: 'Pat Plain', image_url: null },
        { id: withInvalidImage.id, name: 'Pat Private', image_url: null },
      ]);
    });

    it('leaves out bots, blocked accounts and other organizations', async () => {
      const { organization, owner } = await organizationWithOwner();
      const { organization: elsewhere } = await organizationWithOwner();
      await memberOf(organization, { google_user_name: 'Robin Active' });
      await memberOf(organization, { google_user_name: 'Robin Bot', is_bot: true });
      await memberOf(organization, {
        google_user_name: 'Robin Blocked',
        blocked_at: new Date().toISOString(),
      });
      await memberOf(organization, {
        google_user_name: 'Robin Reason',
        blocked_reason: 'abuse',
      });
      await memberOf(elsewhere, { google_user_name: 'Robin Elsewhere' });

      expect(
        names(await findOrganizationMembers(owner.id, organization.id, { query: 'rob' }))
      ).toEqual(['Robin Active']);
    });

    it('never matches or returns a name holding an address', async () => {
      const { organization, owner } = await organizationWithOwner();
      await memberOf(organization, { google_user_name: 'kim@example.com' });
      await memberOf(organization, { google_user_name: 'kim＠example.com' });
      await memberOf(organization, { google_user_name: 'Kim Real' });

      expect(
        names(await findOrganizationMembers(owner.id, organization.id, { query: 'kim' }))
      ).toEqual(['Kim Real']);
      expect(
        await findOrganizationMembers(owner.id, organization.id, { query: 'example.com' })
      ).toEqual([]);
    });

    it('never returns an empty or blank name', async () => {
      const { organization, owner } = await organizationWithOwner();
      const empty = await memberOf(organization, { google_user_name: '' });
      const blank = await memberOf(organization, { google_user_name: '   ' });

      expect(
        await findOrganizationMembers(owner.id, organization.id, { memberId: empty.id })
      ).toEqual([]);
      expect(
        await findOrganizationMembers(owner.id, organization.id, { memberId: blank.id })
      ).toEqual([]);
    });

    it('treats %, _ and \\ in the query as literal characters', async () => {
      const { organization, owner } = await organizationWithOwner();
      await memberOf(organization, { google_user_name: 'Jade Wildcard' });
      await memberOf(organization, { google_user_name: 'J_ Literal' });
      await memberOf(organization, { google_user_name: 'J\\ Backslash' });

      expect(await findOrganizationMembers(owner.id, organization.id, { query: 'J%' })).toEqual([]);
      expect(
        names(await findOrganizationMembers(owner.id, organization.id, { query: 'J_' }))
      ).toEqual(['J_ Literal']);
      expect(
        names(await findOrganizationMembers(owner.id, organization.id, { query: 'J\\' }))
      ).toEqual(['J\\ Backslash']);
    });

    it(`answers at most ${ORGANIZATION_MEMBER_SEARCH_LIMIT}, ordered by name`, async () => {
      const { organization, owner } = await organizationWithOwner();
      const all = Array.from({ length: 12 }, (_, i) => `Lee ${String(i).padStart(2, '0')}`);
      for (const name of [...all].reverse()) {
        await memberOf(organization, { google_user_name: name });
      }

      expect(
        names(await findOrganizationMembers(owner.id, organization.id, { query: 'lee' }))
      ).toEqual(all.slice(0, ORGANIZATION_MEMBER_SEARCH_LIMIT));
    });
  });

  describe('lookup by exact email', () => {
    it('matches an active direct member case-insensitively and hides outsiders, bots, blocked, and non-searchable names', async () => {
      const { organization, owner } = await organizationWithOwner();
      const { organization: elsewhere } = await organizationWithOwner();
      const denis = await memberOf(organization, {
        google_user_name: 'ddupeyron',
        google_user_email: 'ddupeyron@anaconda.test',
        google_user_image_url: 'https://example.com/denis.png',
      });
      await memberOf(organization, {
        google_user_name: 'Email Bot',
        google_user_email: 'bot@anaconda.test',
        is_bot: true,
      });
      await memberOf(organization, {
        google_user_name: 'Blocked Member',
        google_user_email: 'blocked@anaconda.test',
        blocked_at: new Date().toISOString(),
      });
      await memberOf(organization, {
        google_user_name: 'unsearchable@anaconda.test',
        google_user_email: 'unsearchable@anaconda.test',
      });
      await memberOf(elsewhere, {
        google_user_name: 'Outside Person',
        google_user_email: 'outside@anaconda.test',
      });

      expect(
        await findOrganizationMembers(owner.id, organization.id, {
          email: ' DDUPEYRON@ANACONDA.TEST ',
        })
      ).toEqual([{ id: denis.id, name: 'ddupeyron', image_url: 'https://example.com/denis.png' }]);
      expect(
        await findOrganizationMembers(owner.id, organization.id, {
          email: 'ddupeyron+alias@anaconda.test',
        })
      ).toEqual([]);
      expect(
        await findOrganizationMembers(owner.id, organization.id, { email: 'bot@anaconda.test' })
      ).toEqual([]);
      expect(
        await findOrganizationMembers(owner.id, organization.id, { email: 'blocked@anaconda.test' })
      ).toEqual([]);
      expect(
        await findOrganizationMembers(owner.id, organization.id, {
          email: 'unsearchable@anaconda.test',
        })
      ).toEqual([]);
      expect(
        await findOrganizationMembers(owner.id, organization.id, { email: 'outside@anaconda.test' })
      ).toEqual([]);
    });

    it('refuses a non-member searcher on email lookup', async () => {
      const { organization } = await organizationWithOwner();
      await memberOf(organization, {
        google_user_name: 'Denis Dupeyron',
        google_user_email: 'ddupeyron-refuse@anaconda.test',
      });
      const outsider = await insertTestUser();

      expect(
        await findOrganizationMembers(outsider.id, organization.id, {
          email: 'ddupeyron-refuse@anaconda.test',
        })
      ).toBe(null);
    });
  });

  describe('resolve by id', () => {
    it('confirms an active member and nobody else', async () => {
      const { organization, owner } = await organizationWithOwner();
      const { organization: elsewhere } = await organizationWithOwner();
      const member = await memberOf(organization, { google_user_name: 'Morgan Member' });
      const blocked = await memberOf(organization, {
        google_user_name: 'Morgan Blocked',
        blocked_at: new Date().toISOString(),
      });
      const outsider = await memberOf(elsewhere, { google_user_name: 'Morgan Outside' });

      expect(
        await findOrganizationMembers(owner.id, organization.id, { memberId: member.id })
      ).toEqual([
        { id: member.id, name: 'Morgan Member', image_url: member.google_user_image_url },
      ]);
      expect(
        await findOrganizationMembers(owner.id, organization.id, { memberId: blocked.id })
      ).toEqual([]);
      expect(
        await findOrganizationMembers(owner.id, organization.id, { memberId: outsider.id })
      ).toEqual([]);
    });
  });
});

describe('OrganizationMemberSearchQuerySchema', () => {
  it.each([
    ['  jo  ', 'jo'],
    ['x'.repeat(100), 'x'.repeat(100)],
  ])('accepts %j as %j', (query, expected) => {
    expect(OrganizationMemberSearchQuerySchema.parse(query)).toBe(expected);
  });

  it.each(['', 'j', '  j  ', 'x'.repeat(101)])('refuses %j', query => {
    expect(OrganizationMemberSearchQuerySchema.safeParse(query).success).toBe(false);
  });
});

describe('OrganizationMemberSearchEmailSchema', () => {
  it.each([
    ['  Denis@Example.COM  ', 'denis@example.com'],
    ['d.dupeyron+work@anaconda.com', 'd.dupeyron+work@anaconda.com'],
  ])('accepts %j as %j', (email, expected) => {
    expect(OrganizationMemberSearchEmailSchema.parse(email)).toBe(expected);
  });

  it.each(['', 'denis', 'denis@', '@anaconda.com', 'denis@localhost', 'a b@example.com'])(
    'refuses %j',
    email => {
      expect(OrganizationMemberSearchEmailSchema.safeParse(email).success).toBe(false);
    }
  );
});
