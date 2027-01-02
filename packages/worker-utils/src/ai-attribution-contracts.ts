import {
  ATTRIBUTION_ORGANIZATION_ROLES,
  isAttributionOrganizationRole,
  type AttributionOrganizationRole,
} from '@kilocode/app-shared/organizations';
import { z } from 'zod';

export { ATTRIBUTION_ORGANIZATION_ROLES, isAttributionOrganizationRole };
export type { AttributionOrganizationRole };

// Named limits for attribution tracking request validation, sized from the
// real client payloads: one entry per diff line, up to a whole rewritten file.
// An added line carries the SHA-1 hex digest of its content, which is what both
// the client and the web matcher compute. A removed line has no content in the
// new file, so the client sends an empty placeholder hash for it.
export const MAX_TRACK_LINE_ENTRIES = 2048;
const ADDED_LINE_HASH_PATTERN = /^[0-9a-f]{40}$/;
const REMOVED_LINE_HASH_PATTERN = /^(?:[0-9a-f]{40})?$/;
export const MAX_TRACK_ID_LENGTH = 256;
// The code-indexing storage layer accepts project identifiers up to this
// length, so the track schema must admit the same values.
export const MAX_TRACK_PROJECT_ID_LENGTH = 512;
export const MAX_TRACK_FILE_PATH_LENGTH = 1024;
export const MAX_TRACK_BODY_BYTES = 256 * 1024;

// The stored attribution states. Both the request contracts and the SQLite
// schema derive their allowed values from this list.
export const ATTRIBUTION_STATUSES = ['accepted', 'rejected'] as const;
export const AttributionStatus = z.enum(ATTRIBUTION_STATUSES);
export type AttributionStatus = z.infer<typeof AttributionStatus>;

const addedLineSchema = z.object({
  line_number: z.number().int().min(0),
  line_hash: z.string().regex(ADDED_LINE_HASH_PATTERN, 'Expected a SHA-1 hex line hash'),
});

const removedLineSchema = z.object({
  line_number: z.number().int().min(0),
  line_hash: z
    .string()
    .regex(REMOVED_LINE_HASH_PATTERN, 'Expected a SHA-1 hex line hash or an empty placeholder'),
});

export type AttributionsTrackRequestBody = z.infer<typeof AttributionsTrackRequestBody>;
export const AttributionsTrackRequestBody = z.object({
  // project_id and file_path name the Durable Object, so they are kept exactly
  // as the client sends them and only bounded in length.
  project_id: z.string().min(1).max(MAX_TRACK_PROJECT_ID_LENGTH),
  branch: z.string().min(1).max(MAX_TRACK_ID_LENGTH),
  file_path: z.string().min(1).max(MAX_TRACK_FILE_PATH_LENGTH),
  status: AttributionStatus,
  task_id: z.string().max(MAX_TRACK_ID_LENGTH).nullable(),
  lines_added: addedLineSchema.array().max(MAX_TRACK_LINE_ENTRIES),
  lines_removed: removedLineSchema.array().max(MAX_TRACK_LINE_ENTRIES),
});

export type AdminTrackAttributionRequest = z.infer<typeof AdminTrackAttributionRequest>;
export const AdminTrackAttributionRequest = AttributionsTrackRequestBody.extend({
  user_id: z.string().min(1).max(MAX_TRACK_ID_LENGTH),
  organization_id: z.string().min(1).max(MAX_TRACK_ID_LENGTH),
});

export type AttributionWhoamiData = z.infer<typeof AttributionWhoamiData>;
export const AttributionWhoamiData = z.object({
  user_id: z.string(),
  organization_id: z.string(),
  organization_role: z.enum(['owner', 'member']),
});

export type AttributionTrackResult = z.infer<typeof AttributionTrackResult>;
export const AttributionTrackResult = z.object({
  id: z.number(),
  user_id: z.string(),
  project_id: z.string(),
  organization_id: z.string().nullable(),
  branch: z.string(),
  file_path: z.string(),
  status: AttributionStatus,
  task_id: z.string().nullable(),
  created_at: z.string(),
  linesAdded: z.number().int().nonnegative(),
  linesRemoved: z.number().int().nonnegative(),
});

export type AttributionWhoamiResponse = z.infer<typeof AttributionWhoamiResponse>;
export const AttributionWhoamiResponse = z.discriminatedUnion('success', [
  z.object({
    success: z.literal(true),
    data: AttributionWhoamiData,
  }),
  z.object({
    success: z.literal(false),
    error: z.string(),
  }),
]);

export type AttributionTrackResponse = z.infer<typeof AttributionTrackResponse>;
export const AttributionTrackResponse = z.discriminatedUnion('success', [
  z.object({
    success: z.literal(true),
    data: AttributionTrackResult,
  }),
  z.object({
    success: z.literal(false),
    error: z.string(),
  }),
]);

export type OrganizationJWTPayload = z.infer<typeof OrganizationJWTPayload>;
export const OrganizationJWTPayload = z.object({
  version: z.literal(3),
  kiloUserId: z.string(),
  organizationId: z.string(),
  organizationRole: z.enum(ATTRIBUTION_ORGANIZATION_ROLES),
  // Present on every organization and delegated token, as a string or an explicit null.
  // Absent only on internal service tokens, which carry no organization role.
  apiTokenPepper: z.string().nullable().optional(),
  iat: z.number().optional(),
  exp: z.number().optional(),
});

// Admin reads resolve identity from the same fields, so they are left exactly
// as stored.
export type AdminAttributionsQueryParams = z.infer<typeof AdminAttributionsQueryParams>;
export const AdminAttributionsQueryParams = z.object({
  organization_id: z.string().min(1),
  project_id: z.string().min(1),
  file_path: z.string().min(1),
  branch: z.string().min(1).optional(),
});

export type AdminDebugDataCursor = z.infer<typeof AdminDebugDataCursor>;
export const AdminDebugDataCursor = z.object({
  created_at: z.string().min(1),
  id: z.number().int(),
});

export const AttributionDebugCursor = AdminDebugDataCursor;
export type AttributionDebugCursor = z.infer<typeof AdminDebugDataCursor>;

export type AttributionLineRecord = z.infer<typeof AttributionLineRecord>;
export const AttributionLineRecord = z.object({
  id: z.number(),
  attributions_metadata_id: z.number(),
  line_number: z.number(),
  line_hash: z.string(),
});

export type AttributionSummary = z.infer<typeof AttributionSummary>;
export const AttributionSummary = z.object({
  total_attributions: z.number(),
  total_lines_added: z.number(),
  total_lines_removed: z.number(),
  by_status: z.record(z.string(), z.number()),
  by_branch: z.record(z.string(), z.number()),
});

export type AttributionDebugRow = z.infer<typeof AttributionDebugRow>;
export const AttributionDebugRow = z.object({
  id: z.number(),
  user_id: z.string(),
  organization_id: z.string().nullable(),
  project_id: z.string(),
  branch: z.string(),
  file_path: z.string(),
  status: AttributionStatus,
  task_id: z.string().nullable(),
  created_at: z.string(),
  lines_added: z.array(AttributionLineRecord),
  lines_removed: z.array(AttributionLineRecord),
  lines_added_count: z.number().optional(),
  lines_removed_count: z.number().optional(),
});

export type AttributionDebugData = z.infer<typeof AttributionDebugData>;
export const AttributionDebugData = z.object({
  attributions: z.array(AttributionDebugRow),
  summary: AttributionSummary,
  instance_summary: AttributionSummary,
  nextCursor: AttributionDebugCursor.nullable(),
});

export type AdminDebugDataResponse = z.infer<typeof AdminDebugDataResponse>;
export const AdminDebugDataResponse = z.discriminatedUnion('success', [
  z.object({
    success: z.literal(true),
    data: z.object({
      doKey: z.string(),
      attributions: z.array(AttributionDebugRow),
      summary: AttributionSummary,
      // Optional because an older Worker deploy may not include the instance
      // totals yet while rolling out.
      instance_summary: AttributionSummary.optional(),
      nextCursor: AttributionDebugCursor.nullable().optional(),
    }),
  }),
  z.object({
    success: z.literal(false),
    error: z.string(),
  }),
]);

export const AdminDebugDataLimit = z.number().int().min(1).max(200);
export const AdminAttributionEventsLimit = z.number().int().min(1).max(200);
export const AdminAttributionId = z.number().int().positive();

export type AdminDebugDataInput = z.infer<typeof AdminDebugDataInput>;
export const AdminDebugDataInput = AdminAttributionsQueryParams.extend({
  limit: AdminDebugDataLimit.optional(),
  cursor: AdminDebugDataCursor.optional(),
});

export type AdminDebugDataQueryParams = z.infer<typeof AdminDebugDataQueryParams>;
export const AdminDebugDataQueryParams = AdminDebugDataInput.extend({
  limit: z.coerce.number().pipe(AdminDebugDataLimit).optional(),
});

export type AdminAttributionEventsQueryParams = z.infer<typeof AdminAttributionEventsQueryParams>;
export const AdminAttributionEventsQueryParams = AdminAttributionsQueryParams.extend({
  limit: z.coerce.number().pipe(AdminAttributionEventsLimit).optional(),
  cursor: AdminDebugDataCursor.optional(),
});

export type AttributionEventResponse = z.infer<typeof AttributionEventResponse>;
export const AttributionEventResponse = z.object({
  id: z.number(),
  taskId: z.string().nullable(),
  lineHashes: z.array(z.string()),
  // Optional so an older Worker deploy remains valid while rolling out.
  lineHashCount: z.number().optional(),
});

export type AdminDeleteAttributionInput = z.infer<typeof AdminDeleteAttributionInput>;
export const AdminDeleteAttributionInput = AdminAttributionsQueryParams.omit({
  branch: true,
}).extend({
  attribution_id: AdminAttributionId,
});

export type AdminDeleteAttributionParams = z.infer<typeof AdminDeleteAttributionParams>;
export const AdminDeleteAttributionParams = AdminDeleteAttributionInput.extend({
  attribution_id: z.coerce.number().pipe(AdminAttributionId),
});
