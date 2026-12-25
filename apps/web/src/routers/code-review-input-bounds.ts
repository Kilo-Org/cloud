import * as z from 'zod';

/**
 * Bounds shared by the personal and organization review configuration inputs. Both write the same
 * JSONB config, so one caller must not be able to store more than the other.
 */
export const MAX_SELECTED_REPOSITORIES = 1000;

export const focusAreasField = z.array(z.string().max(200)).max(50);
export const customInstructionsField = z.string().max(50_000);
/** Keep in sync with `RepositoryModelOverrideSchema.model_slug`. */
export const modelSlugField = z.string().max(512);

/** Numeric for GitHub and GitLab, a UUID string for Bitbucket. */
export const organizationRepositoryIdField = z.union([z.number(), z.string().max(100)]);
export const organizationRepositoryIdsField = z
  .array(organizationRepositoryIdField)
  .max(MAX_SELECTED_REPOSITORIES);

export const manuallyAddedRepositoriesField = z
  .array(
    z.object({
      id: z.number(),
      name: z.string().max(511),
      full_name: z.string().max(511),
      private: z.boolean(),
    })
  )
  .max(MAX_SELECTED_REPOSITORIES);
