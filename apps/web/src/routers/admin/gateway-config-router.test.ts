import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  ai_gateway_config,
  anthropic_user_profile_deletions,
  organizations,
  type User,
} from '@kilocode/db/schema';
import {
  DEFAULT_ENKRYPT_LIMITS,
  ENKRYPT_LIMIT_BOUNDS,
  ORGANIZATION_FEATURE_ORGANIZATIONS_MAX_COUNT,
  VERCEL_ROUTING_OPT_OUT_MODEL_MAX_LENGTH,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createSessionCallerForUser } from '@/routers/test-utils';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import { eq } from 'drizzle-orm';

let admin: User;

beforeEach(async () => {
  await cleanupDbForTest();
  admin = await insertTestUser({
    google_user_email: `gateway-config-admin-${Math.random()}@admin.example.com`,
    is_admin: true,
  });
});

const input = {
  vercel_routing_opt_out_models: [' MoonshotAI/Kimi-K3 ', 'moonshotai/kimi-k3', 'openai/gpt-6'],
  note: 'Holding opt-outs',
};

const normalizedOptOutModels = ['moonshotai/kimi-k3', 'openai/gpt-6'];

describe('adminGatewayConfigRouter', () => {
  it('stores the normalized opt-out list and reads it back', async () => {
    const caller = await createSessionCallerForUser(admin.id);

    const saved = await caller.admin.gatewayConfig.set(input);
    expect({
      vercel_routing_opt_out_models: saved.vercel_routing_opt_out_models,
      note: saved.note,
    }).toEqual({
      vercel_routing_opt_out_models: normalizedOptOutModels,
      note: 'Holding opt-outs',
    });

    const [row] = await db.select().from(ai_gateway_config);
    expect(row.config).toMatchObject({
      vercel_routing_opt_out_models: normalizedOptOutModels,
      note: 'Holding opt-outs',
    });

    await expect(caller.admin.gatewayConfig.get()).resolves.toMatchObject({
      vercel_routing_opt_out_models: normalizedOptOutModels,
      note: 'Holding opt-outs',
    });
  });

  it('rejects a blank opt-out entry without writing', async () => {
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.gatewayConfig.set({
        ...input,
        vercel_routing_opt_out_models: ['moonshotai/kimi-k3', ''],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await db.select().from(ai_gateway_config)).toEqual([]);
  });

  it('rejects an over-length opt-out entry without writing', async () => {
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.gatewayConfig.set({
        ...input,
        vercel_routing_opt_out_models: ['x'.repeat(VERCEL_ROUTING_OPT_OUT_MODEL_MAX_LENGTH + 1)],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await db.select().from(ai_gateway_config)).toEqual([]);
  });

  it('lists stored alias targets and pending switches while hiding stale variant pins', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const pins = [
      { alias: '~moonshotai/kimi-latest', target: 'moonshotai/kimi-k3' },
      {
        alias: '~z-ai/glm-latest',
        target: 'z-ai/glm-5',
        pending: { target: 'z-ai/glm-5.1', effective_at: '2026-12-18T10:00:00.000Z' },
      },
    ];

    await expect(caller.admin.gatewayConfig.getLatestAliasTargets()).resolves.toEqual([]);

    await db.insert(ai_gateway_config).values({
      latest_alias_targets: {
        aliases: [...pins, { alias: '~z-ai/glm-latest:free', target: 'z-ai/glm-5' }],
      },
    });

    await expect(caller.admin.gatewayConfig.getLatestAliasTargets()).resolves.toEqual(pins);
  });

  it('keeps organization features when the routing configuration is saved', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const organizationId = '9d278969-5453-4ae3-a51f-a8d2274a7b56';

    await caller.admin.gatewayConfig.setOrganizationFeatures({
      byok_private_providers: [organizationId.toUpperCase()],
      org_permission_policy: [organizationId.toUpperCase()],
      code_review_memory_preview: [organizationId.toUpperCase()],
    });
    await caller.admin.gatewayConfig.set(input);

    await expect(caller.admin.gatewayConfig.getOrganizationFeatures()).resolves.toEqual({
      byok_private_providers: [organizationId],
      org_permission_policy: [organizationId],
      code_review_memory_preview: [organizationId],
    });
    await expect(caller.admin.gatewayConfig.get()).resolves.toMatchObject({
      vercel_routing_opt_out_models: normalizedOptOutModels,
    });
  });

  it('preserves the permission-policy and preview allowlists when an older client omits them', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const organizationId = '9d278969-5453-4ae3-a51f-a8d2274a7b56';

    await caller.admin.gatewayConfig.setOrganizationFeatures({
      byok_private_providers: [],
      org_permission_policy: [organizationId],
      code_review_memory_preview: [organizationId],
    });
    const olderClientInput = {
      byok_private_providers: [organizationId],
      gateway_settings: [organizationId],
    };
    const saved = await caller.admin.gatewayConfig.setOrganizationFeatures(olderClientInput);

    expect(saved).toEqual({
      byok_private_providers: [organizationId],
      org_permission_policy: [organizationId],
      code_review_memory_preview: [organizationId],
    });
    await expect(caller.admin.gatewayConfig.getOrganizationFeatures()).resolves.toEqual(saved);
  });

  it('ignores removed organization features on read and discards them on save', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const organizationId = '9d278969-5453-4ae3-a51f-a8d2274a7b56';
    await db.insert(ai_gateway_config).values({
      config: {
        organization_features: {
          enkrypt_output_guardrail: [organizationId],
          experimental_byok: [organizationId],
          gateway_settings: [organizationId],
          org_permission_policy: [organizationId.toUpperCase()],
          code_review_memory_preview: [organizationId.toUpperCase()],
        },
      },
    });

    await expect(caller.admin.gatewayConfig.getOrganizationFeatures()).resolves.toEqual({
      byok_private_providers: [],
      org_permission_policy: [organizationId],
      code_review_memory_preview: [organizationId],
    });
    await caller.admin.gatewayConfig.setOrganizationFeatures({
      byok_private_providers: [organizationId],
      org_permission_policy: [organizationId],
      code_review_memory_preview: [organizationId],
    });

    const [row] = await db.select().from(ai_gateway_config);
    expect(row.config).toEqual({
      organization_features: {
        byok_private_providers: [organizationId],
        org_permission_policy: [organizationId],
        code_review_memory_preview: [organizationId],
      },
    });
  });

  it('keeps the routing configuration when organization features are saved', async () => {
    const caller = await createSessionCallerForUser(admin.id);

    await caller.admin.gatewayConfig.set(input);
    await caller.admin.gatewayConfig.setOrganizationFeatures({
      byok_private_providers: ['00000000-0000-4000-8000-000000000001'],
      org_permission_policy: [],
    });

    await expect(caller.admin.gatewayConfig.get()).resolves.toMatchObject({
      vercel_routing_opt_out_models: normalizedOptOutModels,
      note: 'Holding opt-outs',
    });
  });

  it.each([
    'byok_private_providers',
    'org_permission_policy',
    'code_review_memory_preview',
  ] as const)('rejects an invalid organization ID in %s without writing', async feature => {
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.gatewayConfig.setOrganizationFeatures({
        byok_private_providers: [],
        org_permission_policy: [],
        code_review_memory_preview: [],
        [feature]: ['not-an-id'],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await db.select().from(ai_gateway_config)).toEqual([]);
  });

  describe('previewOrganizationFeatures', () => {
    it('normalizes organization IDs and deduplicates them across feature lists', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const first = await createTestOrganization('First preview organization', admin.id, 0);
      const second = await createTestOrganization('Second preview organization', admin.id, 0);

      const preview = await caller.admin.gatewayConfig.previewOrganizationFeatures({
        byok_private_providers: [first.id.toUpperCase(), first.id],
        org_permission_policy: [first.id, second.id.toUpperCase(), second.id],
        code_review_memory_preview: [second.id.toUpperCase(), second.id],
      });

      expect(preview).toHaveLength(2);
      expect(preview).toEqual(
        expect.arrayContaining([
          { id: first.id, name: first.name, isDeleted: false },
          { id: second.id, name: second.name, isDeleted: false },
        ])
      );
      expect(await db.select().from(ai_gateway_config)).toEqual([]);
    });

    it('omits missing IDs and organizations not requested', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const organization = await createTestOrganization('Requested organization', admin.id, 0);
      await createTestOrganization('Unrequested organization', admin.id, 0);

      await expect(
        caller.admin.gatewayConfig.previewOrganizationFeatures({
          byok_private_providers: [crypto.randomUUID()],
          org_permission_policy: [organization.id, crypto.randomUUID()],
        })
      ).resolves.toEqual([{ id: organization.id, name: organization.name, isDeleted: false }]);
    });

    it('includes deleted organizations with isDeleted set to true', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const organization = await createTestOrganization('Deleted organization', admin.id, 0);
      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, organization.id));

      await expect(
        caller.admin.gatewayConfig.previewOrganizationFeatures({
          byok_private_providers: [organization.id],
          org_permission_policy: [],
        })
      ).resolves.toEqual([{ id: organization.id, name: organization.name, isDeleted: true }]);
    });

    it('returns an empty preview for empty feature lists without creating configuration', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.gatewayConfig.previewOrganizationFeatures({
          byok_private_providers: [],
          org_permission_policy: [],
        })
      ).resolves.toEqual([]);
      expect(await db.select().from(ai_gateway_config)).toEqual([]);
    });

    it.each([
      'byok_private_providers',
      'org_permission_policy',
      'code_review_memory_preview',
    ] as const)('rejects invalid IDs in %s without writing configuration', async feature => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.gatewayConfig.previewOrganizationFeatures({
          byok_private_providers: [],
          org_permission_policy: [],
          code_review_memory_preview: [],
          [feature]: ['not-an-id'],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(await db.select().from(ai_gateway_config)).toEqual([]);
    });

    it.each([
      'byok_private_providers',
      'org_permission_policy',
      'code_review_memory_preview',
    ] as const)('rejects more than 1000 entries in %s before deduplication', async feature => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.gatewayConfig.previewOrganizationFeatures({
          byok_private_providers: [],
          org_permission_policy: [],
          code_review_memory_preview: [],
          [feature]: Array.from(
            { length: ORGANIZATION_FEATURE_ORGANIZATIONS_MAX_COUNT + 1 },
            () => 'aaaaaaaa-1111-4111-8111-111111111111'
          ),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(await db.select().from(ai_gateway_config)).toEqual([]);
    });

    it('leaves existing routing configuration and organization features unchanged', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const organization = await createTestOrganization('Unsaved organization', admin.id, 0);
      await caller.admin.gatewayConfig.set(input);
      await caller.admin.gatewayConfig.setOrganizationFeatures({
        byok_private_providers: [],
        org_permission_policy: ['9d278969-5453-4ae3-a51f-a8d2274a7b56'],
      });
      const beforePreview = await db.select().from(ai_gateway_config);

      await expect(
        caller.admin.gatewayConfig.previewOrganizationFeatures({
          byok_private_providers: [organization.id],
          org_permission_policy: [],
        })
      ).resolves.toEqual([{ id: organization.id, name: organization.name, isDeleted: false }]);

      expect(await db.select().from(ai_gateway_config)).toEqual(beforePreview);
    });

    it('rejects non-admin users', async () => {
      const user = await insertTestUser();
      const caller = await createSessionCallerForUser(user.id);
      const organization = await createTestOrganization('Private organization', admin.id, 0);

      await expect(
        caller.admin.gatewayConfig.previewOrganizationFeatures({
          byok_private_providers: [organization.id],
          org_permission_policy: [],
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await db.select().from(ai_gateway_config)).toEqual([]);
    });
  });

  describe('Enkrypt limits', () => {
    const limits = { calls_per_minute: 250, timeout_ms: 45_000, max_scan_characters: 50_000 };

    it('returns the defaults when nothing is stored', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(caller.admin.gatewayConfig.getEnkryptLimits()).resolves.toEqual(
        DEFAULT_ENKRYPT_LIMITS
      );
    });

    it('stores the limits and reads them back', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(caller.admin.gatewayConfig.setEnkryptLimits(limits)).resolves.toEqual(limits);
      await expect(caller.admin.gatewayConfig.getEnkryptLimits()).resolves.toEqual(limits);
      const [row] = await db.select().from(ai_gateway_config);
      expect(row.config).toMatchObject({ enkrypt: limits });
    });

    it('keeps the other configuration keys when saved, and when they are saved', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const organizationId = '9d278969-5453-4ae3-a51f-a8d2274a7b56';

      await caller.admin.gatewayConfig.set(input);
      await caller.admin.gatewayConfig.setOrganizationFeatures({
        byok_private_providers: [organizationId],
        org_permission_policy: [],
      });
      await caller.admin.gatewayConfig.setEnkryptLimits(limits);

      await expect(caller.admin.gatewayConfig.get()).resolves.toMatchObject({
        vercel_routing_opt_out_models: normalizedOptOutModels,
      });
      await expect(caller.admin.gatewayConfig.getOrganizationFeatures()).resolves.toMatchObject({
        byok_private_providers: [organizationId],
      });

      await caller.admin.gatewayConfig.set({ ...input, note: 'Updated' });
      await expect(caller.admin.gatewayConfig.getEnkryptLimits()).resolves.toEqual(limits);
    });

    it.each([
      { calls_per_minute: 0 },
      { calls_per_minute: ENKRYPT_LIMIT_BOUNDS.calls_per_minute.max + 1 },
      { timeout_ms: ENKRYPT_LIMIT_BOUNDS.timeout_ms.min - 1 },
      { timeout_ms: ENKRYPT_LIMIT_BOUNDS.timeout_ms.max + 1 },
      { max_scan_characters: ENKRYPT_LIMIT_BOUNDS.max_scan_characters.min - 1 },
      { max_scan_characters: ENKRYPT_LIMIT_BOUNDS.max_scan_characters.max + 1 },
      { calls_per_minute: 1.5 },
    ])('rejects out-of-range input %o without writing', async override => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.gatewayConfig.setEnkryptLimits({ ...limits, ...override })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(await db.select().from(ai_gateway_config)).toEqual([]);
    });

    it('rejects non-admin users', async () => {
      const user = await insertTestUser();
      const caller = await createSessionCallerForUser(user.id);

      await expect(caller.admin.gatewayConfig.setEnkryptLimits(limits)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(caller.admin.gatewayConfig.getEnkryptLimits()).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    });
  });

  describe('Anthropic user profiles', () => {
    const organizationId = '9d278969-5453-4ae3-a51f-a8d2274a7b56';
    const settings = {
      revision: 0,
      enabled: true,
      start_at: '2026-12-01T09:30:00.000Z',
      opted_in_user_ids: ['user-1', 'user-1', 'user-2'],
      opted_in_organization_ids: [organizationId.toUpperCase()],
      opted_out_user_ids: ['user-3'],
      opted_out_organization_ids: [],
    };
    const normalizedSettings = {
      ...settings,
      revision: 1,
      opted_in_user_ids: ['user-1', 'user-2'],
      opted_in_organization_ids: [organizationId],
    };

    it('returns the disabled defaults when nothing is stored', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(caller.admin.gatewayConfig.getAnthropicUserProfiles()).resolves.toEqual({
        revision: 0,
        enabled: false,
        start_at: null,
        opted_in_user_ids: [],
        opted_in_organization_ids: [],
        opted_out_user_ids: [],
        opted_out_organization_ids: [],
      });
    });

    it('stores normalized settings and reads them back', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(caller.admin.gatewayConfig.setAnthropicUserProfiles(settings)).resolves.toEqual(
        normalizedSettings
      );
      await expect(caller.admin.gatewayConfig.getAnthropicUserProfiles()).resolves.toEqual(
        normalizedSettings
      );
    });

    it('replaces the whole stored object when saved again', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await caller.admin.gatewayConfig.setAnthropicUserProfiles(settings);
      await caller.admin.gatewayConfig.setAnthropicUserProfiles({
        revision: 1,
        enabled: false,
        start_at: null,
        opted_in_user_ids: [],
        opted_in_organization_ids: [],
        opted_out_user_ids: [],
        opted_out_organization_ids: [],
      });

      await expect(caller.admin.gatewayConfig.getAnthropicUserProfiles()).resolves.toMatchObject({
        revision: 2,
        enabled: false,
        start_at: null,
        opted_in_user_ids: [],
      });
    });

    it('rejects a save from a stale revision and leaves the stored settings unchanged', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await caller.admin.gatewayConfig.setAnthropicUserProfiles(settings);
      await expect(
        caller.admin.gatewayConfig.setAnthropicUserProfiles({
          ...settings,
          enabled: false,
          opted_out_user_ids: [],
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });

      await expect(caller.admin.gatewayConfig.getAnthropicUserProfiles()).resolves.toEqual(
        normalizedSettings
      );
    });

    it('rejects a revision ahead of the stored one', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.gatewayConfig.setAnthropicUserProfiles({ ...settings, revision: 1 })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(caller.admin.gatewayConfig.getAnthropicUserProfiles()).resolves.toMatchObject({
        revision: 0,
        enabled: false,
      });
    });

    it('accepts a save with the current revision and increments it each time', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      const first = await caller.admin.gatewayConfig.setAnthropicUserProfiles(settings);
      const second = await caller.admin.gatewayConfig.setAnthropicUserProfiles({
        ...settings,
        revision: first.revision,
        opted_out_user_ids: ['user-3', 'user-4'],
      });

      expect([first.revision, second.revision]).toEqual([1, 2]);
      await expect(caller.admin.gatewayConfig.getAnthropicUserProfiles()).resolves.toMatchObject({
        revision: 2,
        opted_out_user_ids: ['user-3', 'user-4'],
      });
    });

    it('lets only one of two concurrent saves from the same revision win', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      const results = await Promise.allSettled([
        caller.admin.gatewayConfig.setAnthropicUserProfiles(settings),
        caller.admin.gatewayConfig.setAnthropicUserProfiles({ ...settings, enabled: false }),
      ]);

      expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      await expect(caller.admin.gatewayConfig.getAnthropicUserProfiles()).resolves.toMatchObject({
        revision: 1,
      });
    });

    it('rejects an ID that is both opted in and opted out without writing', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.gatewayConfig.setAnthropicUserProfiles({
          ...settings,
          opted_out_user_ids: ['user-1'],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        caller.admin.gatewayConfig.setAnthropicUserProfiles({
          ...settings,
          opted_out_organization_ids: [organizationId],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(await db.select().from(ai_gateway_config)).toEqual([]);
    });

    it('rejects a start date that is not an ISO date-time and an invalid organization ID', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.gatewayConfig.setAnthropicUserProfiles({ ...settings, start_at: 'tomorrow' })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        caller.admin.gatewayConfig.setAnthropicUserProfiles({
          ...settings,
          opted_in_organization_ids: ['not-an-id'],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(await db.select().from(ai_gateway_config)).toEqual([]);
    });

    it('keeps the other configuration keys when saved, and when they are saved', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await caller.admin.gatewayConfig.set(input);
      await caller.admin.gatewayConfig.setOrganizationFeatures({
        byok_private_providers: [],
        org_permission_policy: [organizationId],
      });
      await caller.admin.gatewayConfig.setAnthropicUserProfiles(settings);

      await expect(caller.admin.gatewayConfig.get()).resolves.toMatchObject({
        vercel_routing_opt_out_models: normalizedOptOutModels,
        note: 'Holding opt-outs',
      });
      await expect(caller.admin.gatewayConfig.getOrganizationFeatures()).resolves.toMatchObject({
        org_permission_policy: [organizationId],
      });

      await caller.admin.gatewayConfig.set({ ...input, note: 'Updated' });
      await expect(caller.admin.gatewayConfig.getAnthropicUserProfiles()).resolves.toEqual(
        normalizedSettings
      );
    });

    it('rejects non-admin users', async () => {
      const user = await insertTestUser();
      const caller = await createSessionCallerForUser(user.id);

      await expect(
        caller.admin.gatewayConfig.setAnthropicUserProfiles(settings)
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        caller.admin.gatewayConfig.listAnthropicUserProfileDeletions()
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        caller.admin.gatewayConfig.getAnthropicUserProfilesStatus()
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('reports whether the hash key is configured', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      jest.replaceProperty(process, 'env', {
        ...process.env,
        ANTHROPIC_USER_PROFILE_HASH_KEY: Buffer.alloc(32, 1).toString('base64'),
      });
      try {
        await expect(caller.admin.gatewayConfig.getAnthropicUserProfilesStatus()).resolves.toEqual(
          expect.objectContaining({ hashKeyConfigured: true })
        );

        jest.replaceProperty(process, 'env', {
          ...process.env,
          ANTHROPIC_USER_PROFILE_HASH_KEY: '',
        });
        await expect(caller.admin.gatewayConfig.getAnthropicUserProfilesStatus()).resolves.toEqual(
          expect.objectContaining({ hashKeyConfigured: false })
        );

        // A failed read is not reported as a missing key.
        const read: ServerSecretRead = async () => {
          throw new Error('STS unavailable');
        };
        read.fromSts = name => name === 'ANTHROPIC_USER_PROFILE_HASH_KEY';
        read.many = async () => {
          throw new Error('STS unavailable');
        };
        installServerSecretRead(read);
        await expect(caller.admin.gatewayConfig.getAnthropicUserProfilesStatus()).rejects.toThrow(
          'STS unavailable'
        );
      } finally {
        delete globalThis.__kilocodeServerSecretRead;
        jest.restoreAllMocks();
      }
    });

    it('lists pending deletions first, then deletions of the last 30 days newest first', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
      await db.insert(anthropic_user_profile_deletions).values([
        {
          user_profile_id: 'uprof_expired',
          reason: 'unlinked',
          queued_at: daysAgo(40),
          deleted_at: daysAgo(31),
        },
        {
          user_profile_id: 'uprof_new',
          reason: 'user_blocked',
          kilo_user_id: admin.id,
          queued_at: daysAgo(1),
          deleted_at: daysAgo(0.5),
        },
        {
          user_profile_id: 'uprof_mid',
          reason: 'unlinked',
          queued_at: daysAgo(4),
          deleted_at: daysAgo(3),
        },
        {
          user_profile_id: 'uprof_pending_old',
          reason: 'unlinked',
          queued_at: daysAgo(20),
          attempt_count: 5,
          last_attempt_at: daysAgo(1),
          deleted_at: null,
        },
        {
          user_profile_id: 'uprof_pending_new',
          reason: 'unlinked',
          queued_at: daysAgo(0.1),
          deleted_at: null,
        },
      ]);

      const rows = await caller.admin.gatewayConfig.listAnthropicUserProfileDeletions();

      expect(rows.map(row => row.user_profile_id)).toEqual([
        'uprof_pending_new',
        'uprof_pending_old',
        'uprof_new',
        'uprof_mid',
      ]);
      expect(rows[1]).toMatchObject({ attempt_count: 5, deleted_at: null });
      expect(rows[2]).toMatchObject({ reason: 'user_blocked', kilo_user_id: admin.id });
    });
  });
});
