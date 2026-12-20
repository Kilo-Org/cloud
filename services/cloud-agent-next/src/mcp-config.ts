import { createHash, createPrivateKey, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import {
  EncryptionConfigurationError,
  GcpKmsAuthError,
  GcpKmsConfigurationError,
  GcpKmsTransientError,
} from '@kilocode/encryption';
import type { MCPServerConfig } from './persistence/types.js';
import type { MCPSecretValue } from './router/schemas.js';
import { sessionAttachMcpServersSchema } from './shared/sandbox-control-protocol.js';
import {
  MAX_MCP_COMMAND_ARGS,
  MAX_MCP_COMMAND_ARG_LENGTH,
  MAX_MCP_ENV_OR_HEADER_KEY_LENGTH,
  MAX_MCP_REMOTE_URL_LENGTH,
  MAX_MCP_SECRET_VALUE_LENGTH,
  MAX_MCP_SERVER_NAME_LENGTH,
  MAX_MCP_TIMEOUT_MS,
  MCP_ENTRY_COUNT_MESSAGE,
  MCP_SERIALIZED_SIZE_MESSAGE,
  MCP_SERVER_COUNT_MESSAGE,
} from './shared/prepare-session-limits.js';
import { decryptWithPrivateKey } from './utils/encryption.js';
import { forEachWithConcurrency, openStoredEnvelope, type EnvelopeKeys } from './kms-envelope.js';

export type CliMcpServer =
  | {
      type: 'local';
      command: string[];
      environment?: Record<string, string>;
      enabled?: boolean;
      timeout?: number;
    }
  | {
      type: 'remote';
      url: string;
      headers?: Record<string, string>;
      enabled?: boolean;
      timeout?: number;
    };

export type McpConfigurationErrorCode = 'key_unavailable' | 'invalid_encrypted_value';

export class McpConfigurationError extends Error {
  readonly retryable = false;

  constructor(
    message: string,
    readonly code: McpConfigurationErrorCode = 'invalid_encrypted_value'
  ) {
    super(message);
    this.name = 'McpConfigurationError';
  }
}

/**
 * Static, value-free reasons for the two decryption failures. The raw
 * `materializeMcpServers` message names the server; the worker must not echo it
 * (B3 sanitized-reason rule).
 */
export function mcpConfigurationFailureReason(error: McpConfigurationError): string {
  return error.code === 'key_unavailable'
    ? 'MCP server secret values cannot be decrypted because the worker decryption key is unavailable'
    : 'MCP server secret values contain an invalid encrypted value';
}

/**
 * A materialized MCP payload the worker refuses before any route exists or
 * before a `session.prepare` frame is sent. The message is a fixed field/limit
 * reason capped at 512 characters (no dynamic server/header names or values).
 */
export class McpAttachValidationError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'McpAttachValidationError';
  }
}

const INVALID_MCP_PAYLOAD = 'Invalid session.attach payload';
export const MAX_MCP_VALIDATION_MESSAGE_LENGTH = 512;

type ValidationIssue = {
  code: string;
  path: readonly PropertyKey[];
  message: string;
  maximum?: unknown;
  issues?: readonly { code: string; maximum?: unknown }[];
};

function issueMaximum(issue: ValidationIssue): unknown {
  if (issue.maximum !== undefined) return issue.maximum;
  return issue.issues?.[0]?.maximum;
}

/**
 * Maps `sessionAttachMcpServersSchema` issues onto a fixed, value-free field or
 * limit reason (ported from the upstream `frames.ts` attach mapper). Dynamic
 * server/header names and values never appear in the result.
 */
export function sessionAttachMcpValidationReason(
  issues: ReadonlyArray<ValidationIssue>
): string | undefined {
  for (const issue of issues) {
    const [root, _serverName, field] = issue.path;
    if (root !== 'mcp') continue;

    if (issue.path.length === 1) {
      if (
        issue.message === MCP_SERVER_COUNT_MESSAGE ||
        issue.message === MCP_SERIALIZED_SIZE_MESSAGE
      )
        return issue.message === MCP_SERVER_COUNT_MESSAGE
          ? MCP_SERVER_COUNT_MESSAGE
          : MCP_SERIALIZED_SIZE_MESSAGE;
      continue;
    }

    if (
      issue.path.length === 2 &&
      (issue.code === 'too_small' || issue.code === 'too_big' || issue.code === 'invalid_key')
    ) {
      return `MCP server names must be between 1 and ${MAX_MCP_SERVER_NAME_LENGTH} characters`;
    }

    if (field === 'timeout') {
      return `MCP server timeout must be a positive integer no greater than ${MAX_MCP_TIMEOUT_MS} ms`;
    }

    if (field === 'command' && (issue.code === 'too_small' || issue.code === 'too_big')) {
      return issue.path.length === 3
        ? `MCP server commands must contain between 1 and ${MAX_MCP_COMMAND_ARGS} arguments`
        : `MCP server command arguments must not exceed ${MAX_MCP_COMMAND_ARG_LENGTH} characters`;
    }

    if (field === 'url' && issue.code === 'too_big')
      return `MCP server URLs must not exceed ${MAX_MCP_REMOTE_URL_LENGTH} characters`;

    if (field !== 'headers' && field !== 'environment') continue;
    if (issue.path.length === 3 && issue.message === MCP_ENTRY_COUNT_MESSAGE)
      return MCP_ENTRY_COUNT_MESSAGE;

    const maximum = issueMaximum(issue);
    if (
      issue.code === 'invalid_key' ||
      maximum === MAX_MCP_ENV_OR_HEADER_KEY_LENGTH ||
      issue.code === 'too_small'
    )
      return field === 'headers'
        ? `MCP server header names must be between 1 and ${MAX_MCP_ENV_OR_HEADER_KEY_LENGTH} characters`
        : `MCP server environment variable names must be between 1 and ${MAX_MCP_ENV_OR_HEADER_KEY_LENGTH} characters`;
    if (maximum === MAX_MCP_SECRET_VALUE_LENGTH)
      return field === 'headers'
        ? `MCP server header values must not exceed ${MAX_MCP_SECRET_VALUE_LENGTH} characters`
        : `MCP server environment variable values must not exceed ${MAX_MCP_SECRET_VALUE_LENGTH} characters`;
  }
}

/** `Invalid session.attach payload[: reason]`, capped at 512 characters. */
export function mcpValidationMessage(reason: string | undefined): string {
  return (reason ? `${INVALID_MCP_PAYLOAD}: ${reason}` : INVALID_MCP_PAYLOAD).slice(
    0,
    MAX_MCP_VALIDATION_MESSAGE_LENGTH
  );
}

const sessionAttachMcpPayloadSchema = z.object({ mcp: sessionAttachMcpServersSchema });

/**
 * Validates a materialized MCP map and returns either the parsed map or a fixed
 * reason. Wrapping in `{ mcp }` roots the schema's refine issues at `mcp`, which
 * is what `sessionAttachMcpValidationReason` expects.
 */
export function parseSessionAttachMcpServers(
  mcp: Record<string, CliMcpServer>
): { success: true; data: Record<string, CliMcpServer> } | { success: false; reason: string } {
  const parsed = sessionAttachMcpPayloadSchema.safeParse({ mcp });
  if (parsed.success) return { success: true, data: parsed.data.mcp };
  return {
    success: false,
    reason: mcpValidationMessage(sessionAttachMcpValidationReason(parsed.error.issues)),
  };
}

export const MCP_PRIVATE_KEY_CACHE_MAX = 8;
export const MCP_PRIVATE_KEY_CACHE_TTL_MS = 5 * 60 * 1000;

type CachedPrivateKey = { key: KeyObject; expiresAt: number };

const mcpPrivateKeyCache = new Map<string, CachedPrivateKey>();

/** Clears the bounded RSA private-key cache. */
export function clearMcpPrivateKeyCache(): void {
  mcpPrivateKeyCache.clear();
}

function resolveMcpPrivateKey(privateKeyPem: string): KeyObject {
  const now = Date.now();
  const fingerprint = createHash('sha256').update(privateKeyPem).digest('hex');
  const cached = mcpPrivateKeyCache.get(fingerprint);
  if (cached) {
    mcpPrivateKeyCache.delete(fingerprint);
    if (cached.expiresAt > now) {
      mcpPrivateKeyCache.set(fingerprint, cached);
      return cached.key;
    }
  }

  const key = createPrivateKey(privateKeyPem);
  mcpPrivateKeyCache.set(fingerprint, {
    key,
    expiresAt: now + MCP_PRIVATE_KEY_CACHE_TTL_MS,
  });
  while (mcpPrivateKeyCache.size > MCP_PRIVATE_KEY_CACHE_MAX) {
    const oldest = mcpPrivateKeyCache.keys().next().value;
    if (oldest === undefined) break;
    mcpPrivateKeyCache.delete(oldest);
  }
  return key;
}

function keyUnavailable(label: string): McpConfigurationError {
  return new McpConfigurationError(
    `${label} cannot be decrypted because the worker decryption key is unavailable`,
    'key_unavailable'
  );
}

function invalidEncryptedValue(label: string): McpConfigurationError {
  return new McpConfigurationError(
    `${label} contains an invalid encrypted value`,
    'invalid_encrypted_value'
  );
}

/**
 * Opens one env or header value. A missing RSA key, KMS binding or KMS permission is
 * `key_unavailable`; a value that does not open is `invalid_encrypted_value`. A transient KMS
 * failure keeps its own retryable error.
 */
async function openMcpValue(
  value: MCPSecretValue,
  keys: EnvelopeKeys,
  label: string
): Promise<string> {
  if (typeof value === 'string') return value;
  try {
    return await openStoredEnvelope(value, keys, (envelope, privateKey) => {
      try {
        return decryptWithPrivateKey(envelope, resolveMcpPrivateKey(privateKey));
      } catch {
        throw invalidEncryptedValue(label);
      }
    });
  } catch (error) {
    if (error instanceof McpConfigurationError || error instanceof GcpKmsTransientError) {
      throw error;
    }
    if (
      error instanceof EncryptionConfigurationError ||
      error instanceof GcpKmsConfigurationError ||
      error instanceof GcpKmsAuthError
    ) {
      throw keyUnavailable(label);
    }
    throw invalidEncryptedValue(label);
  }
}

/**
 * Opens every encrypted env and header value of the servers: a legacy RSA envelope with the
 * Worker's RSA key, a KMS envelope with the leaf AAD it carries. Leaves of every server share
 * one bounded pool, so a large configuration cannot burst Cloud KMS or the subrequest limit. The
 * result holds only plaintext, so `materializeMcpServers` can shape it without a key.
 */
export async function openMcpServers(
  mcpServers: Record<string, MCPServerConfig>,
  keys: EnvelopeKeys
): Promise<Record<string, MCPServerConfig>> {
  const opened: Record<string, MCPServerConfig> = {};
  const leaves: Array<{ target: Record<string, MCPSecretValue>; key: string; label: string }> = [];
  for (const [name, server] of Object.entries(mcpServers)) {
    const field = server.type === 'local' ? 'environment' : 'headers';
    const values = server.type === 'local' ? server.environment : server.headers;
    if (values === undefined) {
      opened[name] = server;
      continue;
    }
    const target = { ...values };
    opened[name] =
      server.type === 'local' ? { ...server, environment: target } : { ...server, headers: target };
    for (const key of Object.keys(target)) {
      leaves.push({ target, key, label: `MCP server "${name}" ${field}` });
    }
  }
  await forEachWithConcurrency(leaves, async ({ target, key, label }) => {
    target[key] = await openMcpValue(target[key], keys, label);
  });
  return opened;
}

function materializeSecretValueRecord(
  values: Record<string, MCPSecretValue> | undefined,
  label: string
): Record<string, string> | undefined {
  if (!values || Object.keys(values).length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    // An envelope left here was never opened, so this caller holds no key for it.
    if (typeof value !== 'string') throw keyUnavailable(label);
    out[key] = value;
  }
  return out;
}

/** Shapes opened servers (see `openMcpServers`) into the CLI configuration. */
export function materializeMcpServers(
  mcpServers: Record<string, MCPServerConfig>
): Record<string, CliMcpServer> {
  const out: Record<string, CliMcpServer> = {};
  for (const [name, server] of Object.entries(mcpServers)) {
    if (server.type === 'local') {
      const environment = materializeSecretValueRecord(
        server.environment,
        `MCP server "${name}" environment`
      );
      out[name] = {
        type: 'local',
        command: server.command,
        ...(environment !== undefined && { environment }),
        ...(server.enabled !== undefined && { enabled: server.enabled }),
        ...(server.timeout !== undefined && { timeout: server.timeout }),
      };
      continue;
    }
    const headers = materializeSecretValueRecord(server.headers, `MCP server "${name}" headers`);
    out[name] = {
      type: 'remote',
      url: server.url,
      ...(headers !== undefined && { headers }),
      ...(server.enabled !== undefined && { enabled: server.enabled }),
      ...(server.timeout !== undefined && { timeout: server.timeout }),
    };
  }
  return out;
}
