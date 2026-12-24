import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  organization_audit_logs,
  organizations,
  user_model_preferences,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { getAutoSmallModelOverride } from '@kilocode/web-shared/lib/ai-gateway/auto-small-model-override';
import { getPersonalModelList } from '@kilocode/web-shared/lib/ai-gateway/handlers/models';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { getAvailableModelsForOrganization } from '@kilocode/web-shared/lib/organizations/organization-models';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import { autoRoutingRouter } from '@/routers/auto-routing-router';

jest.mock('@kilocode/web-shared/lib/ai-gateway/handlers/models', () => ({
  getPersonalModelList: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-models', () => ({
  getAvailableModelsForOrganization: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireActiveSubscriptionOrTrial: jest.fn(),
}));

const catalog = (...ids: string[]) => ({ data: ids.map(id => ({ id })) }) as never;

function callerFor(user: User) {
  return autoRoutingRouter.createCaller({ user, headersList: new Headers() });
}

describe('autoRouting small model', () => {
  let owner: User;
  let member: User;
  let organization: Organization;

  beforeEach(async () => {
    owner = await insertTestUser();
    member = await insertTestUser();
    organization = await createTestOrganization('Small Org', owner.id, 0, {
      data_collection: 'deny',
    });
    await addUserToOrganization(organization.id, member.id, 'member');
    jest
      .mocked(getPersonalModelList)
      .mockResolvedValue(catalog('vendor/personal', '~vendor/latest', 'kilo-auto/efficient'));
    jest
      .mocked(getAvailableModelsForOrganization)
      .mockResolvedValue(catalog('vendor/team', 'kilo-auto/custom/org/team'));
  });

  afterEach(async () => {
    await cleanupDbForTest();
  });

  test('uses the organization model, then the personal model, then the default', async () => {
    const inOrganization = { userId: member.id, organizationId: organization.id };
    const personal = { userId: member.id, organizationId: null };
    expect(await getAutoSmallModelOverride(inOrganization)).toBeNull();

    await callerFor(member).setSmallModel({ model: 'vendor/personal' });
    expect(await getAutoSmallModelOverride(inOrganization)).toBe('vendor/personal');
    expect(await getAutoSmallModelOverride(personal)).toBe('vendor/personal');
    // An organization bot key is not a person.
    expect(await getAutoSmallModelOverride({ ...inOrganization, userId: null })).toBeNull();
    // Another user's choice never applies.
    expect(await getAutoSmallModelOverride({ ...inOrganization, userId: owner.id })).toBeNull();

    await callerFor(owner).setSmallModel({
      organizationId: organization.id,
      model: 'vendor/team',
    });
    expect(await getAutoSmallModelOverride(inOrganization)).toBe('vendor/team');
    expect(await getAutoSmallModelOverride(personal)).toBe('vendor/personal');

    await callerFor(owner).setSmallModel({ organizationId: organization.id, model: null });
    await callerFor(member).setSmallModel({ model: null });
    expect(await getAutoSmallModelOverride(inOrganization)).toBeNull();
  });

  test('stores the default as no override, keeps other settings and audits each change', async () => {
    const caller = callerFor(owner);
    const input = { organizationId: organization.id };
    expect(await caller.getSmallModel(input)).toEqual({ model: null });
    await caller.setSmallModel({ ...input, model: 'vendor/team' });
    await caller.setSmallModel({ ...input, model: 'vendor/team' });
    // Members can read the organization's setting.
    expect(await callerFor(member).getSmallModel(input)).toEqual({ model: 'vendor/team' });
    await caller.setSmallModel({ ...input, model: null });

    const [row] = await db
      .select({ settings: organizations.settings })
      .from(organizations)
      .where(eq(organizations.id, organization.id));
    expect(row?.settings).not.toHaveProperty('auto_small_model');
    expect(row?.settings.data_collection).toBe('deny');
    const logs = await db
      .select({ message: organization_audit_logs.message })
      .from(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organization.id));
    expect(logs.map(log => log.message).filter(message => message.includes('Auto Small'))).toEqual(
      expect.arrayContaining([
        'Set the Auto Small model to vendor/team.',
        'Reset the Auto Small model to the default.',
      ])
    );
    expect(logs.filter(log => log.message.includes('Auto Small'))).toHaveLength(2);
  });

  test('clearing the personal model keeps favorites', async () => {
    await db
      .insert(user_model_preferences)
      .values({ user_id: member.id, favorites: ['vendor/favorite'] });
    await callerFor(member).setSmallModel({ model: '~vendor/latest' });
    expect(await callerFor(member).getSmallModel({})).toEqual({ model: '~vendor/latest' });
    await callerFor(member).setSmallModel({ model: null });

    const [row] = await db
      .select()
      .from(user_model_preferences)
      .where(eq(user_model_preferences.user_id, member.id));
    expect(row).toMatchObject({ favorites: ['vendor/favorite'], auto_small_model: null });
  });

  test('rejects models the owner cannot use, Auto models and custom routers', async () => {
    for (const model of ['vendor/unknown', 'vendor/team', 'kilo-auto/efficient']) {
      await expect(callerFor(member).setSmallModel({ model })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    }
    for (const model of ['vendor/personal', 'kilo-auto/custom/org/team']) {
      await expect(
        callerFor(owner).setSmallModel({ organizationId: organization.id, model })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
  });

  test('only organization editors can change the organization model', async () => {
    const billingManager = await insertTestUser();
    const outsider = await insertTestUser();
    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    const input = { organizationId: organization.id, model: 'vendor/team' };

    await expect(callerFor(member).setSmallModel(input)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    await expect(
      callerFor(outsider).getSmallModel({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(callerFor(billingManager).setSmallModel(input)).resolves.toEqual({
      model: 'vendor/team',
    });
  });
});
