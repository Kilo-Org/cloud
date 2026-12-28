import { createCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import type { Organization, User } from '@kilocode/db/schema';
import {
  ORG_GROUP_MEMBER_SEARCH_MAX_LIMIT,
  searchOrganizationGroupMembers,
} from './organization-group-member-search';

async function organizationWithOwner(): Promise<{ organization: Organization; owner: User }> {
  const owner = await insertTestUser({ google_user_name: 'Olive Owner' });
  const organization = await createOrganization(`Group Members ${crypto.randomUUID()}`, owner.id);
  return { organization, owner };
}

async function memberOf(organization: Organization, userData: Partial<User>): Promise<User> {
  const user = await insertTestUser(userData);
  await addUserToOrganization(organization.id, user.id, 'member');
  return user;
}

describe('searchOrganizationGroupMembers', () => {
  it('returns only id, name and email for active non-bot members of the organization', async () => {
    const { organization, owner } = await organizationWithOwner();
    const amira = await memberOf(organization, {
      google_user_name: 'Amira Patel',
      google_user_email: 'amira.patel@example.com',
    });
    await memberOf(organization, {
      google_user_name: 'Amira Bot',
      google_user_email: 'amira.bot@example.com',
      is_bot: true,
    });
    const { organization: elsewhere } = await organizationWithOwner();
    await memberOf(elsewhere, {
      google_user_name: 'Amira Elsewhere',
      google_user_email: 'amira.elsewhere@example.com',
    });

    const byName = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'amira',
    });
    expect(byName).toEqual({
      members: [{ id: amira.id, name: 'Amira Patel', email: 'amira.patel@example.com' }],
      hasMore: false,
    });
    expect(Object.keys(byName.members[0] ?? {}).sort()).toEqual(['email', 'id', 'name']);

    const byEmail = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'amira.patel@example.com',
    });
    expect(byEmail.members.map(member => member.id)).toEqual([amira.id]);

    const ownerMatch = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'olive',
    });
    expect(ownerMatch.members.map(member => member.id)).toEqual([owner.id]);
  });

  it('matches accented names from either spelling', async () => {
    const { organization } = await organizationWithOwner();
    // Neither email contains either searched name, so these matches can only
    // come from folding the name column rather than from an unaccented email.
    const anais = await memberOf(organization, {
      google_user_name: 'Anaís Núñez',
      google_user_email: 'member-1@example.com',
    });
    const oscar = await memberOf(organization, {
      google_user_name: 'Oscar Plaza',
      google_user_email: 'member-2@example.com',
    });

    const byUnaccentedSurname = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'nunez',
    });
    expect(byUnaccentedSurname.members.map(member => member.id)).toEqual([anais.id]);

    const byUnaccentedGivenName = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'anais',
    });
    expect(byUnaccentedGivenName.members.map(member => member.id)).toEqual([anais.id]);

    const byAccentedQuery = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'ÓSCAR',
    });
    expect(byAccentedQuery.members.map(member => member.id)).toEqual([oscar.id]);

    const byAccentedSurname = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'núñez',
    });
    expect(byAccentedSurname.members.map(member => member.id)).toEqual([anais.id]);
  });

  it('folds uppercase Greek final sigma the same way in SQL and the query', async () => {
    const { organization } = await organizationWithOwner();
    // JavaScript lowercases the final Σ to ς, while PostgreSQL lower() maps it
    // to σ. The stored name must still match both lowercase and uppercase
    // queries that end in a sigma.
    const greek = await memberOf(organization, {
      google_user_name: 'ΓΙΩΡΓΟΣ',
      google_user_email: 'member-greek@example.com',
    });

    const byLowercase = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'γιωργος',
    });
    expect(byLowercase.members.map(member => member.id)).toEqual([greek.id]);

    const byUppercase = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'ΓΙΩΡΓΟΣ',
    });
    expect(byUppercase.members.map(member => member.id)).toEqual([greek.id]);
  });

  it('folds non-Latin combining marks the same way in SQL and the query', async () => {
    const { organization } = await organizationWithOwner();
    // The Arabic name carries a fatha and the kana name a voiced sound mark;
    // NFKD leaves both marks in place, so the SQL column must strip the same
    // marks the JS query does.
    const arabic = await memberOf(organization, {
      google_user_name: 'سَلَام كريم',
      google_user_email: 'member-arabic@example.com',
    });
    const kana = await memberOf(organization, {
      google_user_name: 'ガス 太郎',
      google_user_email: 'member-kana@example.com',
    });
    // U+0358 is a combining mark that `\p{Diacritic}` does not match. The JS
    // fold keeps it, so the SQL fold must keep it too rather than matching a
    // query that omits it.
    const preserved = await memberOf(organization, {
      google_user_name: 'Q\u0358X',
      google_user_email: 'member-mark@example.com',
    });

    const byArabic = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'سلام',
    });
    expect(byArabic.members.map(member => member.id)).toEqual([arabic.id]);

    const byKana = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'カス',
    });
    expect(byKana.members.map(member => member.id)).toEqual([kana.id]);

    const byKanaWithVoicedMark = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'ガス',
    });
    expect(byKanaWithVoicedMark.members.map(member => member.id)).toEqual([kana.id]);

    const withoutMark = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'qx',
    });
    expect(withoutMark).toEqual({ members: [], hasMore: false });

    const withMark = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'q\u0358x',
    });
    expect(withMark.members.map(member => member.id)).toEqual([preserved.id]);
  });

  it('treats LIKE wildcards in the query as literal characters', async () => {
    const { organization } = await organizationWithOwner();
    const percent = await memberOf(organization, {
      google_user_name: 'J% Literal',
      google_user_email: 'jpercent@example.com',
    });
    const underscore = await memberOf(organization, {
      google_user_name: 'J_ Literal',
      google_user_email: 'junderscore@example.com',
    });
    const backslash = await memberOf(organization, {
      google_user_name: 'J\\ Literal',
      google_user_email: 'jbackslash@example.com',
    });

    const percentMatch = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'J%',
    });
    const underscoreMatch = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'J_',
    });
    const backslashMatch = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'J\\',
    });
    expect(percentMatch.members).toEqual([
      { id: percent.id, name: 'J% Literal', email: 'jpercent@example.com' },
    ]);
    expect(underscoreMatch.members).toEqual([
      { id: underscore.id, name: 'J_ Literal', email: 'junderscore@example.com' },
    ]);
    expect(backslashMatch.members).toEqual([
      { id: backslash.id, name: 'J\\ Literal', email: 'jbackslash@example.com' },
    ]);
  });

  it('caps the answer and reports hasMore', async () => {
    const { organization } = await organizationWithOwner();
    for (let index = 0; index <= ORG_GROUP_MEMBER_SEARCH_MAX_LIMIT; index += 1) {
      await memberOf(organization, {
        google_user_name: `Zed ${String(index).padStart(2, '0')}`,
        google_user_email: `zed-${index}@example.com`,
      });
    }

    const capped = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'zed',
    });
    expect(capped.members).toHaveLength(ORG_GROUP_MEMBER_SEARCH_MAX_LIMIT);
    expect(capped.members[0]?.name).toBe('Zed 00');
    expect(capped.hasMore).toBe(true);

    const smaller = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'zed',
      limit: 2,
    });
    expect(smaller.members.map(member => member.name)).toEqual(['Zed 00', 'Zed 01']);
    expect(smaller.hasMore).toBe(true);

    const tooLarge = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'zed',
      limit: ORG_GROUP_MEMBER_SEARCH_MAX_LIMIT + 100,
    });
    expect(tooLarge.members).toHaveLength(ORG_GROUP_MEMBER_SEARCH_MAX_LIMIT);
    expect(tooLarge.hasMore).toBe(true);
  });

  it('pages through ordered matches with an offset', async () => {
    const { organization } = await organizationWithOwner();
    for (let index = 0; index < 5; index += 1) {
      await memberOf(organization, {
        google_user_name: `Zed ${String(index).padStart(2, '0')}`,
        google_user_email: `zed-page-${index}@example.com`,
      });
    }

    const first = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'zed',
      limit: 2,
    });
    expect(first.members.map(member => member.name)).toEqual(['Zed 00', 'Zed 01']);
    expect(first.hasMore).toBe(true);

    const second = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'zed',
      limit: 2,
      offset: 2,
    });
    expect(second.members.map(member => member.name)).toEqual(['Zed 02', 'Zed 03']);
    expect(second.hasMore).toBe(true);

    const third = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'zed',
      limit: 2,
      offset: 4,
    });
    expect(third.members.map(member => member.name)).toEqual(['Zed 04']);
    expect(third.hasMore).toBe(false);

    const pastTheEnd = await searchOrganizationGroupMembers({
      organizationId: organization.id,
      query: 'zed',
      limit: 2,
      offset: 10,
    });
    expect(pastTheEnd).toEqual({ members: [], hasMore: false });
  });

  it('allows owners and admins but refuses ordinary members through the router', async () => {
    const { organization, owner } = await organizationWithOwner();
    const member = await memberOf(organization, {
      google_user_name: 'Morgan Member',
      google_user_email: 'morgan.member@example.com',
    });

    const ownerCaller = await createCallerForUser(owner.id);
    await expect(
      ownerCaller.organizations.groups.searchMembers({
        organizationId: organization.id,
        query: 'morgan',
      })
    ).resolves.toEqual({
      members: [{ id: member.id, name: 'Morgan Member', email: 'morgan.member@example.com' }],
      hasMore: false,
    });
    await expect(
      ownerCaller.organizations.groups.searchMembers({
        organizationId: organization.id,
        query: 'morgan',
        offset: 1,
      })
    ).resolves.toEqual({ members: [], hasMore: false });

    const memberCaller = await createCallerForUser(member.id);
    await expect(
      memberCaller.organizations.groups.searchMembers({
        organizationId: organization.id,
        query: 'morgan',
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
