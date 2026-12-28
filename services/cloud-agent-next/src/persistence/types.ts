import type { Env, SandboxId, SessionId, SessionContext } from '../types.js';

import type { MCPSecretValue } from '../router/schemas.js';
import type { TerminalErrorCode } from '../shared/terminal-errors.js';
import type { SessionMetadata } from './session-metadata.js';

/**
 * Local MCP server configuration (runs a command).
 * Each env value is a plain string or an encrypted envelope; the worker
 * decrypts envelope-shaped values per key when materializing
 * `KILO_CONFIG_CONTENT.mcp` for the sandbox session.
 */
export type MCPLocalServerConfig = {
  type: 'local';
  /** Command to execute — first element is the binary, rest are args */
  command: string[];
  /** Env values: plain strings pass through, envelopes are decrypted per key. */
  environment?: Record<string, MCPSecretValue>;
  /** Whether this server is enabled (default true) */
  enabled?: boolean;
  /** Timeout in milliseconds */
  timeout?: number;
};

/**
 * Remote MCP server configuration (connects to a URL).
 * Each header value is a plain string or an encrypted envelope; the worker
 * decrypts envelope-shaped values per key when materializing
 * `KILO_CONFIG_CONTENT.mcp` for the sandbox session.
 */
export type MCPRemoteServerConfig = {
  type: 'remote';
  /** Server URL */
  url: string;
  /** Header values: plain strings pass through, envelopes are decrypted per key. */
  headers?: Record<string, MCPSecretValue>;
  /** Whether this server is enabled (default true) */
  enabled?: boolean;
  /** Timeout in milliseconds */
  timeout?: number;
};

/**
 * MCP Server configuration — CLI-native local/remote discriminated union
 */
export type MCPServerConfig = MCPLocalServerConfig | MCPRemoteServerConfig;

export type CloudAgentSessionState = SessionMetadata;

/**
 * Result type for atomic DO operations with success/error feedback.
 */
export type OperationResult<T = void> = {
  success: boolean;
  error?: string;
  /** Typed terminal failure code; absent on older actors' results. */
  errorCode?: TerminalErrorCode;
  /** Whether the terminal failure may be retried; absent on older actors' results. */
  retryable?: boolean;
  data?: T;
};

export type PersistenceEnv = Pick<
  Env,
  | 'SANDBOX_SESSION'
  | 'NEXTAUTH_SECRET'
  | 'GIT_TOKEN_SERVICE'
  | 'KILOCODE_BACKEND_BASE_URL'
  | 'KILO_OPENROUTER_BASE'
  | 'KILOCODE_ORG_ID_OVERRIDE'
>;

// Re-export commonly used types for convenience
export type { SessionContext, SandboxId, SessionId };
