import type { LedgerDatabase, LedgerTransaction } from '@kilocode/db/operation-ledger';
import type { z } from 'zod';
import type {
  combinedProfileMetadataResultSchema,
  combinedProfilesResultSchema,
  mcpServerConfigFragmentSchema,
  profileAgentResponseSchema,
  profileCommandResponseSchema,
  profileInstructionMetadataSchema,
  profileInstructionResponseSchema,
  profileKiloCommandResponseSchema,
  profileMcpServerResponseSchema,
  profileMetadataSchema,
  profileMetadataWithOwnerSchema,
  profileOverviewSchema,
  profileOwnerTypeSchema,
  profileResponseSchema,
  profileResponseWithOwnerSchema,
  profileSelectorSummarySchema,
  profileSkillResponseSchema,
  profileSummarySchema,
  profileSummaryWithOwnerSchema,
  profileVarResponseSchema,
} from './contracts/profiles';

/** Owner type for agent environment profiles - exactly one of organizationId or userId must be set. */
export type ProfileOwner = { type: 'organization'; id: string } | { type: 'user'; id: string };

/** Accepts a pool-backed database or an open transaction so callers can compose writes. */
export type ProfileDatabase = LedgerDatabase;

/**
 * Work that must run inside one transaction. The type keeps every creation
 * step in one unit: the locks are transaction-scoped, and the cap check and
 * the insert read the same snapshot.
 */
export type ProfileTransaction = LedgerTransaction;

export type RepositoryPlatform = 'github' | 'gitlab';

export type ProfileOwnerType = z.infer<typeof profileOwnerTypeSchema>;

/** Profile variable response type (for API responses). Secret values are masked. */
export type ProfileVarResponse = z.infer<typeof profileVarResponseSchema>;

export type ProfileCommandResponse = z.infer<typeof profileCommandResponseSchema>;

/**
 * Sanitized representation of an MCP server on a profile. Secret env/header
 * values are masked as the placeholder string `"••••"` so the UI can show
 * key names and count without ever exposing plaintext or ciphertext to the
 * browser.
 */
export type ProfileMcpServerResponse = z.infer<typeof profileMcpServerResponseSchema>;

/**
 * CLI-native MCP config fragment with env/header values always as strings.
 * On GET responses the strings are the masked placeholder; in request inputs
 * they are the plaintext value the caller wants encrypted at-rest.
 */
export type McpServerConfigFragment = z.infer<typeof mcpServerConfigFragmentSchema>;

/** Placeholder returned in place of encrypted env/header values on GET responses. */
export { MASKED_SECRET_VALUE } from '@kilocode/app-shared/agent-profile';

/** Skill response (as returned from the API). Includes raw markdown since the markdown *is* the artifact. */
export type ProfileSkillResponse = z.infer<typeof profileSkillResponseSchema>;

export type ProfileAgentResponse = z.infer<typeof profileAgentResponseSchema>;

export type ProfileKiloCommandResponse = z.infer<typeof profileKiloCommandResponseSchema>;

/** Instruction metadata returned by list reads that never select file contents. */
export type ProfileInstructionMetadata = z.infer<typeof profileInstructionMetadataSchema>;

/**
 * Instruction response (as returned from the API). The name is the rules
 * filename slug; the file is materialized as `.kilocode/rules/<name>.md`.
 */
export type ProfileInstructionResponse = z.infer<typeof profileInstructionResponseSchema>;

export type ProfileResponse = z.infer<typeof profileResponseSchema>;

export type ProfileResponseWithOwner = z.infer<typeof profileResponseWithOwnerSchema>;

export type ProfileMetadata = z.infer<typeof profileMetadataSchema>;

export type ProfileMetadataWithOwner = z.infer<typeof profileMetadataWithOwnerSchema>;

export type ProfileSummary = z.infer<typeof profileSummarySchema>;

export type ProfileSummaryWithOwner = z.infer<typeof profileSummaryWithOwnerSchema>;

export type ProfileSelectorSummary = z.infer<typeof profileSelectorSummarySchema>;

export type ProfileOverview = z.infer<typeof profileOverviewSchema>;

/** Combined profiles result for org context - returns both org and personal profiles with effective default. */
export type CombinedProfilesResult = z.infer<typeof combinedProfilesResultSchema>;

/** Combined metadata-only profiles result for org context. */
export type CombinedProfileMetadataResult = z.infer<typeof combinedProfileMetadataResultSchema>;
