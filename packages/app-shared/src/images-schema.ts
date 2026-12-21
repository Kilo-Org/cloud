/**
 * Generic schema and type for image attachments.
 *
 * This file is intentionally isolated to avoid circular dependencies.
 * It can be imported from multiple feature modules.
 *
 * R2 path structure: {bucket}/{userId}/{path}/{filename}
 * - userId is derived from the authenticated user context
 * - path is app-specific (e.g., "cloud-agent/session123")
 * - files is a required, ordered, non-empty list of filenames to download
 */
import * as z from 'zod';

/**
 * Generic images schema for attaching images to prompts.
 */
export const imagesSchema = z
  .object({
    /**
     * App-specific path within the user's namespace.
     * Examples: "cloud-agent/session-456"
     */
    path: z.string().min(1).max(500),
    /**
     * Required, ordered, non-empty list of filenames to download.
     */
    files: z.array(z.string().max(255)).min(1),
  })
  .optional();

/**
 * Image attachments with a path and a required, ordered, non-empty list of filenames.
 * The image attachment object itself is optional.
 * Derived from imagesSchema zod validator.
 */
export type Images = NonNullable<z.infer<typeof imagesSchema>>;
