import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { and, eq, inArray } from 'drizzle-orm';
import {
  credit_transactions,
  kilo_pass_org_agreements,
  kilo_pass_org_audit_records,
  kilo_pass_org_issuance_snapshots,
  organizations,
} from '@kilocode/db/schema';
import {
  KiloPassOrgAgreementState,
  KiloPassOrgBonusMode,
  KiloPassOrgIssuanceKind,
} from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  activatePaidAgreement,
  createPendingAgreement,
  nextIssuanceBoundary,
  organizationKiloPassService,
} from './service';

function wrapQuery<T>(query: T, onStart: () => void, onEnd: () => void): T {
  if (!query || typeof query !== 'object') return query;
  const wrap = (value: unknown): unknown => {
    if (!value || typeof value !== 'object') return value;
    return new Proxy(value, {
      get(target, property, receiver) {
        const member = Reflect.get(target, property, receiver);
        if (property === 'then' && typeof member === 'function') {
          return (
            onFulfilled?: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) => {
            onStart();
            const settle = (callback?: (value: unknown) => unknown) => {
              return (value: unknown) => {
                onEnd();
                return callback ? callback(value) : value;
              };
            };
            try {
              return member.call(target, settle(onFulfilled), settle(onRejected));
            } catch (error) {
              onEnd();
              throw error;
            }
          };
        }
        if (typeof member === 'function') {
          return (...args: unknown[]) => wrap(member.apply(target, args));
        }
        return member;
      },
    });
  };
  return wrap(query) as T;
}

describe('organizationKiloPassService.getUsage', () => {
  const organizationIds: string[] = [];

  afterEach(async () => {
    jest.restoreAllMocks();
    if (!organizationIds.length) return;
    const ids = organizationIds.splice(0);
    const agreements = await db
      .select({ id: kilo_pass_org_agreements.id })
      .from(kilo_pass_org_agreements)
      .where(inArray(kilo_pass_org_agreements.parent_organization_id, ids));
    if (agreements.length) {
      await db.delete(kilo_pass_org_audit_records).where(
        inArray(
          kilo_pass_org_audit_records.agreement_id,
          agreements.map(agreement => agreement.id)
        )
      );
    }
    await db
      .delete(kilo_pass_org_issuance_snapshots)
      .where(inArray(kilo_pass_org_issuance_snapshots.allocation_container_organization_id, ids));
    await db
      .delete(kilo_pass_org_agreements)
      .where(inArray(kilo_pass_org_agreements.parent_organization_id, ids));
    await db.delete(credit_transactions).where(inArray(credit_transactions.organization_id, ids));
    await db
      .update(organizations)
      .set({ parent_organization_id: null })
      .where(inArray(organizations.id, ids));
    await db.delete(organizations).where(inArray(organizations.id, ids));
  });

  async function makeOrganization(prefix: string, ownerId: string) {
    const organization = await createOrganization(`${prefix}-${crypto.randomUUID()}`, ownerId);
    organizationIds.push(organization.id);
    return organization;
  }

  it('returns null for an ended agreement without querying snapshots or plans', async () => {
    const owner = await insertTestUser();
    const parent = await makeOrganization('kpo-usage-ended', owner.id);
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: new Date('2026-07-01T00:00:00.000Z'),
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    await db
      .update(kilo_pass_org_agreements)
      .set({ state: KiloPassOrgAgreementState.Ended })
      .where(eq(kilo_pass_org_agreements.id, pending.agreementId));

    const selectSpy = jest.spyOn(db, 'select');
    const transactionSpy = jest.spyOn(db, 'transaction');

    await expect(
      organizationKiloPassService.getUsage({ organizationId: parent.id })
    ).resolves.toBeNull();

    expect(selectSpy).toHaveBeenCalledTimes(1);
    expect(transactionSpy).not.toHaveBeenCalled();
  });

  it('returns null for a non-ended agreement without snapshots before loading snapshot rows or names', async () => {
    const owner = await insertTestUser();
    const parent = await makeOrganization('kpo-usage-no-snapshot', owner.id);
    await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: new Date('2026-07-01T00:00:00.000Z'),
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });

    const selectSpy = jest.spyOn(db, 'select');
    const transactionSpy = jest.spyOn(db, 'transaction');

    await expect(
      organizationKiloPassService.getUsage({ organizationId: parent.id })
    ).resolves.toBeNull();

    expect(selectSpy).toHaveBeenCalledTimes(3);
    expect(transactionSpy).not.toHaveBeenCalled();
  });

  it('matches detail output with parallel minimal reads for a current window', async () => {
    const owner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await makeOrganization('kpo-usage-current', owner.id);
    const child = await makeOrganization('kpo-usage-current-child', childOwner.id);
    const unassignedChild = await makeOrganization('kpo-usage-current-unassigned', childOwner.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(inArray(organizations.id, [child.id, unassignedChild.id]));
    const now = new Date();
    const anchor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const nextWindowStart = nextIssuanceBoundary(anchor, now);
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 3,
      issuanceAnchorAt: anchor,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [{ organizationId: child.id, passCapacity: 1 }],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: anchor,
      paidUntil: nextWindowStart,
      paidSeatCount: 3,
      firstWindow: { start: anchor, end: nextWindowStart },
      isBridge: false,
    });

    const detail = await organizationKiloPassService.getDetail({ organizationId: parent.id });

    const originalSelect = db.select.bind(db);
    let inFlight = 0;
    let maxInFlight = 0;
    const selectSpy = jest.spyOn(db, 'select').mockImplementation(((...args: unknown[]) => {
      const query = (originalSelect as (...selectArgs: unknown[]) => unknown)(...args);
      return wrapQuery(
        query,
        () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
        },
        () => {
          inFlight -= 1;
        }
      );
    }) as unknown as typeof db.select);
    const transactionSpy = jest.spyOn(db, 'transaction');

    const usage = await organizationKiloPassService.getUsage({ organizationId: parent.id });

    expect(usage).toEqual({
      tier: detail.tier,
      terms: detail.terms,
      currentWindow: detail.currentWindow,
      currentAllocations: detail.currentAllocations,
    });
    expect(usage?.currentAllocations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ organizationId: parent.id, passCount: 2, bonusState: 'locked' }),
        expect.objectContaining({ organizationId: child.id, passCount: 1, bonusState: 'locked' }),
        expect.objectContaining({
          organizationId: unassignedChild.id,
          passCount: 0,
          bonusState: 'locked',
        }),
      ])
    );
    expect(selectSpy).toHaveBeenCalledTimes(4);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(transactionSpy).not.toHaveBeenCalled();
  });

  it('matches detail allocation and bonus states including fallback names for non-direct containers', async () => {
    const owner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await makeOrganization('kpo-usage-states', owner.id);
    const children = await Promise.all(
      [0, 1, 2, 3].map(index => makeOrganization(`kpo-usage-states-child-${index}`, childOwner.id))
    );
    const unrelated = await makeOrganization('kpo-usage-states-unrelated', childOwner.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(
        inArray(
          organizations.id,
          children.map(child => child.id)
        )
      );
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const pending = await createPendingAgreement({
      parentOrganizationId: parent.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 5,
      issuanceAnchorAt: start,
      providerSubscriptionId: `sub_${crypto.randomUUID()}`,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: children.map(child => ({ organizationId: child.id, passCapacity: 1 })),
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: owner.id,
      paidFrom: start,
      paidUntil: end,
      paidSeatCount: 5,
      firstWindow: { start, end },
      isBridge: false,
    });

    const [missedChild, unlockedChild, upfrontChild, movedChild] = children;
    if (!missedChild || !unlockedChild || !upfrontChild || !movedChild) {
      throw new Error('expected four children');
    }
    await db
      .update(kilo_pass_org_issuance_snapshots)
      .set({ qualifying_spend_microdollars: 999_000_000 })
      .where(
        and(
          eq(kilo_pass_org_issuance_snapshots.agreement_id, pending.agreementId),
          eq(kilo_pass_org_issuance_snapshots.allocation_container_organization_id, missedChild.id)
        )
      );
    await db
      .update(kilo_pass_org_issuance_snapshots)
      .set({ bonus_unlocked_at: new Date().toISOString() })
      .where(
        and(
          eq(kilo_pass_org_issuance_snapshots.agreement_id, pending.agreementId),
          eq(
            kilo_pass_org_issuance_snapshots.allocation_container_organization_id,
            unlockedChild.id
          )
        )
      );
    await db
      .update(kilo_pass_org_issuance_snapshots)
      .set({ bonus_mode: KiloPassOrgBonusMode.Upfront })
      .where(
        and(
          eq(kilo_pass_org_issuance_snapshots.agreement_id, pending.agreementId),
          eq(kilo_pass_org_issuance_snapshots.allocation_container_organization_id, upfrontChild.id)
        )
      );
    await db
      .update(kilo_pass_org_issuance_snapshots)
      .set({
        allocation_container_organization_id: unrelated.id,
        kind: KiloPassOrgIssuanceKind.Bridge,
      })
      .where(
        and(
          eq(kilo_pass_org_issuance_snapshots.agreement_id, pending.agreementId),
          eq(kilo_pass_org_issuance_snapshots.allocation_container_organization_id, movedChild.id)
        )
      );

    const detail = await organizationKiloPassService.getDetail({ organizationId: parent.id });
    const selectSpy = jest.spyOn(db, 'select');
    const transactionSpy = jest.spyOn(db, 'transaction');

    const usage = await organizationKiloPassService.getUsage({ organizationId: parent.id });

    expect(usage).toEqual({
      tier: detail.tier,
      terms: detail.terms,
      currentWindow: detail.currentWindow,
      currentAllocations: detail.currentAllocations,
    });
    expect(
      Object.fromEntries(
        usage?.currentAllocations.map(allocation => [
          allocation.organizationId,
          {
            bonusState: allocation.bonusState,
            passCount: allocation.passCount,
            hasProratedCredits: allocation.hasProratedCredits,
            organizationName: allocation.organizationName,
          },
        ]) ?? []
      )
    ).toEqual({
      [parent.id]: {
        bonusState: 'expired',
        passCount: 1,
        hasProratedCredits: false,
        organizationName: parent.name,
      },
      [missedChild.id]: {
        bonusState: 'missed',
        passCount: 1,
        hasProratedCredits: false,
        organizationName: missedChild.name,
      },
      [unlockedChild.id]: {
        bonusState: 'unlocked',
        passCount: 1,
        hasProratedCredits: false,
        organizationName: unlockedChild.name,
      },
      [upfrontChild.id]: {
        bonusState: 'upfront_granted',
        passCount: 1,
        hasProratedCredits: false,
        organizationName: upfrontChild.name,
      },
      [movedChild.id]: {
        bonusState: 'locked',
        passCount: 0,
        hasProratedCredits: false,
        organizationName: movedChild.name,
      },
      [unrelated.id]: {
        bonusState: 'expired',
        passCount: 1,
        hasProratedCredits: true,
        organizationName: unrelated.name,
      },
    });
    expect(selectSpy).toHaveBeenCalledTimes(5);
    expect(transactionSpy).not.toHaveBeenCalled();
  });
});
