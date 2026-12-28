import { describe, expect, it } from 'vitest';

import { client, member, newSessionID, personal, type Client } from '../helpers';

async function listing(api: Client, query = '') {
  const response = await api.send('GET', `/v1/sessions${query}`);
  expect(response.status).toBe(200);
  return response.json<{
    version: 1;
    items: {
      sessionID: string;
      tenant: { type: string; id: string };
      createdAt: number;
      live: boolean;
    }[];
    cursor: string | null;
  }>();
}

describe('creator session list', () => {
  it('pages only sessions in the authenticated tenant newest first and hides other tenants', async () => {
    const userID = `usr-${crypto.randomUUID()}`;
    const mine = client(personal(userID));
    const org = crypto.randomUUID();
    const organization = client(member(userID, org));
    const otherOrg = crypto.randomUUID();
    const otherOrganization = client(member(userID, otherOrg));
    const stranger = client(member(`usr-${crypto.randomUUID()}`, org));
    const personalA = newSessionID();
    const personalB = newSessionID();
    const orgSession = newSessionID();
    const otherOrgSession = newSessionID();
    const strangerSession = newSessionID();
    for (const [api, id] of [
      [mine, personalA],
      [mine, personalB],
      [organization, orgSession],
      [otherOrganization, otherOrgSession],
      [stranger, strangerSession],
    ] as const) {
      expect((await api.register(id, crypto.randomUUID())).status).toBe(201);
    }

    // A personal grant lists only personal sessions; organization sessions (including former orgs)
    // are never enumerated through a personal grant.
    const all = await listing(mine);
    expect(new Set(all.items.map(item => item.sessionID))).toEqual(new Set([personalA, personalB]));
    expect(all.items.every(item => item.tenant.type === 'user' && item.tenant.id === userID)).toBe(
      true
    );
    expect(all.items[0].createdAt).toBeGreaterThanOrEqual(all.items[1].createdAt);

    const first = await listing(mine, '?limit=1');
    expect(first.items).toHaveLength(1);
    expect(first.items).toEqual(all.items.slice(0, 1));
    expect(first.cursor).toBeTypeOf('string');
    const second = await listing(mine, `?limit=1&cursor=${encodeURIComponent(first.cursor ?? '')}`);
    expect(second.items).toEqual(all.items.slice(1));
    expect(second.cursor).toBeNull();

    // Organization grants are scoped strictly to their own organization tenant.
    const orgList = await listing(organization);
    expect(orgList.items.map(item => item.sessionID)).toEqual([orgSession]);
    expect(orgList.items[0]).toMatchObject({
      tenant: { type: 'organization', id: org },
      live: false,
    });
    expect((await listing(otherOrganization)).items.map(item => item.sessionID)).toEqual([
      otherOrgSession,
    ]);
    expect((await listing(stranger)).items.map(item => item.sessionID)).toEqual([strangerSession]);

    expect((await mine.remove(personalA)).status).toBe(200);
    expect((await listing(mine)).items.map(item => item.sessionID)).toEqual([personalB]);
  });

  it.each(['?limit=0', '?limit=101', '?cursor=bad', '?cursor=e30='])(
    'rejects invalid pagination %s',
    async query => {
      const api = client(personal(`usr-${crypto.randomUUID()}`));
      expect((await api.send('GET', `/v1/sessions${query}`)).status).toBe(400);
    }
  );
});
