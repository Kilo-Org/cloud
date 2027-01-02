import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createCallerForRouter,
  createSessionCallerForRouter,
  type CallerForRouterOptions,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { organizationModesRouter } from './organization-modes-router';
import { organizationsSettingsRouter } from './organization-settings-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import * as organizationsLib from '@kilocode/web-shared/lib/organizations/organizations';
import {
  addUserToOrganization,
  getOrganizationById,
} from '@kilocode/web-shared/lib/organizations/organizations';
import * as organizationAutoModelLib from '@kilocode/web-shared/lib/organizations/organization-auto-model';
import * as organizationRouterUtils from '@kilocode/web-shared/routers/organizations/utils';
import { getAllOrganizationModes } from '@/lib/organizations/organization-modes';
import type * as organizationModesLib from '@/lib/organizations/organization-modes';
import { MODE_SLUG_MAX_LENGTH } from '@kilocode/app-shared/organizations';
import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import type { User, Organization } from '@kilocode/db/schema';
import {
  admin_action_audit_logs,
  organization_audit_logs,
  organization_group_policy_settings,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, desc, eq } from 'drizzle-orm';
import { randomUUID } from 'crypto';

const testRouter = createTRPCRouter({
  organizations: createTRPCRouter({
    modes: organizationModesRouter,
    settings: organizationsSettingsRouter,
  }),
});
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  isReleaseToggleEnabled: jest.fn(async () => true),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: jest.fn(
    async () =>
      ({
        data: [
          {
            id: 'openai/gpt-4o',
            name: 'GPT-4o',
            created: 0,
            description: '',
            architecture: {
              input_modalities: ['text'],
              output_modalities: ['text'],
              tokenizer: 'test',
            },
            top_provider: { is_moderated: false },
            pricing: { prompt: '0', completion: '0' },
            context_length: 8192,
          },
        ],
      }) satisfies OpenRouterModelsResponse
  ),
}));

jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => ({
    getProviderSlugsForModel: jest.fn(async (modelId: string) =>
      modelId === 'openai/gpt-4o' ? new Set(['openai']) : new Set()
    ),
    getProviderSlugsForModels: jest.fn(async (modelIds: readonly string[]) => {
      const entries = await Promise.all(
        modelIds.map(
          async modelId =>
            [
              modelId,
              modelId === 'openai/gpt-4o' ? new Set(['openai']) : new Set<string>(),
            ] as const
        )
      );
      return new Map(entries);
    }),
  })
);

// SWC makes ESM exports non-configurable, so `jest.spyOn` on the named
// exports fails; wrap them on the mocked modules instead.
jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => {
  const actual = jest.requireActual<typeof organizationsLib>(
    '@kilocode/web-shared/lib/organizations/organizations'
  );
  return {
    ...actual,
    mutateOrganizationSettings: jest.fn(actual.mutateOrganizationSettings),
  };
});

jest.mock('@/lib/organizations/default-modes', () => {
  const actual = jest.requireActual('@/lib/organizations/default-modes');
  return {
    ...actual,
    DEFAULT_MODES: [
      ...actual.DEFAULT_MODES,
      {
        slug: 'canary-built-in',
        name: 'Canary Built-in',
        config: {},
      },
    ],
  };
});

jest.mock('@/lib/organizations/organization-modes', () => {
  const actual = jest.requireActual<typeof organizationModesLib>(
    '@/lib/organizations/organization-modes'
  );
  let modeLookupHook: (() => Promise<void>) | undefined;
  return {
    ...actual,
    __setModeLookupHook: (hook?: () => Promise<void>) => {
      modeLookupHook = hook;
    },
    getOrganizationModeById: jest.fn(
      async (...args: Parameters<typeof actual.getOrganizationModeById>) => {
        const result = await actual.getOrganizationModeById(...args);
        if (args[2] === undefined && modeLookupHook) {
          const hook = modeLookupHook;
          modeLookupHook = undefined;
          await hook();
        }
        return result;
      }
    ),
  };
});

jest.mock('@kilocode/web-shared/lib/organizations/organization-auto-model', () => {
  const actual = jest.requireActual<typeof organizationAutoModelLib>(
    '@kilocode/web-shared/lib/organizations/organization-auto-model'
  );
  return {
    ...actual,
    validateOrganizationAutoTarget: jest.fn(actual.validateOrganizationAutoTarget),
    assertOrganizationAutoWriteEnabled: jest.fn(actual.assertOrganizationAutoWriteEnabled),
  };
});

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual<typeof organizationRouterUtils>(
    '@kilocode/web-shared/routers/organizations/utils'
  );
  return {
    ...actual,
    resolveOrganizationAccessWithRoles: jest.fn(actual.resolveOrganizationAccessWithRoles),
  };
});

const actualOrganizationsLib = jest.requireActual<typeof organizationsLib>(
  '@kilocode/web-shared/lib/organizations/organizations'
);
const actualOrganizationAutoModelLib = jest.requireActual<typeof organizationAutoModelLib>(
  '@kilocode/web-shared/lib/organizations/organization-auto-model'
);
const actualOrganizationRouterUtils = jest.requireActual<typeof organizationRouterUtils>(
  '@kilocode/web-shared/routers/organizations/utils'
);

function setModeLookupHook(hook?: () => Promise<void>) {
  (
    jest.requireMock('@/lib/organizations/organization-modes') as {
      __setModeLookupHook: (hook?: () => Promise<void>) => void;
    }
  ).__setModeLookupHook(hook);
}

function modePrefetchCallCount(): number {
  const mockedModes = jest.requireMock('@/lib/organizations/organization-modes') as {
    getOrganizationModeById: jest.Mock;
  };
  return mockedModes.getOrganizationModeById.mock.calls.filter(args => args[2] === undefined)
    .length;
}

const mockedIsReleaseToggleEnabled = jest.mocked(
  jest.requireMock('@kilocode/web-shared/lib/posthog-feature-flags').isReleaseToggleEnabled
);

let owner: User;
let member: User;
let billingManager: User;
let testOrganization: Organization;

describe('organization modes tRPC router', () => {
  beforeEach(() => {
    mockedIsReleaseToggleEnabled.mockResolvedValue(true);
  });

  beforeAll(async () => {
    owner = await insertTestUser({
      google_user_email: 'owner-modes@example.com',
      google_user_name: 'Owner Modes User',
      is_admin: false,
    });

    member = await insertTestUser({
      google_user_email: 'member-modes@example.com',
      google_user_name: 'Member Modes User',
      is_admin: false,
    });

    billingManager = await insertTestUser({
      google_user_email: 'billing-modes@example.com',
      google_user_name: 'Billing Modes User',
      is_admin: false,
    });

    testOrganization = await createTestOrganization('Test Org for Modes', owner.id, 0, {}, false);
    await addUserToOrganization(testOrganization.id, member.id, 'member');
    await addUserToOrganization(testOrganization.id, billingManager.id, 'billing_manager');
  });

  describe('create procedure', () => {
    it('should create a mode for organization owner', async () => {
      const caller = await createCallerForUser(owner.id);

      const result = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Code Mode',
        slug: 'code',
        config: {
          roleDefinition: 'You are a coding assistant',
          groups: ['read', 'edit'],
        },
      });

      expect(result.mode).toBeDefined();
      expect(result.mode.name).toBe('Code Mode');
      expect(result.mode.slug).toBe('code');
      expect(result.mode.organization_id).toBe(testOrganization.id);
      expect(result.mode.created_by).toBe(owner.id);
      expect(result.mode.config.roleDefinition).toBe('You are a coding assistant');
      expect(result.mode.config.groups).toEqual(['read', 'edit']);
    });

    it('should create a mode with minimal config', async () => {
      const caller = await createCallerForUser(owner.id);

      const result = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Simple Mode',
        slug: 'simple',
      });

      expect(result.mode).toBeDefined();
      expect(result.mode.name).toBe('Simple Mode');
      expect(result.mode.slug).toBe('simple');
      expect(result.mode.config.roleDefinition).toBe('default');
      expect(result.mode.config.groups).toEqual([]);
    });

    it('should allow members to create modes', async () => {
      const caller = await createCallerForUser(member.id);

      const result = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Member Mode',
        slug: 'member-mode',
      });

      expect(result.mode).toBeDefined();
      expect(result.mode.name).toBe('Member Mode');
      expect(result.mode.slug).toBe('member-mode');
      expect(result.mode.created_by).toBe(member.id);
    });

    it('does not clear a canonical route when create omits route_model', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization('Create Route Org', owner.id, 0, {}, false);
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: freshOrg.id,
        mode_slug: 'create-route-mode',
        model_id: 'kilo-auto/frontier',
      });

      const result = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Create Route Mode',
        slug: 'create-route-mode',
      });

      expect(result.mode.config).not.toHaveProperty('defaultModel');
      const updatedOrganization = await getOrganizationById(freshOrg.id);
      expect(updatedOrganization?.settings.org_auto_model?.routes['create-route-mode']).toBe(
        'kilo-auto/frontier'
      );
    });

    it('records route details in mode create audit messages', async () => {
      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Routed Mode',
        slug: 'routed-mode',
        route_model: 'kilo-auto/frontier',
      });

      const [audit] = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, testOrganization.id))
        .orderBy(desc(organization_audit_logs.created_at));

      expect(result.mode.slug).toBe('routed-mode');
      expect(audit?.message).toContain('Organization Auto route set');
      expect(audit?.message).toContain('routed-mode');
    });

    it('stores route_model in canonical Organization Auto routes', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        'Create With Route Org',
        owner.id,
        0,
        {},
        false
      );

      const result = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Create With Route Mode',
        slug: 'create-with-route-mode',
        route_model: 'kilo-auto/balanced',
      });

      expect(result.mode.config).not.toHaveProperty('defaultModel');
      const updatedOrganization = await getOrganizationById(freshOrg.id);
      expect(updatedOrganization?.settings.org_auto_model?.routes['create-with-route-mode']).toBe(
        'kilo-auto/balanced'
      );
    });

    it('rejects route_model from billing managers', async () => {
      const caller = await createCallerForUser(billingManager.id);

      await expect(
        caller.organizations.modes.create({
          organizationId: testOrganization.id,
          name: 'Billing Routed Mode',
          slug: 'billing-routed-mode',
          route_model: 'kilo-auto/balanced',
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('records a clear message when create explicitly clears an existing route', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        'Create Clear Route Org',
        owner.id,
        0,
        {},
        false
      );
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: freshOrg.id,
        mode_slug: 'create-clear-route-mode',
        model_id: 'kilo-auto/frontier',
      });

      await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Create Clear Route Mode',
        slug: 'create-clear-route-mode',
        route_model: null,
      });

      const updatedOrganization = await getOrganizationById(freshOrg.id);
      expect(updatedOrganization?.settings.org_auto_model?.routes['create-clear-route-mode']).toBe(
        undefined
      );

      const [audit] = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, freshOrg.id))
        .orderBy(desc(organization_audit_logs.created_at));

      expect(audit?.message).toContain('Organization Auto route cleared');
      expect(audit?.message).toContain('create-clear-route-mode');
    });

    it('rejects route_model for non-enterprise organizations', async () => {
      const caller = await createCallerForUser(owner.id);
      const teamsOrg = await createTestOrganization('Teams Route Org', owner.id, 0, {}, true);

      await expect(
        caller.organizations.modes.create({
          organizationId: teamsOrg.id,
          name: 'Teams Route Mode',
          slug: 'teams-route-mode',
          route_model: 'kilo-auto/balanced',
        })
      ).rejects.toThrow('Organization Auto is only available for Enterprise organizations.');
    });

    it('should throw error for duplicate slug', async () => {
      const caller = await createCallerForUser(owner.id);

      // Create first mode
      await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'First Mode',
        slug: 'duplicate-slug',
      });

      // Try to create second mode with same slug
      await expect(
        caller.organizations.modes.create({
          organizationId: testOrganization.id,
          name: 'Second Mode',
          slug: 'duplicate-slug',
        })
      ).rejects.toThrow();
    });

    it('should validate slug format', async () => {
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.modes.create({
          organizationId: testOrganization.id,
          name: 'Invalid Slug Mode',
          slug: 'Invalid Slug!',
        })
      ).rejects.toThrow();
    });

    it('accepts a slug of exactly the maximum length and refuses one character more', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization('Slug Bound Org', owner.id, 0, {}, false);
      const longestSlug = 'a'.repeat(MODE_SLUG_MAX_LENGTH);
      const tooLongSlug = 'a'.repeat(MODE_SLUG_MAX_LENGTH + 1);

      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Longest Slug Mode',
        slug: longestSlug,
      });

      expect(created.mode.slug).toBe(longestSlug);
      expect(created.mode.slug).toHaveLength(MODE_SLUG_MAX_LENGTH);

      await expect(
        caller.organizations.modes.create({
          organizationId: freshOrg.id,
          name: 'Too Long Slug Mode',
          slug: tooLongSlug,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining(
          `Mode slug must be ${MODE_SLUG_MAX_LENGTH} characters or fewer`
        ),
      });
    });

    it('should throw error for non-existent organization', async () => {
      const caller = await createCallerForUser(owner.id);
      const nonExistentId = randomUUID();

      await expect(
        caller.organizations.modes.create({
          organizationId: nonExistentId,
          name: 'Test Mode',
          slug: 'test',
        })
      ).rejects.toThrow();
    });
  });

  describe('list procedure', () => {
    it('should list all modes for an organization', async () => {
      const caller = await createCallerForUser(owner.id);

      // Create a fresh organization for this test
      const freshOrg = await createTestOrganization('List Test Org', owner.id, 0, {}, false);

      // Create multiple modes
      await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Mode 1',
        slug: 'mode-1',
      });

      await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Mode 2',
        slug: 'mode-2',
      });

      const result = await caller.organizations.modes.list({
        organizationId: freshOrg.id,
      });

      expect(result.modes).toHaveLength(2);
      expect(result.modes.map(m => m.slug).sort()).toEqual(['mode-1', 'mode-2']);
    });

    it('does not project canonical Organization Auto routes into mode responses', async () => {
      const caller = await createCallerForUser(owner.id);
      const created = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Projected Mode',
        slug: 'projected-mode',
      });
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: testOrganization.id,
        mode_slug: 'projected-mode',
        model_id: 'kilo-auto/frontier',
      });

      const result = await caller.organizations.modes.getById({
        organizationId: testOrganization.id,
        modeId: created.mode.id,
      });
      const listed = await caller.organizations.modes.list({
        organizationId: testOrganization.id,
      });

      expect(result.mode.config).not.toHaveProperty('defaultModel');
      expect(listed.modes.find(mode => mode.id === created.mode.id)?.config).not.toHaveProperty(
        'defaultModel'
      );
    });

    it('should return empty array for organization with no modes', async () => {
      const caller = await createCallerForUser(owner.id);
      const emptyOrg = await createTestOrganization('Empty Org', owner.id, 0, {}, false);

      const result = await caller.organizations.modes.list({
        organizationId: emptyOrg.id,
      });

      expect(result.modes).toEqual([]);
    });

    it('should allow members to list modes', async () => {
      const caller = await createCallerForUser(member.id);

      const result = await caller.organizations.modes.list({
        organizationId: testOrganization.id,
      });

      expect(result.modes).toBeDefined();
      expect(Array.isArray(result.modes)).toBe(true);
    });
  });

  describe('getById procedure', () => {
    it('should get a mode by id', async () => {
      const caller = await createCallerForUser(owner.id);

      // Create a mode
      const created = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Get By ID Mode',
        slug: 'get-by-id',
        config: {
          roleDefinition: 'Test role',
          description: 'Test description',
        },
      });

      const result = await caller.organizations.modes.getById({
        organizationId: testOrganization.id,
        modeId: created.mode.id,
      });

      expect(result.mode).toBeDefined();
      expect(result.mode.id).toBe(created.mode.id);
      expect(result.mode.name).toBe('Get By ID Mode');
      expect(result.mode.config.description).toBe('Test description');
    });

    it('should throw error for non-existent mode', async () => {
      const caller = await createCallerForUser(owner.id);
      const nonExistentId = randomUUID();

      await expect(
        caller.organizations.modes.getById({
          organizationId: testOrganization.id,
          modeId: nonExistentId,
        })
      ).rejects.toThrow();
    });

    it('should allow members to get modes', async () => {
      const caller = await createCallerForUser(owner.id);

      // Create a mode
      const created = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Member Access Mode',
        slug: 'member-access',
      });

      const memberCaller = await createCallerForUser(member.id);
      const result = await memberCaller.organizations.modes.getById({
        organizationId: testOrganization.id,
        modeId: created.mode.id,
      });

      expect(result.mode).toBeDefined();
      expect(result.mode.id).toBe(created.mode.id);
    });
  });

  describe('update procedure', () => {
    it('should update mode name and slug', async () => {
      const caller = await createCallerForUser(owner.id);

      // Create a mode
      const created = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Original Name',
        slug: 'original-slug',
      });

      const result = await caller.organizations.modes.update({
        organizationId: testOrganization.id,
        modeId: created.mode.id,
        name: 'Updated Name',
        slug: 'updated-slug',
      });

      expect(result.mode.name).toBe('Updated Name');
      expect(result.mode.slug).toBe('updated-slug');
    });

    it('should update mode config', async () => {
      const caller = await createCallerForUser(owner.id);

      // Create a mode
      const created = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Config Update Mode',
        slug: 'config-update',
        config: {
          roleDefinition: 'Original role',
          groups: ['read'],
        },
      });

      const result = await caller.organizations.modes.update({
        organizationId: testOrganization.id,
        modeId: created.mode.id,
        config: {
          roleDefinition: 'Updated role',
          description: 'New description',
          groups: ['read', 'edit', 'browser'],
        },
      });

      expect(result.mode.config.roleDefinition).toBe('Updated role');
      expect(result.mode.config.description).toBe('New description');
      expect(result.mode.config.groups).toEqual(['read', 'edit', 'browser']);
    });

    it('records mode update audit message and structured fields', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization('Mode Audit Org', owner.id, 0, {}, false);
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Audit Original',
        slug: 'audit-original',
        config: {
          roleDefinition: 'Original role',
          whenToUse: 'x'.repeat(60),
          groups: ['read'],
        },
      });

      await caller.organizations.modes.update({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
        name: 'Audit Updated',
        slug: 'audit-updated',
        config: {
          roleDefinition: 'Updated role',
          whenToUse: 'y'.repeat(60),
          groups: ['read', 'edit'],
        },
      });

      const [audit] = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, freshOrg.id),
            eq(organization_audit_logs.action, 'organization.mode.update')
          )
        );

      expect(audit?.message).toBe(
        `Updated mode "Audit Original": name: "Audit Original" → "Audit Updated", slug: "audit-original" → "audit-updated", roleDefinition: "Original role" → "Updated role", whenToUse: "${'x'.repeat(50)}..." → "${'y'.repeat(50)}...", groups: ["read"] → ["read","edit"]`
      );
      expect(audit?.details).toMatchObject({
        id: 'mode.update',
        name: 'Audit Updated',
        slug: 'audit-updated',
        fields: [
          {
            field: 'name',
            previous: 'Audit Original',
            next: 'Audit Updated',
          },
          {
            field: 'slug',
            previous: 'audit-original',
            next: 'audit-updated',
          },
          { field: 'roleDefinition' },
          { field: 'whenToUse' },
          { field: 'groups' },
        ],
      });
      const fields = (audit?.details as { fields: unknown[] } | undefined)?.fields;
      expect(fields).toHaveLength(5);
    });

    it('omits phantom structured fields for absent versus empty prose values', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization('Mode Audit Empty Org', owner.id, 0, {}, false);
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Audit Empty',
        slug: 'audit-empty',
      });

      await caller.organizations.modes.update({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
        config: { description: '' },
      });

      const [audit] = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, freshOrg.id),
            eq(organization_audit_logs.action, 'organization.mode.update')
          )
        );

      expect(audit?.message).toBe('Updated mode "Audit Empty": description: "(empty)" → "(empty)"');
      expect(audit?.details).toMatchObject({ fields: [] });
    });

    it('records the config fallback message when no property changes', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization('Mode Audit No-op Org', owner.id, 0, {}, false);
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Audit No-op',
        slug: 'audit-noop',
      });

      await caller.organizations.modes.update({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
        config: { roleDefinition: 'default' },
      });

      const [audit] = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, freshOrg.id),
            eq(organization_audit_logs.action, 'organization.mode.update')
          )
        );

      expect(audit?.message).toBe(
        'Updated mode "Audit No-op": config updated (no property changes detected)'
      );
      expect(audit?.details).toMatchObject({ fields: [] });
    });

    it('should allow members to update modes', async () => {
      const caller = await createCallerForUser(owner.id);

      // Create a mode
      const created = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Update Test Mode',
        slug: 'update-test',
      });

      const memberCaller = await createCallerForUser(member.id);

      const result = await memberCaller.organizations.modes.update({
        organizationId: testOrganization.id,
        modeId: created.mode.id,
        name: 'Member Update',
      });

      expect(result.mode.name).toBe('Member Update');
    });

    it('stores update route_model in canonical Organization Auto routes', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        'Update With Route Org',
        owner.id,
        0,
        {},
        false
      );
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Update With Route Mode',
        slug: 'update-with-route-mode',
      });

      const result = await caller.organizations.modes.update({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
        route_model: 'kilo-auto/frontier',
      });

      expect(result.mode.config).not.toHaveProperty('defaultModel');
      const updatedOrganization = await getOrganizationById(freshOrg.id);
      expect(updatedOrganization?.settings.org_auto_model?.routes['update-with-route-mode']).toBe(
        'kilo-auto/frontier'
      );
    });

    it('refuses an update slug one character past the bound with the inclusive message', async () => {
      const caller = await createCallerForUser(owner.id);
      const created = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Update Slug Bound Mode',
        slug: 'update-slug-bound',
      });

      await expect(
        caller.organizations.modes.update({
          organizationId: testOrganization.id,
          modeId: created.mode.id,
          slug: 'a'.repeat(MODE_SLUG_MAX_LENGTH + 1),
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining(
          `Mode slug must be ${MODE_SLUG_MAX_LENGTH} characters or fewer`
        ),
      });
    });

    it('should throw error for non-existent mode', async () => {
      const caller = await createCallerForUser(owner.id);
      const nonExistentId = randomUUID();

      await expect(
        caller.organizations.modes.update({
          organizationId: testOrganization.id,
          modeId: nonExistentId,
          name: 'Updated Name',
        })
      ).rejects.toThrow();
    });

    it('should throw error when updating to duplicate slug', async () => {
      const caller = await createCallerForUser(owner.id);

      // Create two modes
      await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Mode A',
        slug: 'slug-a',
      });

      const modeB = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Mode B',
        slug: 'slug-b',
      });

      // Try to update Mode B to use slug-a
      await expect(
        caller.organizations.modes.update({
          organizationId: testOrganization.id,
          modeId: modeB.mode.id,
          slug: 'slug-a',
        })
      ).rejects.toThrow();
    });

    it('should allow ordinary mode edits when the release flag is disabled', async () => {
      mockedIsReleaseToggleEnabled.mockResolvedValue(false);
      const caller = await createCallerForUser(owner.id);
      const created = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Code Mode',
        slug: 'flag-disabled-normal-update',
        config: {
          roleDefinition: 'You are a coding assistant',
          groups: ['read'],
        },
      });

      await expect(
        caller.organizations.modes.update({
          organizationId: testOrganization.id,
          modeId: created.mode.id,
          config: {
            description: 'Updated description',
          },
        })
      ).resolves.toMatchObject({
        mode: {
          config: {
            description: 'Updated description',
          },
        },
      });
    });

    it('allows owners to rename routed modes when the release flag is disabled', async () => {
      const caller = await createCallerForUser(owner.id);
      const created = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Flag Disabled Routed Rename',
        slug: 'flag-disabled-routed-rename',
      });
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: testOrganization.id,
        mode_slug: 'flag-disabled-routed-rename',
        model_id: 'kilo-auto/balanced',
      });
      mockedIsReleaseToggleEnabled.mockResolvedValue(false);

      await caller.organizations.modes.update({
        organizationId: testOrganization.id,
        modeId: created.mode.id,
        slug: 'flag-disabled-routed-renamed',
      });

      const updatedOrganization = await getOrganizationById(testOrganization.id);
      expect(
        updatedOrganization?.settings.org_auto_model?.routes['flag-disabled-routed-rename']
      ).toBeUndefined();
      expect(
        updatedOrganization?.settings.org_auto_model?.routes['flag-disabled-routed-renamed']
      ).toBe('kilo-auto/balanced');
    });
  });

  it('migrates an Organization Auto route when a custom mode slug changes', async () => {
    const caller = await createCallerForUser(owner.id);
    const created = await caller.organizations.modes.create({
      organizationId: testOrganization.id,
      name: 'Route Mode',
      slug: 'route-mode',
    });
    await caller.organizations.settings.setOrganizationAutoRoute({
      organizationId: testOrganization.id,
      mode_slug: 'route-mode',
      model_id: 'openai/gpt-4o',
    });

    await caller.organizations.modes.update({
      organizationId: testOrganization.id,
      modeId: created.mode.id,
      slug: 'renamed-route-mode',
    });

    const updatedOrganization = await getOrganizationById(testOrganization.id);
    expect(updatedOrganization?.settings.org_auto_model?.routes['route-mode']).toBeUndefined();
    expect(updatedOrganization?.settings.org_auto_model?.routes['renamed-route-mode']).toBe(
      'openai/gpt-4o'
    );
  });

  it('rejects a rename when the destination already has an Organization Auto route', async () => {
    const caller = await createCallerForUser(owner.id);
    const created = await caller.organizations.modes.create({
      organizationId: testOrganization.id,
      name: 'Source Route Mode',
      slug: 'source-route-conflict',
    });
    await caller.organizations.settings.setOrganizationAutoRoute({
      organizationId: testOrganization.id,
      mode_slug: 'source-route-conflict',
      model_id: 'kilo-auto/balanced',
    });
    await caller.organizations.settings.setOrganizationAutoRoute({
      organizationId: testOrganization.id,
      mode_slug: 'destination-route-conflict',
      model_id: 'kilo-auto/frontier',
    });

    await expect(
      caller.organizations.modes.update({
        organizationId: testOrganization.id,
        modeId: created.mode.id,
        slug: 'destination-route-conflict',
      })
    ).rejects.toThrow(
      'Organization Auto route already exists for mode "destination-route-conflict"'
    );

    const updatedOrganization = await getOrganizationById(testOrganization.id);
    expect(updatedOrganization?.settings.org_auto_model?.routes['source-route-conflict']).toBe(
      'kilo-auto/balanced'
    );
    expect(updatedOrganization?.settings.org_auto_model?.routes['destination-route-conflict']).toBe(
      'kilo-auto/frontier'
    );
  });

  it('prevents members from renaming a mode with an Organization Auto route', async () => {
    const caller = await createCallerForUser(owner.id);
    const created = await caller.organizations.modes.create({
      organizationId: testOrganization.id,
      name: 'Routed Rename Mode',
      slug: 'routed-rename-test',
    });
    await caller.organizations.settings.setOrganizationAutoRoute({
      organizationId: testOrganization.id,
      mode_slug: 'routed-rename-test',
      model_id: 'kilo-auto/balanced',
    });

    const memberCaller = await createCallerForUser(member.id);
    await expect(
      memberCaller.organizations.modes.update({
        organizationId: testOrganization.id,
        modeId: created.mode.id,
        slug: 'member-renamed-mode',
      })
    ).rejects.toThrow('You do not have the required organizational role to access this feature');

    const updatedOrganization = await getOrganizationById(testOrganization.id);
    expect(updatedOrganization?.settings.org_auto_model?.routes['routed-rename-test']).toBe(
      'kilo-auto/balanced'
    );
  });

  it('rolls back route migration when a renamed mode collides', async () => {
    const caller = await createCallerForUser(owner.id);
    const routedMode = await caller.organizations.modes.create({
      organizationId: testOrganization.id,
      name: 'Routed Collision Mode',
      slug: 'routed-collision-test',
    });
    await caller.organizations.settings.setOrganizationAutoRoute({
      organizationId: testOrganization.id,
      mode_slug: 'routed-collision-test',
      model_id: 'kilo-auto/balanced',
    });
    await caller.organizations.modes.create({
      organizationId: testOrganization.id,
      name: 'Existing Collision Mode',
      slug: 'existing-collision-test',
    });

    await expect(
      caller.organizations.modes.update({
        organizationId: testOrganization.id,
        modeId: routedMode.mode.id,
        slug: 'existing-collision-test',
      })
    ).rejects.toThrow();

    const updatedOrganization = await getOrganizationById(testOrganization.id);
    expect(updatedOrganization?.settings.org_auto_model?.routes['routed-collision-test']).toBe(
      'kilo-auto/balanced'
    );
    expect(updatedOrganization?.settings.org_auto_model?.routes['existing-collision-test']).toBe(
      undefined
    );
  });

  describe('delete procedure', () => {
    it('should delete a mode', async () => {
      const caller = await createCallerForUser(owner.id);

      // Create a mode
      const created = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'To Be Deleted',
        slug: 'to-be-deleted',
      });

      const result = await caller.organizations.modes.delete({
        organizationId: testOrganization.id,
        modeId: created.mode.id,
      });

      expect(result.success).toBe(true);

      // Verify it's actually deleted
      const modes = await getAllOrganizationModes(testOrganization.id);
      expect(modes.find(m => m.id === created.mode.id)).toBeUndefined();
    });

    it('removes an Organization Auto route when a custom mode is deleted', async () => {
      const caller = await createCallerForUser(owner.id);
      const created = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Delete Route Mode',
        slug: 'delete-route-mode',
      });
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: testOrganization.id,
        mode_slug: 'delete-route-mode',
        model_id: 'openai/gpt-4o',
      });

      await caller.organizations.modes.delete({
        organizationId: testOrganization.id,
        modeId: created.mode.id,
      });

      const updatedOrganization = await getOrganizationById(testOrganization.id);
      expect(
        updatedOrganization?.settings.org_auto_model?.routes['delete-route-mode']
      ).toBeUndefined();
    });

    it('allows owners to delete routed modes when the release flag is disabled', async () => {
      const caller = await createCallerForUser(owner.id);
      const created = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Flag Disabled Routed Delete',
        slug: 'flag-disabled-routed-delete',
      });
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: testOrganization.id,
        mode_slug: 'flag-disabled-routed-delete',
        model_id: 'kilo-auto/balanced',
      });
      mockedIsReleaseToggleEnabled.mockResolvedValue(false);

      await caller.organizations.modes.delete({
        organizationId: testOrganization.id,
        modeId: created.mode.id,
      });

      const updatedOrganization = await getOrganizationById(testOrganization.id);
      expect(
        updatedOrganization?.settings.org_auto_model?.routes['flag-disabled-routed-delete']
      ).toBeUndefined();
    });

    it('preserves a canonical route when a built-in override is reverted', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization('Revert Route Org', owner.id, 0, {}, false);
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Custom Code',
        slug: 'code',
      });
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: freshOrg.id,
        mode_slug: 'code',
        model_id: 'kilo-auto/frontier',
      });

      await caller.organizations.modes.delete({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
        preserve_route: true,
      });

      const updatedOrganization = await getOrganizationById(freshOrg.id);
      expect(updatedOrganization?.settings.org_auto_model?.routes.code).toBe('kilo-auto/frontier');
    });

    it('updates a preserved route when a built-in override is reverted', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        'Revert Changed Route Org',
        owner.id,
        0,
        {},
        false
      );
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Custom Code',
        slug: 'code',
      });
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: freshOrg.id,
        mode_slug: 'code',
        model_id: 'kilo-auto/frontier',
      });

      await caller.organizations.modes.delete({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
        preserve_route: true,
        route_model: 'kilo-auto/balanced',
      });

      const updatedOrganization = await getOrganizationById(freshOrg.id);
      expect(updatedOrganization?.settings.org_auto_model?.routes.code).toBe('kilo-auto/balanced');
    });

    it('updates a preserved route when reverting a built-in mode from DEFAULT_MODES', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        'Revert Canary Built-in Route Org',
        owner.id,
        0,
        {},
        false
      );
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Canary Override',
        slug: 'canary-built-in',
      });
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: freshOrg.id,
        mode_slug: 'canary-built-in',
        model_id: 'kilo-auto/frontier',
      });

      await caller.organizations.modes.delete({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
        preserve_route: true,
        route_model: 'kilo-auto/balanced',
      });

      const updatedOrganization = await getOrganizationById(freshOrg.id);
      expect(updatedOrganization?.settings.org_auto_model?.routes['canary-built-in']).toBe(
        'kilo-auto/balanced'
      );
    });

    it('rejects route_model when deleting a custom mode', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        'Delete Custom Route Org',
        owner.id,
        0,
        {},
        false
      );
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Custom Route Mode',
        slug: 'custom-route-mode',
      });
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: freshOrg.id,
        mode_slug: 'custom-route-mode',
        model_id: 'kilo-auto/frontier',
      });

      await expect(
        caller.organizations.modes.delete({
          organizationId: freshOrg.id,
          modeId: created.mode.id,
          route_model: 'kilo-auto/balanced',
        })
      ).rejects.toThrow('Route updates can only be preserved when reverting a built-in mode.');

      const updatedOrganization = await getOrganizationById(freshOrg.id);
      expect(updatedOrganization?.settings.org_auto_model?.routes['custom-route-mode']).toBe(
        'kilo-auto/frontier'
      );
      expect(
        (await getAllOrganizationModes(freshOrg.id)).find(mode => mode.id === created.mode.id)
      ).toBeDefined();
    });

    it('prevents members from preserving a routed built-in override', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        'Member Revert Route Org',
        owner.id,
        0,
        {},
        false
      );
      await addUserToOrganization(freshOrg.id, member.id, 'member');
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Custom Code',
        slug: 'code',
      });
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: freshOrg.id,
        mode_slug: 'code',
        model_id: 'kilo-auto/frontier',
      });

      const memberCaller = await createCallerForUser(member.id);
      await expect(
        memberCaller.organizations.modes.delete({
          organizationId: freshOrg.id,
          modeId: created.mode.id,
          preserve_route: true,
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');

      const updatedOrganization = await getOrganizationById(freshOrg.id);
      expect(updatedOrganization?.settings.org_auto_model?.routes.code).toBe('kilo-auto/frontier');
    });

    it('should allow members to delete modes', async () => {
      const caller = await createCallerForUser(owner.id);

      // Create a mode
      const created = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Delete Test Mode',
        slug: 'delete-test',
      });

      const memberCaller = await createCallerForUser(member.id);

      const result = await memberCaller.organizations.modes.delete({
        organizationId: testOrganization.id,
        modeId: created.mode.id,
      });

      expect(result.success).toBe(true);
    });

    it('prevents members from deleting a mode with an Organization Auto route', async () => {
      const caller = await createCallerForUser(owner.id);
      const created = await caller.organizations.modes.create({
        organizationId: testOrganization.id,
        name: 'Routed Mode',
        slug: 'routed-delete-test',
      });
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: testOrganization.id,
        mode_slug: 'routed-delete-test',
        model_id: 'kilo-auto/balanced',
      });

      const memberCaller = await createCallerForUser(member.id);
      await expect(
        memberCaller.organizations.modes.delete({
          organizationId: testOrganization.id,
          modeId: created.mode.id,
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');

      const updatedOrganization = await getOrganizationById(testOrganization.id);
      expect(updatedOrganization?.settings.org_auto_model?.routes['routed-delete-test']).toBe(
        'kilo-auto/balanced'
      );
    });

    it('should throw error for non-existent mode', async () => {
      const caller = await createCallerForUser(owner.id);
      const nonExistentId = randomUUID();

      await expect(
        caller.organizations.modes.delete({
          organizationId: testOrganization.id,
          modeId: nonExistentId,
        })
      ).rejects.toThrow();
    });
  });

  describe('resolver-level manage-role audit', () => {
    async function elevatedRows(actorId: string, organizationId: string) {
      return db
        .select()
        .from(admin_action_audit_logs)
        .where(
          and(
            eq(admin_action_audit_logs.actor_id, actorId),
            eq(admin_action_audit_logs.target_id, organizationId),
            eq(admin_action_audit_logs.action, 'organization.elevated_write')
          )
        );
    }

    async function routedMode(ownerId: string) {
      const organization = await createTestOrganization(
        `Modes audit ${randomUUID()}`,
        ownerId,
        0,
        {},
        false
      );
      const ownerCaller = await createCallerForUser(ownerId);
      const created = await ownerCaller.organizations.modes.create({
        organizationId: organization.id,
        name: 'Audit Route Mode',
        slug: 'audit-route-mode',
      });
      await ownerCaller.organizations.settings.setOrganizationAutoRoute({
        organizationId: organization.id,
        mode_slug: 'audit-route-mode',
        model_id: 'openai/gpt-4o',
      });
      return { organization, modeId: created.mode.id };
    }

    it('refuses a platform admin who only holds the member role removing an auto route', async () => {
      const owner = await insertTestUser({ is_admin: false });
      const platformAdmin = await insertTestUser({ is_admin: true });
      const { organization, modeId } = await routedMode(owner.id);
      await addUserToOrganization(organization.id, platformAdmin.id, 'member');

      const caller = await createSessionCallerForUser(platformAdmin.id);
      await expect(
        caller.organizations.modes.delete({ organizationId: organization.id, modeId })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      expect(await elevatedRows(platformAdmin.id, organization.id)).toHaveLength(0);
    });

    it('records nothing when a real organization admin removes an auto route', async () => {
      const owner = await insertTestUser({ is_admin: false });
      const orgAdmin = await insertTestUser({ is_admin: false });
      const { organization, modeId } = await routedMode(owner.id);
      await addUserToOrganization(organization.id, orgAdmin.id, 'admin');

      const caller = await createCallerForUser(orgAdmin.id);
      await expect(
        caller.organizations.modes.delete({ organizationId: organization.id, modeId })
      ).resolves.toEqual({ success: true });

      expect(await elevatedRows(orgAdmin.id, organization.id)).toHaveLength(0);
    });
  });

  describe('organization lock scope and auto-route work counts', () => {
    afterEach(() => {
      setModeLookupHook(undefined);
      jest.restoreAllMocks();
      jest
        .mocked(organizationsLib.mutateOrganizationSettings)
        .mockImplementation(actualOrganizationsLib.mutateOrganizationSettings);
      jest
        .mocked(organizationAutoModelLib.validateOrganizationAutoTarget)
        .mockImplementation(actualOrganizationAutoModelLib.validateOrganizationAutoTarget);
      jest
        .mocked(organizationAutoModelLib.assertOrganizationAutoWriteEnabled)
        .mockImplementation(actualOrganizationAutoModelLib.assertOrganizationAutoWriteEnabled);
      jest
        .mocked(organizationRouterUtils.resolveOrganizationAccessWithRoles)
        .mockImplementation(actualOrganizationRouterUtils.resolveOrganizationAccessWithRoles);
    });

    function recordModeMutationScope(
      onValidated?: (
        organization: Pick<Organization, 'id' | 'plan' | 'settings'>,
        insideOrganizationLock: boolean
      ) => Promise<void>
    ) {
      const recorder = {
        insideOrganizationLock: false,
        lockCalls: 0,
        validateCalls: 0,
        validateInsideLock: false,
        writeEnabledCalls: 0,
        writeEnabledInsideLock: false,
        resolveAccessCalls: 0,
        resolveAccessInsideLock: false,
        resetCounters() {
          this.lockCalls = 0;
          this.validateCalls = 0;
          this.validateInsideLock = false;
          this.writeEnabledCalls = 0;
          this.writeEnabledInsideLock = false;
          this.resolveAccessCalls = 0;
          this.resolveAccessInsideLock = false;
        },
      };

      const actualMutateOrganizationSettings = actualOrganizationsLib.mutateOrganizationSettings;
      const actualValidateOrganizationAutoTarget =
        actualOrganizationAutoModelLib.validateOrganizationAutoTarget;
      const actualAssertOrganizationAutoWriteEnabled =
        actualOrganizationAutoModelLib.assertOrganizationAutoWriteEnabled;
      const actualResolveOrganizationAccessWithRoles =
        actualOrganizationRouterUtils.resolveOrganizationAccessWithRoles;

      jest
        .mocked(organizationsLib.mutateOrganizationSettings)
        .mockImplementation(async (organizationId, mutate, txn) => {
          recorder.lockCalls++;
          return actualMutateOrganizationSettings(
            organizationId,
            async organization => {
              const wasInside = recorder.insideOrganizationLock;
              recorder.insideOrganizationLock = true;
              try {
                return await mutate(organization);
              } finally {
                recorder.insideOrganizationLock = wasInside;
              }
            },
            txn
          );
        });
      jest
        .mocked(organizationAutoModelLib.validateOrganizationAutoTarget)
        .mockImplementation(async (organization, targetModelId, options) => {
          recorder.validateCalls++;
          if (recorder.insideOrganizationLock) recorder.validateInsideLock = true;
          const result = await actualValidateOrganizationAutoTarget(
            organization,
            targetModelId,
            options
          );
          if (onValidated) await onValidated(organization, recorder.insideOrganizationLock);
          return result;
        });
      jest
        .mocked(organizationAutoModelLib.assertOrganizationAutoWriteEnabled)
        .mockImplementation(async userId => {
          recorder.writeEnabledCalls++;
          if (recorder.insideOrganizationLock) recorder.writeEnabledInsideLock = true;
          return actualAssertOrganizationAutoWriteEnabled(userId);
        });
      jest
        .mocked(organizationRouterUtils.resolveOrganizationAccessWithRoles)
        .mockImplementation(async (ctx, organizationId, roles) => {
          recorder.resolveAccessCalls++;
          if (recorder.insideOrganizationLock) recorder.resolveAccessInsideLock = true;
          return actualResolveOrganizationAccessWithRoles(ctx, organizationId, roles);
        });

      return recorder;
    }

    it('validates targets and checks authorization outside the organizations lock once per routed mutation', async () => {
      mockedIsReleaseToggleEnabled.mockClear();
      const recorder = recordModeMutationScope();
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        `Lock Scope Route Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );

      recorder.resetCounters();
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Lock Scope Route Mode',
        slug: 'code',
        route_model: 'kilo-auto/balanced',
      });

      expect(recorder.lockCalls).toBe(1);
      expect(recorder.writeEnabledCalls).toBe(1);
      expect(recorder.resolveAccessCalls).toBe(1);
      expect(recorder.validateCalls).toBe(1);
      expect(recorder.writeEnabledInsideLock).toBe(false);
      expect(recorder.resolveAccessInsideLock).toBe(false);
      expect(recorder.validateInsideLock).toBe(false);
      expect(mockedIsReleaseToggleEnabled).toHaveBeenCalledTimes(1);

      recorder.resetCounters();
      mockedIsReleaseToggleEnabled.mockClear();
      await caller.organizations.modes.update({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
        route_model: 'kilo-auto/frontier',
      });

      expect(recorder.lockCalls).toBe(1);
      expect(recorder.writeEnabledCalls).toBe(1);
      expect(recorder.resolveAccessCalls).toBe(1);
      expect(recorder.validateCalls).toBe(1);
      expect(recorder.writeEnabledInsideLock).toBe(false);
      expect(recorder.resolveAccessInsideLock).toBe(false);
      expect(recorder.validateInsideLock).toBe(false);
      expect(mockedIsReleaseToggleEnabled).toHaveBeenCalledTimes(1);

      recorder.resetCounters();
      mockedIsReleaseToggleEnabled.mockClear();
      await caller.organizations.modes.delete({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
        preserve_route: true,
        route_model: 'kilo-auto/balanced',
      });

      expect(recorder.lockCalls).toBe(1);
      expect(recorder.writeEnabledCalls).toBe(1);
      expect(recorder.resolveAccessCalls).toBe(1);
      expect(recorder.validateCalls).toBe(1);
      expect(recorder.writeEnabledInsideLock).toBe(false);
      expect(recorder.resolveAccessInsideLock).toBe(false);
      expect(recorder.validateInsideLock).toBe(false);
      expect(mockedIsReleaseToggleEnabled).toHaveBeenCalledTimes(1);
    });

    it('authorizes routed slug migrations and route removals outside the organizations lock once', async () => {
      const recorder = recordModeMutationScope();
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        `Lock Scope Route Lifecycle Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );

      const migrated = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Lock Scope Migrate Mode',
        slug: 'lock-scope-migrate',
        route_model: 'kilo-auto/balanced',
      });

      recorder.resetCounters();
      await caller.organizations.modes.update({
        organizationId: freshOrg.id,
        modeId: migrated.mode.id,
        slug: 'lock-scope-migrated',
      });

      expect(recorder.lockCalls).toBe(1);
      expect(recorder.resolveAccessCalls).toBe(1);
      expect(recorder.resolveAccessInsideLock).toBe(false);
      expect(recorder.validateCalls).toBe(0);
      expect(recorder.writeEnabledCalls).toBe(0);

      const removed = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Lock Scope Remove Mode',
        slug: 'lock-scope-remove',
        route_model: 'kilo-auto/frontier',
      });

      recorder.resetCounters();
      await caller.organizations.modes.delete({
        organizationId: freshOrg.id,
        modeId: removed.mode.id,
      });

      expect(recorder.lockCalls).toBe(1);
      expect(recorder.resolveAccessCalls).toBe(1);
      expect(recorder.resolveAccessInsideLock).toBe(false);
      expect(recorder.validateCalls).toBe(0);
      expect(recorder.writeEnabledCalls).toBe(0);
    });

    it('does not lock organization settings for non-route mode mutations', async () => {
      const recorder = recordModeMutationScope();
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        `No Org Lock Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );

      recorder.resetCounters();
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'No Org Lock Mode',
        slug: 'no-org-lock-mode',
      });
      expect(recorder.lockCalls).toBe(0);

      recorder.resetCounters();
      await caller.organizations.modes.update({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
        name: 'No Org Lock Mode Renamed',
      });
      expect(recorder.lockCalls).toBe(0);

      recorder.resetCounters();
      await caller.organizations.modes.update({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
        slug: 'no-org-lock-mode',
      });
      expect(recorder.lockCalls).toBe(0);

      recorder.resetCounters();
      await caller.organizations.modes.delete({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
      });
      expect(recorder.lockCalls).toBe(0);
    });

    it('retries outside the lock when organization model policy changes before lock acquisition', async () => {
      let policyChanged = false;
      const recorder = recordModeMutationScope(async (organization, insideOrganizationLock) => {
        if (policyChanged || insideOrganizationLock) return;
        policyChanged = true;
        await db
          .update(organizations)
          .set({
            settings: {
              ...organization.settings,
              model_deny_list: ['openai/gpt-4o'],
            },
          })
          .where(eq(organizations.id, organization.id));
      });
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        `Concurrent Policy Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );

      recorder.resetCounters();
      await expect(
        caller.organizations.modes.create({
          organizationId: freshOrg.id,
          name: 'Concurrent Policy Mode',
          slug: 'concurrent-policy-mode',
          route_model: 'openai/gpt-4o',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      expect(recorder.validateCalls).toBe(2);
      expect(recorder.writeEnabledCalls).toBe(1);
      expect(recorder.resolveAccessCalls).toBe(2);
      expect(recorder.validateInsideLock).toBe(false);
      expect(recorder.writeEnabledInsideLock).toBe(false);
      expect(recorder.resolveAccessInsideLock).toBe(false);

      const modes = await getAllOrganizationModes(freshOrg.id);
      expect(modes.find(mode => mode.slug === 'concurrent-policy-mode')).toBeUndefined();
    });

    it('does not retry when group policy revision churns without changing the default model access policy', async () => {
      let revision = 1;
      const recorder = recordModeMutationScope(async (organization, insideOrganizationLock) => {
        if (insideOrganizationLock) return;
        revision += 1;
        await db
          .update(organization_group_policy_settings)
          .set({ policy_revision: revision })
          .where(eq(organization_group_policy_settings.organization_id, organization.id));
      });
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        `Revision Churn Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );
      await db.insert(organization_group_policy_settings).values({
        organization_id: freshOrg.id,
        default_policies: [{ type: 'model_access', data: { mode: 'all' } }],
        policy_revision: 1,
      });

      recorder.resetCounters();
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Revision Churn Mode',
        slug: 'revision-churn-mode',
        route_model: 'kilo-auto/balanced',
      });

      expect(recorder.validateCalls).toBe(1);
      expect(created.mode.slug).toBe('revision-churn-mode');
      expect((await getOrganizationById(freshOrg.id))?.settings.org_auto_model?.routes).toEqual({
        'revision-churn-mode': 'kilo-auto/balanced',
      });
    });

    it('does not retry when an unrelated default group policy changes before lock acquisition', async () => {
      let toolAction: 'allow' | 'deny' = 'allow';
      const recorder = recordModeMutationScope(async (organization, insideOrganizationLock) => {
        if (insideOrganizationLock) return;
        toolAction = toolAction === 'allow' ? 'deny' : 'allow';
        await db
          .update(organization_group_policy_settings)
          .set({
            default_policies: [
              { type: 'model_access', data: { mode: 'all' } },
              {
                type: 'agent_permissions',
                data: { schema_version: 1, tools: { bash: toolAction } },
              },
            ],
          })
          .where(eq(organization_group_policy_settings.organization_id, organization.id));
      });
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        `Unrelated Policy Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );
      await db.insert(organization_group_policy_settings).values({
        organization_id: freshOrg.id,
        default_policies: [{ type: 'model_access', data: { mode: 'all' } }],
        policy_revision: 1,
      });

      recorder.resetCounters();
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Unrelated Policy Mode',
        slug: 'unrelated-policy-mode',
        route_model: 'kilo-auto/balanced',
      });

      expect(recorder.validateCalls).toBe(1);
      expect(created.mode.slug).toBe('unrelated-policy-mode');
      expect((await getOrganizationById(freshOrg.id))?.settings.org_auto_model?.routes).toEqual({
        'unrelated-policy-mode': 'kilo-auto/balanced',
      });
    });

    it('does not record an elevated audit when a retry resolves member access', async () => {
      const freshOrg = await createTestOrganization(
        `Elevated Retry Create Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );
      let policyChanged = false;
      const recorder = recordModeMutationScope(async (organization, insideOrganizationLock) => {
        if (policyChanged || insideOrganizationLock) return;
        policyChanged = true;
        await db
          .update(organizations)
          .set({ settings: { ...organization.settings, model_deny_list: [] } })
          .where(eq(organizations.id, organization.id));
      });
      jest
        .mocked(organizationRouterUtils.resolveOrganizationAccessWithRoles)
        .mockImplementationOnce(async () => ({
          kind: 'support',
          grantId: randomUUID(),
          organizationId: freshOrg.id,
          actionClass: 'support_write',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          supportActionId: randomUUID(),
          inventoryId: null,
          inheritedFromOrganizationId: null,
          inheritedFromOrganizationName: null,
        }));
      const caller = await createCallerForUser(owner.id);

      recorder.resetCounters();
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Elevated Retry Create Mode',
        slug: 'elevated-retry-create-mode',
        route_model: 'kilo-auto/balanced',
      });

      expect(recorder.validateCalls).toBe(2);
      expect(created.mode.slug).toBe('elevated-retry-create-mode');
      expect(
        await db
          .select()
          .from(admin_action_audit_logs)
          .where(
            and(
              eq(admin_action_audit_logs.actor_id, owner.id),
              eq(admin_action_audit_logs.target_id, freshOrg.id),
              eq(admin_action_audit_logs.action, 'organization.elevated_write')
            )
          )
      ).toHaveLength(0);
    });

    it('does not record an elevated audit after a retried update resolves member access', async () => {
      const freshOrg = await createTestOrganization(
        `Elevated Retry Update Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );
      const caller = await createCallerForUser(owner.id);
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Elevated Retry Update Mode',
        slug: 'elevated-retry-update-mode',
      });
      let policyChanged = false;
      const recorder = recordModeMutationScope(async (organization, insideOrganizationLock) => {
        if (policyChanged || insideOrganizationLock) return;
        policyChanged = true;
        await db
          .update(organizations)
          .set({ settings: { ...organization.settings, model_deny_list: [] } })
          .where(eq(organizations.id, organization.id));
      });
      jest
        .mocked(organizationRouterUtils.resolveOrganizationAccessWithRoles)
        .mockImplementationOnce(async () => ({
          kind: 'support',
          grantId: randomUUID(),
          organizationId: freshOrg.id,
          actionClass: 'support_write',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          supportActionId: randomUUID(),
          inventoryId: null,
          inheritedFromOrganizationId: null,
          inheritedFromOrganizationName: null,
        }));

      recorder.resetCounters();
      const updated = await caller.organizations.modes.update({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
        route_model: 'kilo-auto/balanced',
      });

      expect(recorder.validateCalls).toBe(2);
      expect(updated.mode.id).toBe(created.mode.id);
      expect(
        await db
          .select()
          .from(admin_action_audit_logs)
          .where(
            and(
              eq(admin_action_audit_logs.actor_id, owner.id),
              eq(admin_action_audit_logs.target_id, freshOrg.id),
              eq(admin_action_audit_logs.action, 'organization.elevated_write')
            )
          )
      ).toHaveLength(0);
    });

    it('does not record an elevated audit after a retried delete resolves member access', async () => {
      const freshOrg = await createTestOrganization(
        `Elevated Retry Delete Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );
      const caller = await createCallerForUser(owner.id);
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Elevated Retry Delete Mode',
        slug: 'code',
      });
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: freshOrg.id,
        mode_slug: 'code',
        model_id: 'kilo-auto/frontier',
      });
      let policyChanged = false;
      const recorder = recordModeMutationScope(async (organization, insideOrganizationLock) => {
        if (policyChanged || insideOrganizationLock) return;
        policyChanged = true;
        await db
          .update(organizations)
          .set({ settings: { ...organization.settings, model_deny_list: [] } })
          .where(eq(organizations.id, organization.id));
      });
      jest
        .mocked(organizationRouterUtils.resolveOrganizationAccessWithRoles)
        .mockImplementationOnce(async () => ({
          kind: 'support',
          grantId: randomUUID(),
          organizationId: freshOrg.id,
          actionClass: 'support_write',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          supportActionId: randomUUID(),
          inventoryId: null,
          inheritedFromOrganizationId: null,
          inheritedFromOrganizationName: null,
        }));

      recorder.resetCounters();
      const deleted = await caller.organizations.modes.delete({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
        preserve_route: true,
        route_model: 'kilo-auto/balanced',
      });

      expect(recorder.validateCalls).toBe(2);
      expect(deleted.success).toBe(true);
      expect((await getOrganizationById(freshOrg.id))?.settings.org_auto_model?.routes.code).toBe(
        'kilo-auto/balanced'
      );
      expect(
        await db
          .select()
          .from(admin_action_audit_logs)
          .where(
            and(
              eq(admin_action_audit_logs.actor_id, owner.id),
              eq(admin_action_audit_logs.target_id, freshOrg.id),
              eq(admin_action_audit_logs.action, 'organization.elevated_write')
            )
          )
      ).toHaveLength(0);
    });

    it('retries when the default group model policy changes before lock acquisition', async () => {
      let policyChanged = false;
      const recorder = recordModeMutationScope(async (organization, insideOrganizationLock) => {
        if (policyChanged || insideOrganizationLock) return;
        policyChanged = true;
        await db
          .update(organization_group_policy_settings)
          .set({
            default_policies: [{ type: 'model_access', data: { mode: 'none' } }],
            policy_revision: 2,
          })
          .where(eq(organization_group_policy_settings.organization_id, organization.id));
      });
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        `Concurrent Group Policy Org ${randomUUID()}`,
        owner.id,
        0,
        { provider_allow_list: ['anthropic'] },
        false
      );
      await db.insert(organization_group_policy_settings).values({
        organization_id: freshOrg.id,
        default_policies: [
          {
            type: 'model_access',
            data: {
              mode: 'selected',
              model_allow_list: ['openai/gpt-4o'],
              provider_allow_list: [],
            },
          },
        ],
        policy_revision: 1,
      });

      recorder.resetCounters();
      await expect(
        caller.organizations.modes.create({
          organizationId: freshOrg.id,
          name: 'Concurrent Group Policy Mode',
          slug: 'concurrent-group-policy-mode',
          route_model: 'openai/gpt-4o',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      expect(recorder.validateCalls).toBe(2);
      expect(recorder.resolveAccessCalls).toBe(2);
      expect(recorder.validateInsideLock).toBe(false);
      const modes = await getAllOrganizationModes(freshOrg.id);
      expect(modes.find(mode => mode.slug === 'concurrent-group-policy-mode')).toBeUndefined();
    });

    it('rejects a route mutation when the caller loses management access before lock acquisition', async () => {
      const orgOwner = await insertTestUser({ is_admin: false });
      const actor = await insertTestUser({ is_admin: false });
      const freshOrg = await createTestOrganization(
        `Demoted Manager Org ${randomUUID()}`,
        orgOwner.id,
        0,
        {},
        false
      );
      await addUserToOrganization(freshOrg.id, actor.id, 'admin');

      recordModeMutationScope(async organization => {
        await db
          .update(organization_memberships)
          .set({ role: 'member' })
          .where(
            and(
              eq(organization_memberships.organization_id, organization.id),
              eq(organization_memberships.kilo_user_id, actor.id)
            )
          );
      });
      const caller = await createCallerForUser(actor.id);

      await expect(
        caller.organizations.modes.create({
          organizationId: freshOrg.id,
          name: 'Demoted Route Mode',
          slug: 'demoted-route-mode',
          route_model: 'kilo-auto/balanced',
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      const modes = await getAllOrganizationModes(freshOrg.id);
      expect(modes.find(mode => mode.slug === 'demoted-route-mode')).toBeUndefined();
      const updatedOrganization = await getOrganizationById(freshOrg.id);
      expect(updatedOrganization?.settings.org_auto_model?.routes['demoted-route-mode']).toBe(
        undefined
      );
    });

    it('returns CONFLICT for a duplicate slug before validating an invalid route_model on create', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        `Duplicate Slug Route Create Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );
      await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Existing Mode',
        slug: 'duplicate-route-slug',
      });

      await expect(
        caller.organizations.modes.create({
          organizationId: freshOrg.id,
          name: 'Duplicate Mode',
          slug: 'duplicate-route-slug',
          route_model: 'kilo-auto/does-not-exist',
        })
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: expect.stringContaining('already exists'),
      });
    });

    it('returns CONFLICT for a duplicate slug before validating an invalid route_model on update', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        `Duplicate Slug Route Update Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );
      await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Existing Collision Mode',
        slug: 'existing-slug-target',
      });
      const moving = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Moving Mode',
        slug: 'moving-slug-mode',
      });

      await expect(
        caller.organizations.modes.update({
          organizationId: freshOrg.id,
          modeId: moving.mode.id,
          slug: 'existing-slug-target',
          route_model: 'kilo-auto/does-not-exist',
        })
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: expect.stringContaining('already exists'),
      });
    });

    it('does not retry a route clear when unrelated organization policy changes before lock acquisition', async () => {
      const recorder = recordModeMutationScope();
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        `Route Clear Policy Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Route Clear Policy Mode',
        slug: 'route-clear-policy-mode',
      });
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: freshOrg.id,
        mode_slug: 'route-clear-policy-mode',
        model_id: 'kilo-auto/balanced',
      });

      setModeLookupHook(async () => {
        const current = await getOrganizationById(freshOrg.id);
        await db
          .update(organizations)
          .set({
            settings: {
              ...(current?.settings ?? {}),
              model_deny_list: ['openai/gpt-4o'],
            },
          })
          .where(eq(organizations.id, freshOrg.id));
      });

      recorder.resetCounters();
      await caller.organizations.modes.update({
        organizationId: freshOrg.id,
        modeId: created.mode.id,
        route_model: null,
      });

      expect(recorder.lockCalls).toBe(1);
      const updatedOrganization = await getOrganizationById(freshOrg.id);
      expect(
        updatedOrganization?.settings.org_auto_model?.routes['route-clear-policy-mode']
      ).toBeUndefined();
    });

    it('allows a member to rename a mode when its route is removed after the prefetch', async () => {
      const ownerCaller = await createCallerForUser(owner.id);
      const memberCaller = await createCallerForUser(member.id);
      const freshOrg = await createTestOrganization(
        `Disappeared Update Route Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );
      await addUserToOrganization(freshOrg.id, member.id, 'member');
      const created = await ownerCaller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Disappeared Route Mode',
        slug: 'disappeared-route-mode',
      });
      await ownerCaller.organizations.settings.setOrganizationAutoRoute({
        organizationId: freshOrg.id,
        mode_slug: 'disappeared-route-mode',
        model_id: 'kilo-auto/balanced',
      });

      let hookRan = false;
      setModeLookupHook(async () => {
        hookRan = true;
        await ownerCaller.organizations.modes.update({
          organizationId: freshOrg.id,
          modeId: created.mode.id,
          route_model: null,
        });
      });

      await expect(
        memberCaller.organizations.modes.update({
          organizationId: freshOrg.id,
          modeId: created.mode.id,
          slug: 'disappeared-route-renamed',
        })
      ).resolves.toMatchObject({ mode: { slug: 'disappeared-route-renamed' } });

      expect(hookRan).toBe(true);
      const updatedOrganization = await getOrganizationById(freshOrg.id);
      expect(updatedOrganization?.settings.org_auto_model?.routes['disappeared-route-mode']).toBe(
        undefined
      );
      expect(
        updatedOrganization?.settings.org_auto_model?.routes['disappeared-route-renamed']
      ).toBeUndefined();
    });

    it('allows a member to delete a mode when its route is removed after the prefetch', async () => {
      const ownerCaller = await createCallerForUser(owner.id);
      const memberCaller = await createCallerForUser(member.id);
      const freshOrg = await createTestOrganization(
        `Disappeared Delete Route Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );
      await addUserToOrganization(freshOrg.id, member.id, 'member');
      const created = await ownerCaller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Disappeared Delete Mode',
        slug: 'disappeared-delete-mode',
      });
      await ownerCaller.organizations.settings.setOrganizationAutoRoute({
        organizationId: freshOrg.id,
        mode_slug: 'disappeared-delete-mode',
        model_id: 'kilo-auto/balanced',
      });

      let hookRan = false;
      setModeLookupHook(async () => {
        hookRan = true;
        await ownerCaller.organizations.modes.update({
          organizationId: freshOrg.id,
          modeId: created.mode.id,
          route_model: null,
        });
      });

      await expect(
        memberCaller.organizations.modes.delete({
          organizationId: freshOrg.id,
          modeId: created.mode.id,
        })
      ).resolves.toEqual({ success: true });

      expect(hookRan).toBe(true);
      expect(
        (await getAllOrganizationModes(freshOrg.id)).find(mode => mode.id === created.mode.id)
      ).toBeUndefined();
      const updatedOrganization = await getOrganizationById(freshOrg.id);
      expect(updatedOrganization?.settings.org_auto_model?.routes['disappeared-delete-mode']).toBe(
        undefined
      );
    });

    it('refuses a member delete when an Organization Auto route is added after the mode prefetch', async () => {
      const ownerCaller = await createCallerForUser(owner.id);
      const memberCaller = await createCallerForUser(member.id);
      const freshOrg = await createTestOrganization(
        `Raced Delete Route Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );
      await addUserToOrganization(freshOrg.id, member.id, 'member');
      const created = await ownerCaller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Raced Delete Mode',
        slug: 'raced-delete-mode',
      });

      let hookRan = false;
      setModeLookupHook(async () => {
        hookRan = true;
        await ownerCaller.organizations.settings.setOrganizationAutoRoute({
          organizationId: freshOrg.id,
          mode_slug: 'raced-delete-mode',
          model_id: 'kilo-auto/balanced',
        });
      });

      const prefetchesBefore = modePrefetchCallCount();
      await expect(
        memberCaller.organizations.modes.delete({
          organizationId: freshOrg.id,
          modeId: created.mode.id,
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      expect(hookRan).toBe(true);
      expect(modePrefetchCallCount() - prefetchesBefore).toBeGreaterThanOrEqual(2);
      expect(
        (await getAllOrganizationModes(freshOrg.id)).find(mode => mode.id === created.mode.id)
      ).toBeDefined();
      const updatedOrganization = await getOrganizationById(freshOrg.id);
      expect(updatedOrganization?.settings.org_auto_model?.routes['raced-delete-mode']).toBe(
        'kilo-auto/balanced'
      );
    });

    it('reports NOT_FOUND before validating route_model for a missing mode', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        `Missing Mode Route Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );

      await expect(
        caller.organizations.modes.update({
          organizationId: freshOrg.id,
          modeId: randomUUID(),
          route_model: 'kilo-auto/does-not-exist',
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('rejects route_model on a custom-mode delete before validating the target', async () => {
      const caller = await createCallerForUser(owner.id);
      const freshOrg = await createTestOrganization(
        `Custom Delete Route Org ${randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );
      const created = await caller.organizations.modes.create({
        organizationId: freshOrg.id,
        name: 'Custom Delete Route Mode',
        slug: 'custom-delete-route-mode',
      });

      await expect(
        caller.organizations.modes.delete({
          organizationId: freshOrg.id,
          modeId: created.mode.id,
          route_model: 'kilo-auto/does-not-exist',
        })
      ).rejects.toThrow('Route updates can only be preserved when reverting a built-in mode.');
    });
  });
});
