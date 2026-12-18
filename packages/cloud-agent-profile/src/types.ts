import type { AgentConfig } from '@kilocode/db/schema-types';
import type { LedgerDatabase, LedgerTransaction } from '@kilocode/db/operation-ledger';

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

export type ProfileOwnerType = ProfileOwner['type'];

/** Profile variable response type (for API responses). Secret values are masked. */
export type ProfileVarResponse = {
  delivery?: 'env' | 'network';
  allowedHosts?: string[] | null;
  locations?: string[] | null;
  key: string;
  value: string; // Masked as '***' for secrets
  isSecret: boolean;
  createdAt: string;
  updatedAt: string;
};

export type ProfileCommandResponse = {
  sequence: number;
  command: string;
};

/**
 * Sanitized representation of an MCP server on a profile. Secret env/header
 * values are masked as the placeholder string `"••••"` so the UI can show
 * key names and count without ever exposing plaintext or ciphertext to the
 * browser.
 */
export type ProfileMcpServerResponse = {
  id: string;
  name: string;
  type: 'local' | 'remote';
  enabled: boolean;
  timeout: number | null;
  /** CLI-native config with env/header values masked. */
  config: McpServerConfigFragment;
  createdAt: string;
  updatedAt: string;
};

/**
 * CLI-native MCP config fragment with env/header values always as strings.
 * On GET responses the strings are the masked placeholder; in request inputs
 * they are the plaintext value the caller wants encrypted at-rest.
 */
export type McpServerConfigFragment =
  | {
      command: string[];
      environment?: Record<string, string>;
    }
  | {
      url: string;
      headers?: Record<string, string>;
    };

/** Placeholder returned in place of encrypted env/header values on GET responses. */
export const MASKED_SECRET_VALUE = '\u2022\u2022\u2022\u2022';

/** Skill response (as returned from the API). Includes raw markdown since the markdown *is* the artifact. */
export type ProfileSkillResponse = {
  id: string;
  name: string;
  description: string | null;
  sourceType: 'marketplace' | 'custom' | 'skills-sh';
  sourceUrl: string | null;
  rawMarkdown: string;
  /** Companion files (excluding SKILL.md). Relative path → content. */
  files: Record<string, string>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type ProfileAgentResponse = {
  id: string;
  slug: string;
  name: string;
  config: AgentConfig;
  createdAt: string;
  updatedAt: string;
};

export type ProfileKiloCommandResponse = {
  id: string;
  name: string;
  description: string | null;
  template: string;
  agent: string | null;
  model: string | null;
  subtask: boolean;
  enabled: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};

/**
 * Instruction response (as returned from the API). The name is the rules
 * filename slug; the file is materialized as `.kilocode/rules/<name>.md`.
 */
export type ProfileInstructionResponse = {
  id: string;
  name: string;
  content: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type ProfileResponse = {
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  vars: ProfileVarResponse[];
  commands: ProfileCommandResponse[];
  mcpServers: ProfileMcpServerResponse[];
  skills: ProfileSkillResponse[];
  agents: ProfileAgentResponse[];
  kiloCommands: ProfileKiloCommandResponse[];
  instructions: ProfileInstructionResponse[];
};

export type ProfileResponseWithOwner = ProfileResponse & {
  ownerType: ProfileOwnerType;
};

export type ProfileMetadata = {
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
};

export type ProfileSummary = ProfileMetadata & {
  varCount: number;
  commandCount: number;
  mcpServerCount: number;
  skillCount: number;
  agentCount: number;
  kiloCommandCount: number;
  instructionCount: number;
};

export type ProfileSummaryWithOwner = ProfileSummary & {
  ownerType: ProfileOwnerType;
};

/** Combined profiles result for org context - returns both org and personal profiles with effective default. */
export type CombinedProfilesResult = {
  orgProfiles: ProfileSummaryWithOwner[];
  personalProfiles: ProfileSummaryWithOwner[];
  effectiveDefaultId: string | null;
};
