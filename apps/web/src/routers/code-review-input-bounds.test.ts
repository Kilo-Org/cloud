import { describe, expect, it } from '@jest/globals';
import * as z from 'zod';
import {
  buildPatchReviewConfigInputSchema,
  buildSaveReviewConfigInputSchema,
} from '@/routers/code-review-input-bounds';

const sharedOptions = {
  platform: z.enum(['github', 'gitlab']).default('github'),
  selectedRepositoryIds: z.array(z.number()).max(10),
  repositoryId: z.number(),
  sandboxAllocation: z.string(),
};

const saveKeys = [
  'platform',
  'reviewStyle',
  'focusAreas',
  'customInstructions',
  'modelSlug',
  'thinkingEffort',
  'repositorySelectionMode',
  'selectedRepositoryIds',
  'manuallyAddedRepositories',
  'repositoryModelOverrides',
  'excludedBaseBranches',
  'repositoryExcludedBaseBranches',
  'disableReviewMd',
  'reviewGuidelineSourceRepositories',
  'skipBotPullRequests',
  'autoResolveFixedThreads',
  'gateThreshold',
  'sandboxAllocation',
  'autoConfigureWebhooks',
];

const patchKeys = [
  'platform',
  'reviewStyle',
  'focusAreas',
  'customInstructions',
  'modelSlug',
  'thinkingEffort',
  'repositorySelectionMode',
  'selectedRepositoryIds',
  'selectedRepositoryDelta',
  'manuallyAddedRepositories',
  'repositoryModelOverrides',
  'excludedBaseBranches',
  'repositoryExcludedBaseBranches',
  'disableReviewMd',
  'reviewGuidelineSourceRepositories',
  'skipBotPullRequests',
  'autoResolveFixedThreads',
  'gateThreshold',
  'sandboxAllocation',
  'autoConfigureWebhooks',
  'isEnabled',
  'allowPartialEnable',
];

describe('review config input schema builders', () => {
  it('keeps catalog-visible property order for leading, extra, and trailing shapes', () => {
    const saveSchema = buildSaveReviewConfigInputSchema({
      ...sharedOptions,
      leadingShape: { organizationId: z.string() },
      extraShape: { legacyField: z.string().optional() },
      trailingShape: {
        council: z.string().nullable().optional(),
        councilEnabledRepositoryIds: z.array(z.string()).optional(),
      },
    });
    expect(Object.keys(saveSchema.shape)).toEqual([
      'organizationId',
      'legacyField',
      ...saveKeys.slice(0, 17),
      'council',
      'councilEnabledRepositoryIds',
      ...saveKeys.slice(17),
    ]);

    const patchSchema = buildPatchReviewConfigInputSchema({
      ...sharedOptions,
      selectedRepositoryDeltaId: z.number(),
      leadingShape: { organizationId: z.string() },
      extraShape: { legacyField: z.string().optional() },
      trailingShape: {
        council: z.string().nullable().optional(),
        councilEnabledRepositoryIds: z.array(z.string()).optional(),
      },
    });
    expect(Object.keys(patchSchema.shape)).toEqual([
      'organizationId',
      'legacyField',
      ...patchKeys.slice(0, 18),
      'council',
      'councilEnabledRepositoryIds',
      ...patchKeys.slice(18),
    ]);
  });

  it('never lets extension shapes override or reorder fixed fields', () => {
    const collisionExtension = {
      platform: z.boolean(),
      reviewStyle: z.boolean(),
      gateThreshold: z.boolean(),
      sandboxAllocation: z.boolean(),
      autoConfigureWebhooks: z.boolean(),
      isEnabled: z.boolean(),
      allowPartialEnable: z.boolean(),
      council: z.boolean().optional(),
    };
    const saveSchema = buildSaveReviewConfigInputSchema({
      ...sharedOptions,
      leadingShape: {
        platform: z.boolean(),
        sandboxAllocation: z.boolean(),
        autoConfigureWebhooks: z.boolean(),
        organizationId: z.string(),
      },
      extraShape: {
        platform: z.boolean(),
        reviewStyle: z.boolean(),
        sandboxAllocation: z.boolean(),
      },
      trailingShape: collisionExtension,
    });

    expect(Object.keys(saveSchema.shape)).toEqual([
      'organizationId',
      ...saveKeys.slice(0, 17),
      'isEnabled',
      'allowPartialEnable',
      'council',
      ...saveKeys.slice(17),
    ]);
    expect(saveSchema.shape.platform.safeParse('github').success).toBe(true);
    expect(saveSchema.shape.platform.safeParse(true).success).toBe(false);
    expect(saveSchema.shape.reviewStyle.safeParse('balanced').success).toBe(true);
    expect(saveSchema.shape.reviewStyle.safeParse(true).success).toBe(false);
    expect(saveSchema.shape.gateThreshold.safeParse('off').success).toBe(true);
    expect(saveSchema.shape.gateThreshold.safeParse(true).success).toBe(false);
    expect(saveSchema.shape.sandboxAllocation.safeParse('standard').success).toBe(true);
    expect(saveSchema.shape.sandboxAllocation.safeParse(true).success).toBe(false);
    expect(saveSchema.shape.sandboxAllocation.safeParse(null).success).toBe(true);
    expect(saveSchema.shape.autoConfigureWebhooks.safeParse(true).success).toBe(true);
    expect(saveSchema.shape.autoConfigureWebhooks.safeParse('yes').success).toBe(false);
    expect(saveSchema.shape.council.safeParse(true).success).toBe(true);
    expect(saveSchema.shape.council.safeParse('yes').success).toBe(false);

    const patchSchema = buildPatchReviewConfigInputSchema({
      ...sharedOptions,
      selectedRepositoryDeltaId: z.number(),
      leadingShape: {
        platform: z.boolean(),
        sandboxAllocation: z.boolean(),
        autoConfigureWebhooks: z.boolean(),
        organizationId: z.string(),
      },
      extraShape: {
        platform: z.boolean(),
        reviewStyle: z.boolean(),
        sandboxAllocation: z.boolean(),
      },
      trailingShape: collisionExtension,
    });

    expect(Object.keys(patchSchema.shape)).toEqual([
      'organizationId',
      ...patchKeys.slice(0, 18),
      'council',
      ...patchKeys.slice(18),
    ]);
    expect(patchSchema.shape.platform.safeParse('github').success).toBe(true);
    expect(patchSchema.shape.platform.safeParse(true).success).toBe(false);
    expect(patchSchema.shape.reviewStyle.safeParse('balanced').success).toBe(true);
    expect(patchSchema.shape.reviewStyle.safeParse(true).success).toBe(false);
    expect(patchSchema.shape.gateThreshold.safeParse('off').success).toBe(true);
    expect(patchSchema.shape.gateThreshold.safeParse(true).success).toBe(false);
    expect(patchSchema.shape.sandboxAllocation.safeParse('standard').success).toBe(true);
    expect(patchSchema.shape.sandboxAllocation.safeParse(true).success).toBe(false);
    expect(patchSchema.shape.autoConfigureWebhooks.safeParse(true).success).toBe(true);
    expect(patchSchema.shape.autoConfigureWebhooks.safeParse('yes').success).toBe(false);
    expect(patchSchema.shape.council.safeParse(true).success).toBe(true);
    expect(patchSchema.shape.council.safeParse('yes').success).toBe(false);
    expect(patchSchema.shape.isEnabled.safeParse(true).success).toBe(true);
    expect(patchSchema.shape.isEnabled.safeParse('yes').success).toBe(false);
    expect(patchSchema.shape.allowPartialEnable.safeParse(true).success).toBe(true);
    expect(patchSchema.shape.allowPartialEnable.safeParse('yes').success).toBe(false);

    // Compile-time guard: colliding extension keys must not override fixed field types.
    type SaveInput = z.infer<typeof saveSchema>;
    type PatchInput = z.infer<typeof patchSchema>;
    const savePlatform: SaveInput['platform'] = 'github';
    const saveAutoConfigureWebhooks: SaveInput['autoConfigureWebhooks'] = true;
    const patchPlatform: PatchInput['platform'] = 'github';
    const patchSandboxAllocation: PatchInput['sandboxAllocation'] = 'standard';
    // @ts-expect-error platform is a string enum, not the colliding boolean extension field
    const badSavePlatform: SaveInput['platform'] = true;
    // @ts-expect-error autoConfigureWebhooks is boolean, not the colliding extension field
    const badSaveAutoConfigureWebhooks: SaveInput['autoConfigureWebhooks'] = 'yes';
    // @ts-expect-error platform is a string enum, not the colliding boolean extension field
    const badPatchPlatform: PatchInput['platform'] = true;
    // @ts-expect-error sandboxAllocation is a string field, not the colliding boolean field
    const badPatchSandboxAllocation: PatchInput['sandboxAllocation'] = true;
    expect([
      savePlatform,
      saveAutoConfigureWebhooks,
      patchPlatform,
      patchSandboxAllocation,
      badSavePlatform,
      badSaveAutoConfigureWebhooks,
      badPatchPlatform,
      badPatchSandboxAllocation,
    ]).toHaveLength(8);
  });
});
