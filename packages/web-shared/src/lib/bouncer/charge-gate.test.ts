import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockConfigState = { bouncerUrl: 'https://bouncer.example.com' as string | null };

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get BOUNCER_URL() {
    return mockConfigState.bouncerUrl;
  },
}));

import type * as ChargeGate from './charge-gate';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { organization_sso_domains, organizations } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';

let decideCheckoutCharge: typeof ChargeGate.decideCheckoutCharge;

beforeAll(() => {
  ({ decideCheckoutCharge } = jest.requireActual<typeof ChargeGate>('./charge-gate'));
});

const mockFetch = jest.fn() as jest.MockedFunction<typeof fetch>;

beforeEach(() => {
  // Both apps install the auth in `instrumentation.ts`; this test does the same so the request
  // carries its route's token.
  globalThis.__kilocodeBouncerAuth = {
    headers: async ({ scope }) => ({ authorization: `Bearer token-for-${scope}` }),
    refused: () => undefined,
    prime: () => undefined,
  };
  mockFetch.mockReset();
  mockFetch.mockResolvedValue(Response.json({ enforced: false, flags: [] }));
  global.fetch = mockFetch;
});

afterEach(() => {
  globalThis.__kilocodeBouncerAuth = undefined;
});

function lastRequestBody(): Record<string, unknown> {
  const body = mockFetch.mock.calls[0]?.[1]?.body;
  if (typeof body !== 'string') throw new Error('expected a string request body');
  return JSON.parse(body) as Record<string, unknown>;
}

async function childOfParent(facts: { ssoDomain?: string; freeTrialEndAt?: string }) {
  const owner = await insertTestUser(
    facts.ssoDomain
      ? { google_user_email: `owner-${crypto.randomUUID()}@${facts.ssoDomain}` }
      : undefined
  );
  const member = await insertTestUser(
    facts.ssoDomain
      ? { google_user_email: `member-${crypto.randomUUID()}@${facts.ssoDomain}` }
      : undefined
  );
  const parent = await createTestOrganization('Parent Org', owner.id, 100_000);
  const child = await createTestOrganization('Child Org', owner.id, 5_000, undefined, false);
  if (facts.freeTrialEndAt) {
    await db
      .update(organizations)
      .set({ free_trial_end_at: facts.freeTrialEndAt })
      .where(eq(organizations.id, parent.id));
  }
  if (facts.ssoDomain) {
    await db.insert(organization_sso_domains).values({
      organization_id: parent.id,
      domain: facts.ssoDomain,
    });
  }
  await db
    .update(organizations)
    .set({ parent_organization_id: parent.id })
    .where(eq(organizations.id, child.id));
  await addUserToOrganization(child.id, member.id, 'member');
  return { member, parent, child };
}

describe('decideCheckoutCharge', () => {
  it('asks about the family root with its trust answer for an established sub-organization', async () => {
    const { member, parent, child } = await childOfParent({
      ssoDomain: `parent-${crypto.randomUUID()}.example.com`,
      freeTrialEndAt: '2025-01-01T00:00:00.000Z',
    });

    await decideCheckoutCharge({
      userId: member.id,
      organizationId: child.id,
      flow: 'topup',
      requestId: 'checkout:r',
    });

    expect(lastRequestBody()).toMatchObject({
      requestId: 'checkout:r',
      accountId: `org:${parent.id}`,
      trustedOrganization: true,
    });
  });

  it('does not trust a parent whose legacy sso_domain has no canonical row', async () => {
    const { member, parent, child } = await childOfParent({
      freeTrialEndAt: '2025-01-01T00:00:00.000Z',
    });
    await db
      .update(organizations)
      .set({ sso_domain: 'stale-parent.example.com' })
      .where(eq(organizations.id, parent.id));

    await decideCheckoutCharge({
      userId: member.id,
      organizationId: child.id,
      flow: 'topup',
      requestId: 'checkout:r',
    });

    expect(lastRequestBody()).toMatchObject({
      accountId: `org:${parent.id}`,
      trustedOrganization: false,
    });
  });

  it('reports the family as untrusted while its root is in trial', async () => {
    const { member, parent, child } = await childOfParent({});

    await decideCheckoutCharge({
      userId: member.id,
      organizationId: child.id,
      flow: 'seats',
      requestId: 'checkout:r',
    });

    expect(lastRequestBody()).toMatchObject({
      accountId: `org:${parent.id}`,
      trustedOrganization: false,
    });
  });

  it('uses a preloaded payer family without querying the organization again', async () => {
    const person = await insertTestUser();
    const familyRoot = await createTestOrganization('Payer Root Org', person.id, 0);
    const organization = await createTestOrganization('Preloaded Org', person.id, 0);

    await decideCheckoutCharge({
      userId: person.id,
      organizationId: organization.id,
      flow: 'topup',
      requestId: 'checkout:r',
      payerFamily: {
        payerRootOrganizationId: familyRoot.id,
        payerRootCreatedAt: '2024-01-01T00:00:00.000Z',
        payerRootFreeTrialEndAt: null,
        payerRootSsoDomain: null,
        payerMicrodollarsUsed: 0,
        payerTotalMicrodollarsAcquired: 0,
        payerTrustedOrganization: true,
      },
    });

    expect(lastRequestBody()).toMatchObject({
      requestId: 'checkout:r',
      accountId: `org:${familyRoot.id}`,
      trustedOrganization: true,
    });
  });

  it('treats a preloaded null payer family as canonical for a sub-organization', async () => {
    const { member, child } = await childOfParent({
      ssoDomain: `parent-${crypto.randomUUID()}.example.com`,
      freeTrialEndAt: '2025-01-01T00:00:00.000Z',
    });

    await decideCheckoutCharge({
      userId: member.id,
      organizationId: child.id,
      flow: 'topup',
      requestId: 'checkout:r',
      payerFamily: null,
    });

    expect(lastRequestBody()).toMatchObject({
      requestId: 'checkout:r',
      accountId: `org:${child.id}`,
    });
    expect(lastRequestBody()).not.toHaveProperty('trustedOrganization');
  });

  it('asks about the person and omits trust for a personal checkout', async () => {
    const person = await insertTestUser();

    await decideCheckoutCharge({
      userId: person.id,
      flow: 'topup',
      requestId: 'checkout:r',
    });

    expect(lastRequestBody()).toMatchObject({ accountId: `user:${person.id}` });
    expect(lastRequestBody()).not.toHaveProperty('trustedOrganization');
  });
});
