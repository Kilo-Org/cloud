import { githubRepoPathSchema } from '@kilocode/worker-utils/cloud-agent-authority';
import { z } from 'zod';
import { canonicalOrganizationUuidSchema } from './organization-id';

const pageSchema = z.int().min(1).max(100);

export const listHostedWorkspaceRepositoriesInput = z.strictObject({
  organizationId: canonicalOrganizationUuidSchema,
  integrationId: z.uuid(),
  primaryRepo: githubRepoPathSchema,
  page: pageSchema.optional(),
});

export const listHostedWorkspaceRepositoriesOutput = z.strictObject({
  hostedAdditionalRepositoriesVersion: z.literal(1),
  repositories: z
    .array(
      z.strictObject({
        id: z.int().positive(),
        fullName: githubRepoPathSchema,
        private: z.boolean(),
      })
    )
    .max(100),
  nextPage: pageSchema.optional(),
});
