import { z } from 'zod';
import { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/app-shared/cloud-agent';
import { CLOUD_AGENT_RUN_RETENTION_DAYS } from '@kilocode/worker-utils/cloud-agent-queue-report';
import type { MCPServerConfig } from './persistence/types.js';

export * from './agent-modes.js';
import { type AgentMode } from './agent-modes.js';
import { RuntimeProfileLimits } from './shared/runtime-profile.js';
import { MAX_ENV_VARS, MAX_MCP_SERVERS } from './shared/prepare-session-limits.js';

/**
 * Thinking-effort variant for a model. Variants are model- and agent-specific
 * keys — the catalog's `opencode.variants`, or a stored profile agent's
 * `config.variant` — so the stored length bound is the only rule here: the
 * catalog, not this schema, decides which keys exist.
 */
export const AgentVariantSchema = z.string().min(1).max(50);

// === Limits ===
export const Limits = {
  MAX_PROMPT_LENGTH: CLOUD_AGENT_PROMPT_MAX_LENGTH,
  MAX_ENV_VARS,
  MAX_ENV_VAR_KEY_LENGTH: 128, // Env var keys are typically short identifiers
  MAX_ENV_VAR_VALUE_LENGTH: 4096, // Env var values can be longer (connection strings, etc.)
  MAX_MCP_SERVERS,
  ...RuntimeProfileLimits,
  SESSION_TTL_DAYS: CLOUD_AGENT_RUN_RETENTION_DAYS,
  SESSION_TTL_MS: CLOUD_AGENT_RUN_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  /** Maximum source sessions in one local-worktree-to-cloud continuation. */
  MAX_CONTINUE_SESSIONS: 10,
} as const;

// === ExecutionParams (for session-service) ===
export type ExecutionParams = {
  sessionId: string; // cloudAgentSessionId
  kiloSessionId: string;
  userId: string;
  orgId?: string;

  prompt: string;
  mode: AgentMode;
  model: string;

  githubRepo?: string;
  githubToken?: string;
  gitUrl?: string;
  gitToken?: string;

  envVars?: Record<string, string>;
  setupCommands?: string[];
  mcpServers?: Record<string, MCPServerConfig>;
  autoCommit?: boolean;
};
