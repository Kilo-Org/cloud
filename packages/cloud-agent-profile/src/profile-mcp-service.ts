import { randomUUID } from 'node:crypto';
import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_mcp_servers,
  agent_environment_profiles,
  type AgentEnvironmentProfileMcpServer,
} from '@kilocode/db/schema';
import { and, asc, eq, count } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import {
  anyEncryptedEnvelopeSchema,
  bindEnvelopeAad,
  buildAgentProfileMcpSecretAad,
  mapWithKmsConcurrency,
  type AadBoundEnvelope,
  type AgentProfileMcpSection,
  type AnyEncryptedEnvelope,
} from '@kilocode/encryption';
import {
  MASKED_SECRET_VALUE,
  type McpServerConfigFragment,
  type ProfileMcpServerResponse,
  type ProfileOwner,
} from './types';
import {
  buildOwnershipCondition,
  buildProfileCollectionCondition,
  lockProfileOwnership,
  verifyProfileOwnership,
} from './profile-utils';
import { withProfileTransaction } from './database';
import {
  MAX_MCP_ENV_OR_HEADERS,
  MAX_MCP_SERVER_NAME_LENGTH,
  MAX_PROFILE_MCP_SERVERS,
  isReservedEnvironmentKey,
  mcpLocalConfigInputSchema,
  mcpLocalServerInputSchema,
  mcpRemoteConfigInputSchema,
  mcpRemoteServerInputSchema,
  mcpServerFullInputSchema,
  type McpServerInput,
} from '@kilocode/app-shared/agent-profile';
import { sealSecret, sealsWithKms, type SecretEncryption } from './secret-sealing';

export {
  MAX_MCP_ENV_OR_HEADERS,
  MAX_MCP_SERVER_NAME_LENGTH,
  MAX_PROFILE_MCP_SERVERS,
  mcpLocalConfigInputSchema,
  mcpLocalServerInputSchema,
  mcpRemoteConfigInputSchema,
  mcpRemoteServerInputSchema,
  mcpServerFullInputSchema,
  type McpServerInput,
};

/**
 * A single env/header value as stored in the DB jsonb. Encrypted envelopes
 * (legacy RSA or GCP KMS) carry secrets; plain strings carry non-sensitive
 * config (locale, paths, public IDs, …) that doesn't need encryption.
 */
export type StoredMcpSecretValue = string | AnyEncryptedEnvelope;

/**
 * A single env/header value as a session carries it: a plain string, a legacy
 * RSA envelope, or a KMS envelope bound to its leaf AAD.
 */
export type SessionMcpSecretValue = string | AadBoundEnvelope;

/**
 * Shape persisted in the `agent_environment_profile_mcp_servers.config` jsonb.
 * Env/header values are encrypted envelopes for secrets and plain strings
 * for non-secret config.
 */
type StoredMcpLocalConfig = {
  command: string[];
  environment?: Record<string, StoredMcpSecretValue>;
};
type StoredMcpRemoteConfig = {
  url: string;
  headers?: Record<string, StoredMcpSecretValue>;
};
type StoredMcpConfig = StoredMcpLocalConfig | StoredMcpRemoteConfig;

/** The identity every leaf of one server's section is sealed under. */
type McpLeafTarget = {
  encryption: SecretEncryption;
  profileId: string;
  serverId: string;
  section: AgentProfileMcpSection;
};

function sealLeaf(target: McpLeafTarget, leaf: string, value: string) {
  return sealSecret(target.encryption, value, () =>
    buildAgentProfileMcpSecretAad(target.profileId, target.serverId, target.section, leaf)
  );
}

async function encryptRecord(
  target: McpLeafTarget,
  values: Record<string, string> | undefined
): Promise<Record<string, StoredMcpSecretValue> | undefined> {
  if (!values) return undefined;
  const entries = await mapWithKmsConcurrency(
    Object.entries(values),
    async ([key, value]) => [key, await sealLeaf(target, key, value)] as const
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
type DestinationRule = {
  unchanged: boolean;
  field: 'command line' | 'URL';
  kind: 'Environment' | 'Header';
};

/**
 * Environment variables that can steer execution, interpreter loading,
 * package tooling, VCS/TLS trust, or proxy routing for a local MCP command.
 * Used to prevent reusing stored environment secrets across changes to these
 * keys without knowing the secret values.
 */
const EXECUTION_OR_PROXY_ENV_KEYS: ReadonlySet<string> = new Set([
  'NODE_PATH',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_USE_ENV_PROXY',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONUSERBASE',
  'PYTHONHTTPSVERIFY',
  'PERL5LIB',
  'PERLLIB',
  'RUBYLIB',
  'GEM_HOME',
  'GEM_PATH',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'GLIBC_TUNABLES',
  'PNPM_HOME',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_ASKPASS',
  'GIT_PROXY_COMMAND',
  'GIT_SSL_CAINFO',
  'GIT_SSL_CAPATH',
  'GIT_SSL_NO_VERIFY',
  'SSH_ASKPASS',
  'SHELL',
  'PAGER',
  'EDITOR',
  'VISUAL',
  'BROWSER',
  'TMPDIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'FTP_PROXY',
  'SOCKS_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
]);

const EXECUTION_OR_PROXY_ENV_PREFIXES = [
  'LD_',
  'DYLD_',
  'BASH_FUNC_',
  'XDG_',
  'NPM_CONFIG_',
  'PNPM_CONFIG_',
  'BUN_CONFIG_',
  'GIT_CONFIG_',
  'GIT_SSH_',
  'GIT_SSL_',
  'DOTNET_',
  'CORECLR_',
  'PIP_',
  'UV_',
] as const;

function isExecutionOrProxyEnvironmentKey(key: string): boolean {
  const normalized = key.toUpperCase();
  return (
    isReservedEnvironmentKey(key) ||
    isReservedEnvironmentKey(normalized) ||
    isReservedEnvironmentKey(key.toLowerCase()) ||
    EXECUTION_OR_PROXY_ENV_KEYS.has(normalized) ||
    EXECUTION_OR_PROXY_ENV_PREFIXES.some(prefix => normalized.startsWith(prefix))
  );
}

function assertSafeEnvironmentChange(
  values: Record<string, string>,
  stored: Record<string, StoredMcpSecretValue> | undefined
): void {
  const reusesMaskedSecret = Object.values(values).some(value => value === MASKED_SECRET_VALUE);
  if (!reusesMaskedSecret) return;

  for (const [key, value] of Object.entries(values)) {
    if (value !== MASKED_SECRET_VALUE && isExecutionOrProxyEnvironmentKey(key)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Re-enter environment secrets before changing "${key}"`,
      });
    }
  }

  for (const key of Object.keys(stored ?? {})) {
    if (isExecutionOrProxyEnvironmentKey(key) && !Object.hasOwn(values, key)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Re-enter environment secrets before removing "${key}"`,
      });
    }
  }
}

async function updateValueRecord(
  target: McpLeafTarget,
  values: Record<string, string> | undefined,
  stored: Record<string, StoredMcpSecretValue> | undefined,
  destination: DestinationRule
): Promise<Record<string, StoredMcpSecretValue> | undefined> {
  if (!values) return undefined;
  if (target.section === 'environment') {
    assertSafeEnvironmentChange(values, stored);
  }
  // Insertion order is kept; new values are sealed once every masked value is accepted.
  const out: Record<string, StoredMcpSecretValue> = {};
  const fresh: Array<readonly [string, string]> = [];
  for (const [key, value] of Object.entries(values)) {
    if (value !== MASKED_SECRET_VALUE) {
      out[key] = value;
      fresh.push([key, value]);
      continue;
    }
    if (!destination.unchanged) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `${destination.kind} values must be re-entered when the ${destination.field} changes`,
      });
    }
    const reused = stored?.[key];
    if (reused === undefined) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Enter a value for "${key}": there is no stored ${destination.kind.toLowerCase()} value to keep`,
      });
    }
    out[key] = reused;
  }
  await mapWithKmsConcurrency(fresh, async ([key, value]) => {
    out[key] = await sealLeaf(target, key, value);
  });
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Convert user input → config shape with encrypted env/header values.
 * On update, `existing` carries the previously stored encrypted envelopes
 * so keys left as the masked placeholder round-trip unchanged.
 *
 * The round-trip is bound to an unchanged destination: when a masked value is
 * submitted for a different remote URL, a different local command, or a
 * different transport type, the stored envelope no longer corresponds to
 * where the caller is sending it, so the update is rejected and the caller
 * must submit the plaintext values again.
 *
 * Every new value is sealed under the leaf AAD of this server's immutable
 * profile and server ids.
 */
async function buildStoredConfig(
  encryption: SecretEncryption,
  ids: { profileId: string; serverId: string },
  input: McpServerInput,
  existing?: StoredMcpConfig
): Promise<StoredMcpConfig> {
  if (input.type === 'local') {
    const target = { encryption, ...ids, section: 'environment' as const };
    const stored = existing !== undefined && 'command' in existing ? existing : undefined;
    const commandUnchanged =
      stored !== undefined &&
      stored.command.length === input.config.command.length &&
      stored.command.every((part, index) => part === input.config.command[index]);
    return {
      command: input.config.command,
      environment:
        existing === undefined
          ? await encryptRecord(target, input.config.environment)
          : await updateValueRecord(target, input.config.environment, stored?.environment, {
              unchanged: commandUnchanged,
              field: 'command line',
              kind: 'Environment',
            }),
    };
  }
  const stored = existing !== undefined && 'url' in existing ? existing : undefined;
  const target = { encryption, ...ids, section: 'headers' as const };
  return {
    url: input.config.url,
    headers:
      existing === undefined
        ? await encryptRecord(target, input.config.headers)
        : await updateValueRecord(target, input.config.headers, stored?.headers, {
            unchanged: stored !== undefined && stored.url === input.config.url,
            field: 'URL',
            kind: 'Header',
          }),
  };
}

/**
 * Replace every value with the masked placeholder for GET responses,
 * regardless of whether the stored entry is an envelope or a plain string.
 * Plain-string entries are still masked because the GET response is a
 * uniform UI surface — the edit UI doesn't distinguish "literal" from
 * "secret" today, so masking everything keeps round-trip semantics simple.
 */
function maskValues(
  values: Record<string, StoredMcpSecretValue> | undefined
): Record<string, string> | undefined {
  if (!values) return undefined;
  const out: Record<string, string> = {};
  for (const key of Object.keys(values)) {
    out[key] = MASKED_SECRET_VALUE;
  }
  return out;
}

/**
 * Convert persisted (envelope-valued) config → sanitized response with values masked.
 */
function toMaskedConfig(
  type: 'local' | 'remote',
  config: StoredMcpConfig
): McpServerConfigFragment {
  if (type === 'local') {
    const c = config as StoredMcpLocalConfig;
    return {
      command: c.command,
      environment: maskValues(c.environment),
    };
  }
  const c = config as StoredMcpRemoteConfig;
  return {
    url: c.url,
    headers: maskValues(c.headers),
  };
}

type McpServerWriteTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

async function assertMcpServerLimit(
  tx: McpServerWriteTransaction,
  profileId: string
): Promise<void> {
  const [row] = await tx
    .select({ n: count() })
    .from(agent_environment_profile_mcp_servers)
    .where(eq(agent_environment_profile_mcp_servers.profile_id, profileId));
  if (Number(row.n) >= MAX_PROFILE_MCP_SERVERS) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `Profiles are limited to ${MAX_PROFILE_MCP_SERVERS} MCP servers`,
    });
  }
}

function toResponse(server: AgentEnvironmentProfileMcpServer): ProfileMcpServerResponse {
  return {
    id: server.id,
    name: server.name,
    type: server.type,
    enabled: server.enabled,
    timeout: server.timeout,
    config: toMaskedConfig(server.type, server.config as StoredMcpConfig),
    createdAt: server.created_at,
    updatedAt: server.updated_at,
  };
}

/**
 * List all MCP servers for a profile.
 * Secret env/header values are masked in the response.
 * Internal: pass `owner` to constrain the read to that owner; callers that
 * omit it authorize separately.
 */
export async function listMcpServersForProfile(
  db: WorkerDb,
  profileId: string,
  owner?: ProfileOwner
): Promise<ProfileMcpServerResponse[]> {
  const servers = await db
    .select()
    .from(agent_environment_profile_mcp_servers)
    .where(
      buildProfileCollectionCondition(
        agent_environment_profile_mcp_servers.profile_id,
        profileId,
        owner
      )
    )
    .orderBy(agent_environment_profile_mcp_servers.name);

  return servers.map(toResponse);
}

/**
 * A profile's MCP servers for a caller who holds the profile, ownership
 * checked. The profile editor's MCP servers screen renders these and nothing
 * else the profile carries.
 */
export async function getProfileMcpServers(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner
): Promise<ProfileMcpServerResponse[]> {
  const rows = await db
    .select()
    .from(agent_environment_profiles)
    .leftJoin(
      agent_environment_profile_mcp_servers,
      eq(agent_environment_profile_mcp_servers.profile_id, agent_environment_profiles.id)
    )
    .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
    .orderBy(asc(agent_environment_profile_mcp_servers.name));

  if (rows.length === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Profile not found' });
  }

  const servers: ProfileMcpServerResponse[] = [];
  for (const row of rows) {
    const server = row.agent_environment_profile_mcp_servers;
    if (server) {
      servers.push(toResponse(server));
    }
  }
  return servers;
}

export async function createMcpServer(
  db: WorkerDb,
  encryption: SecretEncryption,
  profileId: string,
  input: McpServerInput,
  owner: ProfileOwner
): Promise<{ id: string }> {
  // A caller that does not hold the profile is refused before any Cloud KMS
  // call; the locked check below still decides the write.
  const values = input.type === 'local' ? input.config.environment : input.config.headers;
  if (sealsWithKms(encryption) && values !== undefined && Object.keys(values).length > 0) {
    await verifyProfileOwnership(db, profileId, owner);
  }
  // The server id is fixed up front because each leaf is sealed under an AAD
  // that names it, and sealing finishes before the profile lock is taken.
  const serverId = randomUUID();
  const config = await buildStoredConfig(encryption, { profileId, serverId }, input);

  return await withProfileTransaction(db, async tx => {
    await lockProfileOwnership(tx, profileId, owner);
    await assertMcpServerLimit(tx, profileId);

    const [server] = await tx
      .insert(agent_environment_profile_mcp_servers)
      .values({
        id: serverId,
        profile_id: profileId,
        name: input.name,
        type: input.type,
        enabled: input.enabled ?? true,
        timeout: input.timeout ?? null,
        config,
      })
      .returning({ id: agent_environment_profile_mcp_servers.id });

    return { id: server.id };
  });
}

export async function updateMcpServer(
  db: WorkerDb,
  encryption: SecretEncryption,
  profileId: string,
  mcpServerId: string,
  input: McpServerInput,
  owner: ProfileOwner
): Promise<void> {
  const rows = await db
    .select()
    .from(agent_environment_profiles)
    .leftJoin(
      agent_environment_profile_mcp_servers,
      and(
        eq(agent_environment_profile_mcp_servers.profile_id, agent_environment_profiles.id),
        eq(agent_environment_profile_mcp_servers.id, mcpServerId)
      )
    )
    .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
    .limit(1);

  if (rows.length === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Profile not found' });
  }
  const existing = rows[0].agent_environment_profile_mcp_servers;
  if (!existing) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'MCP server not found' });
  }

  const config = await buildStoredConfig(
    encryption,
    { profileId, serverId: existing.id },
    input,
    existing.config as StoredMcpConfig
  );

  const updated = await db
    .update(agent_environment_profile_mcp_servers)
    .set({
      name: input.name,
      type: input.type,
      enabled: input.enabled ?? true,
      timeout: input.timeout ?? null,
      config,
    })
    .where(
      and(
        eq(agent_environment_profile_mcp_servers.id, mcpServerId),
        eq(agent_environment_profile_mcp_servers.profile_id, profileId)
      )
    )
    .returning({ id: agent_environment_profile_mcp_servers.id });
  if (updated.length === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'MCP server not found' });
  }
}

export async function deleteMcpServer(
  db: WorkerDb,
  profileId: string,
  mcpServerId: string,
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);
  const deleted = await db
    .delete(agent_environment_profile_mcp_servers)
    .where(
      and(
        eq(agent_environment_profile_mcp_servers.id, mcpServerId),
        eq(agent_environment_profile_mcp_servers.profile_id, profileId)
      )
    )
    .returning({ id: agent_environment_profile_mcp_servers.id });
  if (deleted.length === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'MCP server not found' });
  }
}

export async function setMcpEnabled(
  db: WorkerDb,
  profileId: string,
  mcpServerId: string,
  enabled: boolean,
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);
  const updated = await db
    .update(agent_environment_profile_mcp_servers)
    .set({ enabled })
    .where(
      and(
        eq(agent_environment_profile_mcp_servers.id, mcpServerId),
        eq(agent_environment_profile_mcp_servers.profile_id, profileId)
      )
    )
    .returning({ id: agent_environment_profile_mcp_servers.id });
  if (updated.length === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'MCP server not found' });
  }
}

/**
 * Shape used for session materialization. Each env/header value is either a
 * plain string or an encrypted envelope and travels straight through the
 * wire to the cloud-agent-next worker, which decrypts envelope-shaped
 * entries per key before writing KILO_CONFIG_CONTENT.
 */
export type McpServerForSession = {
  name: string;
  type: 'local' | 'remote';
  enabled: boolean;
  timeout?: number;
  command?: string[];
  url?: string;
  /** Env values (local): plain strings or encrypted envelopes per key. */
  environment?: Record<string, SessionMcpSecretValue>;
  /** Header values (remote): plain strings or encrypted envelopes per key. */
  headers?: Record<string, SessionMcpSecretValue>;
};

/**
 * Parse a stored env/header record, accepting plain strings and encrypted
 * envelopes per key. A KMS envelope is bound to its leaf AAD. Drops malformed
 * entries (objects that match neither shape) so a single bad value never
 * poisons the whole record; a dropped KMS value is never read another way.
 */
function parseSecretValueRecord(
  raw: unknown,
  leafAad: (leaf: string) => string
): Record<string, SessionMcpSecretValue> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, SessionMcpSecretValue> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') {
      out[key] = value;
      continue;
    }
    const parsed = anyEncryptedEnvelopeSchema.safeParse(value);
    if (!parsed.success) continue;
    try {
      out[key] = bindEnvelopeAad(parsed.data, () => leafAad(key));
    } catch {
      // A KMS leaf with no valid AAD (an empty leaf name) cannot be opened, so it is dropped.
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Raw stored MCP server fields needed to materialize a session entry. */
export type StoredMcpServerForSessionRow = {
  id: string;
  name: string;
  type: 'local' | 'remote';
  enabled: boolean;
  timeout: number | null;
  config: unknown;
};

/**
 * Materialize one stored MCP server for session preparation. Shared by the
 * per-profile getter and the batched session read so both bind secret AADs
 * and drop malformed leaves identically.
 */
export function materializeMcpServerForSession(
  profileId: string,
  server: StoredMcpServerForSessionRow
): McpServerForSession {
  const config = server.config as StoredMcpConfig;
  const leafAad = (section: AgentProfileMcpSection) => (leaf: string) =>
    buildAgentProfileMcpSecretAad(profileId, server.id, section, leaf);
  if (server.type === 'local') {
    const c = config as StoredMcpLocalConfig;
    return {
      name: server.name,
      type: 'local' as const,
      enabled: server.enabled,
      timeout: server.timeout ?? undefined,
      command: c.command,
      environment: parseSecretValueRecord(c.environment, leafAad('environment')),
    };
  }
  const c = config as StoredMcpRemoteConfig;
  return {
    name: server.name,
    type: 'remote' as const,
    enabled: server.enabled,
    timeout: server.timeout ?? undefined,
    url: c.url,
    headers: parseSecretValueRecord(c.headers, leafAad('headers')),
  };
}

/**
 * Internal: load MCP servers (with encrypted envelopes intact) for session preparation.
 * No ownership check — the caller must have already verified.
 */
export async function getMcpServersForSession(
  db: WorkerDb,
  profileId: string
): Promise<McpServerForSession[]> {
  const servers = await db
    .select()
    .from(agent_environment_profile_mcp_servers)
    .where(eq(agent_environment_profile_mcp_servers.profile_id, profileId));

  return servers.map(server => materializeMcpServerForSession(profileId, server));
}
