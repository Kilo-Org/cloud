import { StoredAgentConfigSchema } from '@kilocode/db/schema-types';
import * as z from 'zod';

/**
 * Profiles one owner may hold: a user through `owned_by_user_id`, or an
 * organization through `owned_by_organization_id`.
 *
 * The `MAX_PROFILE_*` caps beside this one bound a single profile's
 * collections. This bounds how many profiles exist next to each other. It
 * applies to new profiles only: an owner already above it keeps every profile
 * it holds readable, editable, deletable and selectable as a default.
 */
export const MAX_OWNER_PROFILES = 100;

/** Most repository-to-profile bindings one user or organization may hold. */
export const MAX_OWNER_REPO_BINDINGS = 2_000;

export const profileOwnerTypeSchema = z.enum(['organization', 'user']);

export const profileMetadataSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  isDefault: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const profileMetadataWithOwnerSchema = profileMetadataSchema.extend({
  ownerType: profileOwnerTypeSchema,
});

/** Selector list row for org-only pickers: metadata plus the two rendered counts. */
export const profileSelectorSummarySchema = profileMetadataSchema.extend({
  varCount: z.number(),
  commandCount: z.number(),
});

export const profileSummarySchema = profileSelectorSummarySchema.extend({
  mcpServerCount: z.number(),
  skillCount: z.number(),
  agentCount: z.number(),
  kiloCommandCount: z.number(),
  instructionCount: z.number(),
});

export const profileSummaryWithOwnerSchema = profileSummarySchema.extend({
  ownerType: profileOwnerTypeSchema,
});

export const profileOverviewSchema = profileSummarySchema.extend({
  lastUsedAt: z.iso.datetime().nullable(),
});

export const profileVarResponseSchema = z.object({
  delivery: z.enum(['env', 'network']).optional(),
  allowedHosts: z.array(z.string()).nullable().optional(),
  locations: z.array(z.string()).nullable().optional(),
  key: z.string(),
  value: z.string(),
  isSecret: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const profileCommandResponseSchema = z.object({
  sequence: z.number(),
  command: z.string(),
});

export const mcpServerLocalConfigSchema = z.object({
  command: z.array(z.string()),
  environment: z.record(z.string(), z.string()).optional(),
});

export const mcpServerRemoteConfigSchema = z.object({
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
});

export const mcpServerConfigFragmentSchema = z.union([
  mcpServerLocalConfigSchema,
  mcpServerRemoteConfigSchema,
]);

export const profileMcpServerResponseSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  type: z.enum(['local', 'remote']),
  enabled: z.boolean(),
  timeout: z.number().nullable(),
  /** env/header values are always the masked placeholder on GET responses. */
  config: mcpServerConfigFragmentSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const profileSkillResponseSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  sourceType: z.enum(['marketplace', 'custom', 'skills-sh']),
  sourceUrl: z.string().nullable(),
  rawMarkdown: z.string(),
  files: z.record(z.string(), z.string()),
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const profileAgentResponseSchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  name: z.string(),
  config: StoredAgentConfigSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const profileKiloCommandResponseSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  template: z.string(),
  agent: z.string().nullable(),
  model: z.string().nullable(),
  subtask: z.boolean(),
  enabled: z.boolean(),
  sortOrder: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const profileInstructionMetadataSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const profileInstructionResponseSchema = profileInstructionMetadataSchema.extend({
  content: z.string(),
});

export const profileResponseSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  isDefault: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUsedAt: z.iso.datetime().nullable(),
  vars: z.array(profileVarResponseSchema),
  commands: z.array(profileCommandResponseSchema),
  mcpServers: z.array(profileMcpServerResponseSchema),
  skills: z.array(profileSkillResponseSchema),
  agents: z.array(profileAgentResponseSchema),
  kiloCommands: z.array(profileKiloCommandResponseSchema),
  instructions: z.array(profileInstructionResponseSchema),
});

export const profileResponseWithOwnerSchema = profileResponseSchema.extend({
  ownerType: profileOwnerTypeSchema,
});

/** Combined profiles result for org context - returns both org and personal profiles with effective default. */
export const combinedProfilesResultSchema = z.object({
  orgProfiles: z.array(profileSummaryWithOwnerSchema),
  personalProfiles: z.array(profileSummaryWithOwnerSchema),
  effectiveDefaultId: z.uuid().nullable(),
});

/** Combined metadata-only profiles result for org context. */
export const combinedProfileMetadataResultSchema = z.object({
  orgProfiles: z.array(profileMetadataWithOwnerSchema),
  personalProfiles: z.array(profileMetadataWithOwnerSchema),
  effectiveDefaultId: z.uuid().nullable(),
});
