import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_agents,
  agent_environment_profile_commands,
  agent_environment_profile_instructions,
  agent_environment_profile_kilo_commands,
  agent_environment_profile_mcp_servers,
  agent_environment_profile_skills,
  agent_environment_profile_vars,
  agent_environment_profiles,
} from '@kilocode/db/schema';
import { and, eq, or, sql } from 'drizzle-orm';
import {
  anyEncryptedEnvelopeSchema,
  bindEnvelopeAad,
  buildAgentProfileNetworkSecretAad,
  buildAgentProfileVarAad,
  type AadBoundEnvelope,
} from '@kilocode/encryption';
import type { AgentConfig } from '@kilocode/db/schema-types';
import { getEffectiveDefaultProfileId, getDefaultProfileId } from './profile-service';
import { getBindingForRepo } from './repo-binding-service';
import type { VarForSession } from './profile-vars-service';
import {
  materializeMcpServersForSession,
  type McpServerForSession,
  type McpServerForSessionRow,
  type SessionMcpSecretValue,
} from './profile-mcp-service';
import {
  materializeSkillsForSession,
  type SkillForSession,
  type SkillForSessionRow,
} from './profile-skills-service';
import {
  materializeAgentsForSession,
  type AgentForSession,
  type AgentForSessionRow,
  type SessionAgents,
} from './profile-agents-service';
import type { KiloCommandForSession } from './profile-kilo-commands-service';
import type { InstructionForSession } from './profile-instructions-service';
import { appliesRepoBindings, resolveProfileLayers } from './profile-resolution';
import { buildOwnershipCondition } from './profile-utils';
import type { EnvironmentSessionLayer } from './environment-contracts';
import type { ProfileOwner } from './types';
import type { NetworkSecrets } from '@kilocode/worker-utils/network-secrets';
import { storedNetworkSecret } from './network-secret-storage';

export class ProfileNotFoundError extends Error {
  constructor(public profileId: string) {
    super(`Profile '${profileId}' not found`);
    this.name = 'ProfileNotFoundError';
  }
}

export type MergedSkillForSession = SkillForSession;

export type MergedAgentForSession = AgentForSession;

export type MergedKiloCommandForSession = KiloCommandForSession;

export type MergedInstructionForSession = InstructionForSession;

/**
 * Permissive shape for an inline runtime skill supplied by the caller. The
 * cloud-agent-next service validates a stricter shape at its API boundary;
 * this type stays loose so the package does not depend on service-side
 * schemas.
 */
export type InlineSkillInput =
  | { name: string; rawMarkdown: string; files?: Record<string, string> }
  | { name: string; source: string };

/**
 * Permissive shape for an inline runtime agent. `config` aliases the
 * authoritative `AgentConfig` from the db package — runtime configs that
 * round-trip through cloud-agent-next are structurally compatible.
 */
export type InlineAgentInput = {
  slug: string;
  name: string;
  config: AgentConfig;
};

export type MergeProfileConfigurationArgs = {
  /** Unambiguous profile identifier selected by the caller. */
  profileId?: string;
  owner: ProfileOwner;
  /** When in org context, enables selecting a personal profile and using effective default. */
  userId?: string;
  /**
   * Whether the effective default may be the user's personal default. Defaults
   * to true; an organization-scoped credential sets false so only the
   * organization default applies.
   */
  includePersonalDefault?: boolean;
  repoFullName?: string;
  platform?: 'github' | 'gitlab';
  /**
   * Repository environment applied as the bottom layer: environment <
   * repo-binding < selected/default < inline.
   */
  environment?: EnvironmentSessionLayer;
  /**
   * Inline values supplied alongside the profile stack. They form a single
   * implicit "inline layer" applied on top of the resolved profile layers,
   * so each collection follows the same precedence: repo-binding base <
   * effective default / explicit override (top) < inline.
   */
  envVars?: Record<string, string>;
  setupCommands?: string[];
  encryptedSecrets?: Record<string, AadBoundEnvelope>;
  mcpServers?: Record<string, ClientMcpServerValue>;
  runtimeSkills?: InlineSkillInput[];
  runtimeAgents?: InlineAgentInput[];
};

/** The inline layer the caller can supply without resolving any profile. */
export type EnvironmentInlineArgs = Pick<
  MergeProfileConfigurationArgs,
  | 'envVars'
  | 'setupCommands'
  | 'encryptedSecrets'
  | 'mcpServers'
  | 'runtimeSkills'
  | 'runtimeAgents'
>;

export type MergeProfileConfigurationResult = {
  networkSecrets?: NetworkSecrets;
  envVars?: Record<string, string>;
  setupCommands?: string[];
  /** The environment's start commands. Only an environment supplies them. */
  startCommands?: string[];
  /**
   * How many leading `setupCommands` are the environment's build commands.
   * They run only in an environment build; the rest are session setup commands.
   */
  environmentSetupCommandCount?: number;
  /** Legacy RSA envelopes, or KMS envelopes bound to their row AAD. */
  encryptedSecrets?: Record<string, AadBoundEnvelope>;
  mcpServers?: McpServerForSession[];
  skills?: MergedSkillForSession[];
  agents?: MergedAgentForSession[];
  /**
   * Stored profile agents left out because their id belongs to the CLI, so the
   * caller can record which stored rows stopped applying.
   */
  skippedAgentSlugs?: string[];
  kiloCommands?: KiloCommandForSession[];
  /**
   * The profile that claimed the active layer: the explicit pick or effective
   * default when one applied, else the repository-binding base. Absent when no
   * profile applied to the session. Mirrors the picker's `selectedProfileId`
   * (`topProfile?.id ?? baseProfile?.id`) so a recorded id names the profile
   * the user saw selected.
   */
  resolvedProfileId?: string;
  instructions?: MergedInstructionForSession[];
};

/** Ensure a profileId belongs to the given owner (or, for org context, to the user personally). */
async function verifyProfileIdAccessible(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner,
  userId?: string
): Promise<void> {
  // In org context, a user may also select their personal profile.
  const ownership =
    owner.type === 'organization' && userId
      ? or(buildOwnershipCondition(owner), buildOwnershipCondition({ type: 'user', id: userId }))
      : buildOwnershipCondition(owner);
  const [accessible] = await db
    .select({ id: agent_environment_profiles.id })
    .from(agent_environment_profiles)
    .where(and(eq(agent_environment_profiles.id, profileId), ownership))
    .limit(1);
  if (accessible) return;

  throw new ProfileNotFoundError(profileId);
}

/**
 * Normalized per-source contribution. Profile rows and inline args are both
 * shaped into this so the merge becomes a single reduce.
 */
type Layer = {
  envVars: Record<string, string>;
  secrets: Record<string, AadBoundEnvelope>;
  networkSecrets: NetworkSecrets;
  commands: string[];
  mcpServers: McpServerForSession[];
  skills: SkillForSession[];
  agents: AgentForSession[];
  kiloCommands: KiloCommandForSession[];
  instructions: InstructionForSession[];
};

type ProfileLayerData = {
  profileId: string;
  vars: VarForSession[];
  commands: string[];
  mcpServers: McpServerForSession[];
  skills: SkillForSession[];
  agents: SessionAgents;
  kiloCommands: KiloCommandForSession[];
  instructions: InstructionForSession[];
};

type ProfileCollectionRow = {
  profileId: string;
  vars: VarForSession[] | null;
  commands: Array<{ command: string }> | null;
  mcpServers: McpServerForSessionRow[] | null;
  skills: SkillForSessionRow[] | null;
  agents: AgentForSessionRow[] | null;
  kiloCommands: KiloCommandForSession[] | null;
  instructions: InstructionForSession[] | null;
};

/**
 * Load every collection for all resolved profile IDs in one statement. The
 * correlated aggregates keep the collections independent (no cross-product),
 * and `unnest` returns a row for each requested ID even if its profile row
 * disappeared after selection. One statement gives all collections the same
 * PostgreSQL snapshot.
 */
function loadProfileCollectionsSql(profileIds: readonly string[]) {
  return sql`
    SELECT
      requested.profile_id AS "profileId",
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'key', ${agent_environment_profile_vars.key},
          'value', ${agent_environment_profile_vars.value},
          'isSecret', ${agent_environment_profile_vars.is_secret},
          'delivery', ${agent_environment_profile_vars.delivery},
          'allowedHosts', ${agent_environment_profile_vars.allowed_hosts},
          'locations', ${agent_environment_profile_vars.injection_locations}
        ))
        FROM ${agent_environment_profile_vars}
        WHERE ${agent_environment_profile_vars.profile_id} = requested.profile_id
      ), '[]'::jsonb) AS "vars",
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'command', ${agent_environment_profile_commands.command}
        ) ORDER BY ${agent_environment_profile_commands.sequence})
        FROM ${agent_environment_profile_commands}
        WHERE ${agent_environment_profile_commands.profile_id} = requested.profile_id
      ), '[]'::jsonb) AS "commands",
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', ${agent_environment_profile_mcp_servers.id},
          'name', ${agent_environment_profile_mcp_servers.name},
          'type', ${agent_environment_profile_mcp_servers.type},
          'enabled', ${agent_environment_profile_mcp_servers.enabled},
          'timeout', ${agent_environment_profile_mcp_servers.timeout},
          'config', ${agent_environment_profile_mcp_servers.config}
        ))
        FROM ${agent_environment_profile_mcp_servers}
        WHERE ${agent_environment_profile_mcp_servers.profile_id} = requested.profile_id
      ), '[]'::jsonb) AS "mcpServers",
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'name', ${agent_environment_profile_skills.name},
          'sourceType', ${agent_environment_profile_skills.source_type},
          'sourceUrl', ${agent_environment_profile_skills.source_url},
          'rawMarkdown', ${agent_environment_profile_skills.raw_markdown},
          'files', ${agent_environment_profile_skills.files}
        ) ORDER BY ${agent_environment_profile_skills.name})
        FROM ${agent_environment_profile_skills}
        WHERE ${agent_environment_profile_skills.profile_id} = requested.profile_id
          AND ${agent_environment_profile_skills.enabled} = true
      ), '[]'::jsonb) AS "skills",
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'slug', ${agent_environment_profile_agents.slug},
          'name', ${agent_environment_profile_agents.name},
          'config', ${agent_environment_profile_agents.config}
        ) ORDER BY ${agent_environment_profile_agents.slug})
        FROM ${agent_environment_profile_agents}
        WHERE ${agent_environment_profile_agents.profile_id} = requested.profile_id
      ), '[]'::jsonb) AS "agents",
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'name', ${agent_environment_profile_kilo_commands.name},
          'description', ${agent_environment_profile_kilo_commands.description},
          'template', ${agent_environment_profile_kilo_commands.template},
          'agent', ${agent_environment_profile_kilo_commands.agent},
          'model', ${agent_environment_profile_kilo_commands.model},
          'subtask', ${agent_environment_profile_kilo_commands.subtask}
        ) ORDER BY
          ${agent_environment_profile_kilo_commands.sort_order},
          ${agent_environment_profile_kilo_commands.name})
        FROM ${agent_environment_profile_kilo_commands}
        WHERE ${agent_environment_profile_kilo_commands.profile_id} = requested.profile_id
          AND ${agent_environment_profile_kilo_commands.enabled} = true
      ), '[]'::jsonb) AS "kiloCommands",
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'name', ${agent_environment_profile_instructions.name},
          'content', ${agent_environment_profile_instructions.content}
        ) ORDER BY ${agent_environment_profile_instructions.name})
        FROM ${agent_environment_profile_instructions}
        WHERE ${agent_environment_profile_instructions.profile_id} = requested.profile_id
          AND ${agent_environment_profile_instructions.enabled} = true
      ), '[]'::jsonb) AS "instructions"
    FROM unnest(${sql.param([...profileIds])}::uuid[]) AS requested(profile_id)
  `;
}

function materializeProfileCollections(row: ProfileCollectionRow): ProfileLayerData {
  const vars = row.vars ?? [];
  const commands = row.commands ?? [];
  const mcpServers = row.mcpServers ?? [];
  const skills = row.skills ?? [];
  const agents = row.agents ?? [];
  const kiloCommands = row.kiloCommands ?? [];
  const instructions = row.instructions ?? [];
  return {
    profileId: row.profileId,
    vars,
    commands: commands.map(command => command.command),
    mcpServers: materializeMcpServersForSession(mcpServers, row.profileId),
    skills: materializeSkillsForSession(skills),
    agents: materializeAgentsForSession(agents),
    kiloCommands,
    instructions,
  };
}

function profileToLayer(data: ProfileLayerData): Layer {
  const envVars: Record<string, string> = {};
  const secrets: Record<string, AadBoundEnvelope> = {};
  const networkSecrets: NetworkSecrets = {};
  for (const variable of data.vars) {
    if (variable.delivery === 'network') {
      networkSecrets[variable.key] = storedNetworkSecret(
        {
          ...variable,
          allowedHosts: variable.allowedHosts ?? null,
          locations: variable.locations ?? null,
        },
        () => buildAgentProfileNetworkSecretAad(data.profileId, variable.key)
      );
    } else if (variable.isSecret) {
      secrets[variable.key] = bindEnvelopeAad(
        anyEncryptedEnvelopeSchema.parse(JSON.parse(variable.value)),
        () => buildAgentProfileVarAad(data.profileId, variable.key)
      );
    } else {
      envVars[variable.key] = variable.value;
    }
  }
  return {
    envVars,
    secrets,
    networkSecrets,
    commands: [...data.commands],
    mcpServers: [...data.mcpServers],
    skills: [...data.skills],
    agents: [...data.agents.agents],
    kiloCommands: [...data.kiloCommands],
    instructions: [...data.instructions],
  };
}

function clientRecordToMcpServers(
  record: Record<string, ClientMcpServerValue>
): McpServerForSession[] {
  return Object.entries(record).map(([name, server]) => {
    if (server.type === 'local') {
      return {
        name,
        type: 'local',
        enabled: server.enabled ?? true,
        timeout: server.timeout,
        command: server.command,
        environment: server.environment,
      };
    }
    return {
      name,
      type: 'remote',
      enabled: server.enabled ?? true,
      timeout: server.timeout,
      url: server.url,
      headers: server.headers,
    };
  });
}

function inlineToLayer(args: EnvironmentInlineArgs): Layer | null {
  const { envVars, encryptedSecrets, setupCommands, mcpServers, runtimeSkills, runtimeAgents } =
    args;
  const hasInline =
    !!envVars ||
    !!encryptedSecrets ||
    (setupCommands?.length ?? 0) > 0 ||
    !!mcpServers ||
    (runtimeSkills?.length ?? 0) > 0 ||
    (runtimeAgents?.length ?? 0) > 0;
  if (!hasInline) return null;

  return {
    envVars: { ...(envVars ?? {}) },
    secrets: { ...(encryptedSecrets ?? {}) },
    networkSecrets: {},
    commands: setupCommands ? [...setupCommands] : [],
    mcpServers: mcpServers ? clientRecordToMcpServers(mcpServers) : [],
    skills: (runtimeSkills ?? []).map(s =>
      'source' in s
        ? { name: s.name, source: s.source }
        : { name: s.name, rawMarkdown: s.rawMarkdown, files: s.files ?? {} }
    ),
    agents: runtimeAgents ? [...runtimeAgents] : [],
    // Inline kilo commands are not supported — there is no `runtimeKiloCommands`
    // argument. Commands from resolved profiles flow through the DB query path
    // above (profileToLayer). Unresolved pass-through handles commands supplied
    // directly by the caller without merging.
    kiloCommands: [],
    // Inline instructions are not supported either; like kilo commands they
    // arrive only through the resolved-profile DB query path.
    instructions: [],
  };
}

function environmentToLayer(environment: EnvironmentSessionLayer | undefined): Layer | null {
  if (!environment) return null;
  const hasContent =
    Object.keys(environment.envVars ?? {}).length > 0 ||
    Object.keys(environment.encryptedSecrets ?? {}).length > 0 ||
    Object.keys(environment.networkSecrets ?? {}).length > 0 ||
    (environment.setupCommands?.length ?? 0) > 0;
  if (!hasContent) return null;

  return {
    envVars: { ...(environment.envVars ?? {}) },
    secrets: { ...(environment.encryptedSecrets ?? {}) },
    networkSecrets: { ...(environment.networkSecrets ?? {}) },
    commands: environment.setupCommands ? [...environment.setupCommands] : [],
    mcpServers: [],
    skills: [],
    agents: [],
    kiloCommands: [],
    instructions: [],
  };
}

/**
 * Reduce layers into a single result. Precedence: later layer wins per key.
 * `envVars`, `secrets`, and `networkSecrets` are mutually exclusive
 * representations of the same key space. A key contributed by a later layer in
 * any representation deletes that key from the other two representations in
 * earlier layers, so a lower-priority value cannot outlive a higher override.
 * Within one layer the precedence is `networkSecrets` over `secrets` over
 * `envVars`: `envVars` entries are skipped when `secrets` or `networkSecrets`
 * has the key, and `networkSecrets` delete same-key `secrets`.
 *
 * Disabled MCP servers (`enabled === false`) are skipped — they neither
 * contribute nor shadow an enabled entry of the same name in an earlier
 * layer. This matches the per-profile behavior so the inline layer behaves
 * symmetrically.
 */
function mergeLayers(layers: Layer[]): MergeProfileConfigurationResult {
  const envVars: Record<string, string> = {};
  const secrets: Record<string, AadBoundEnvelope> = {};
  const networkSecrets: NetworkSecrets = {};
  const commands: string[] = [];
  const mcpByName = new Map<string, McpServerForSession>();
  const skillByName = new Map<string, MergedSkillForSession>();
  const agentBySlug = new Map<string, MergedAgentForSession>();
  const commandByName = new Map<string, KiloCommandForSession>();
  const instructionByName = new Map<string, MergedInstructionForSession>();

  for (const layer of layers) {
    for (const key of Object.keys(layer.envVars)) {
      delete secrets[key];
      delete networkSecrets[key];
    }
    for (const key of Object.keys(layer.secrets)) {
      delete envVars[key];
      delete networkSecrets[key];
    }
    for (const key of Object.keys(layer.networkSecrets)) {
      delete envVars[key];
      delete secrets[key];
    }
    for (const [key, value] of Object.entries(layer.envVars)) {
      if (Object.hasOwn(layer.secrets, key) || Object.hasOwn(layer.networkSecrets, key)) continue;
      envVars[key] = value;
    }
    Object.assign(secrets, layer.secrets);
    Object.assign(networkSecrets, layer.networkSecrets);
    for (const key of Object.keys(layer.networkSecrets)) delete secrets[key];
    commands.push(...layer.commands);
    for (const server of layer.mcpServers) {
      if (!server.enabled) continue;
      mcpByName.set(server.name, server);
    }
    for (const skill of layer.skills) {
      if ('source' in skill) {
        skillByName.set(skill.name, { name: skill.name, source: skill.source });
      } else {
        skillByName.set(skill.name, {
          name: skill.name,
          rawMarkdown: skill.rawMarkdown,
          files: skill.files,
        });
      }
    }
    for (const agent of layer.agents) {
      agentBySlug.set(agent.slug, agent);
    }
    for (const cmd of layer.kiloCommands) {
      commandByName.set(cmd.name, cmd);
    }
    for (const instruction of layer.instructions) {
      instructionByName.set(instruction.name, instruction);
    }
  }

  return {
    envVars: Object.keys(envVars).length > 0 ? envVars : undefined,
    setupCommands: commands.length > 0 ? commands : undefined,
    encryptedSecrets: Object.keys(secrets).length > 0 ? secrets : undefined,
    ...(Object.keys(networkSecrets).length > 0 ? { networkSecrets } : {}),
    mcpServers: mcpByName.size > 0 ? Array.from(mcpByName.values()) : undefined,
    skills: skillByName.size > 0 ? Array.from(skillByName.values()) : undefined,
    agents: agentBySlug.size > 0 ? Array.from(agentBySlug.values()) : undefined,
    kiloCommands: commandByName.size > 0 ? Array.from(commandByName.values()) : undefined,
    instructions: instructionByName.size > 0 ? Array.from(instructionByName.values()) : undefined,
  };
}

/** How much a resolution may infer beyond the profile the caller named. */
type ProfileResolutionMode = 'implicit-defaults' | 'explicit-only';

/**
 * The session and Web configuration: the repository binding and the owner's
 * default profile fill the slots the caller did not name.
 */
export async function mergeProfileConfiguration(
  db: WorkerDb,
  args: MergeProfileConfigurationArgs
): Promise<MergeProfileConfigurationResult> {
  return mergeProfileLayers(db, args, 'implicit-defaults');
}

/**
 * The explicit-profile-only configuration: only the profile the caller names is
 * layered. A repository binding and the owner's default profile are never
 * resolved, so a caller that names no profile gets no profile configuration at
 * all. A sandbox uses this, because it may only run the profile it names.
 */
export async function mergeExplicitProfileConfiguration(
  db: WorkerDb,
  args: MergeProfileConfigurationArgs
): Promise<MergeProfileConfigurationResult> {
  return mergeProfileLayers(db, args, 'explicit-only');
}

async function mergeProfileLayers(
  db: WorkerDb,
  args: MergeProfileConfigurationArgs,
  mode: ProfileResolutionMode
): Promise<MergeProfileConfigurationResult> {
  const { profileId, owner, userId, repoFullName, platform } = args;
  const implicit = mode === 'implicit-defaults';
  // A V2 environment has no single repository, so the repository binding does
  // not apply. The implicit default still does.
  const binds = appliesRepoBindings(args.environment);

  // Look up the inputs to resolution. The repository binding is independent of
  // the top-profile lookup, so run them concurrently.
  const repoBindingLookup =
    implicit && binds && repoFullName && platform
      ? getBindingForRepo(db, owner, repoFullName, platform)
      : Promise.resolve(null);

  const topProfileLookup = (async () => {
    if (profileId) {
      await verifyProfileIdAccessible(db, profileId, owner, userId);
      return { explicitOverrideProfileId: profileId, effectiveDefaultProfileId: null };
    }

    // Default fills the top slot when no explicit pick is made — even if a
    // repo binding is also present, in which case the default layers on top.
    // The environment version does not affect the default. An explicit-only
    // resolution never reads one.
    const effectiveDefaultProfileId = implicit
      ? owner.type === 'organization' && userId
        ? await getEffectiveDefaultProfileId(db, userId, owner.id, {
            includePersonalDefault: args.includePersonalDefault,
          })
        : await getDefaultProfileId(db, owner)
      : null;
    return { explicitOverrideProfileId: null, effectiveDefaultProfileId };
  })();

  const [repoBindingProfileId, topProfile] = await Promise.all([
    repoBindingLookup,
    topProfileLookup,
  ]);
  const { explicitOverrideProfileId, effectiveDefaultProfileId } = topProfile;

  const { base, top } = resolveProfileLayers({
    repoBindingProfileId,
    effectiveDefaultProfileId,
    explicitOverrideProfileId,
  });

  const profilesToLoad: string[] = [];
  if (base) profilesToLoad.push(base.profileId);
  if (top) profilesToLoad.push(top.profileId);

  // Load profile data for the resolved layers in one read-only
  // repeatable-read transaction. All collections for every distinct layer are
  // read by one statement, so a session prepared during a profile import sees
  // either the complete old or the complete new bundle, never a mixture.
  const distinctProfileIds = Array.from(new Set(profilesToLoad));
  const profileData =
    distinctProfileIds.length === 0
      ? []
      : await db.transaction(
          async tx => {
            const result = await tx.execute(loadProfileCollectionsSql(distinctProfileIds));
            return (result.rows as unknown as ProfileCollectionRow[]).map(
              materializeProfileCollections
            );
          },
          { isolationLevel: 'repeatable read', accessMode: 'read only' }
        );

  // Stack layers in precedence order: environment < repo-binding base <
  // explicit/default top < inline. The inline layer is built from the args and
  // treated as just one more profile so the merge logic does not branch on its
  // source.
  const layers: Layer[] = [];
  const environmentLayer = environmentToLayer(args.environment);
  if (environmentLayer) layers.push(environmentLayer);
  for (const layer of [base, top]) {
    const data = layer ? profileData.find(d => d.profileId === layer.profileId) : undefined;
    if (!data) continue;
    // Profile setup commands are session setup: they run beside an environment
    // as non-fatal commands. A command that was also moved into the environment
    // runs twice; the user can remove the duplicate from the profile.
    layers.push(profileToLayer(data));
  }
  const inline = inlineToLayer(args);
  if (inline) layers.push(inline);

  // The active layer's id: the top layer when it applied, else the repo-binding
  // base. `top` is dropped when it duplicates `base`, so a dropped top leaves
  // the (identical) base id as the active profile.
  const resolvedProfileId = top?.profileId ?? base?.profileId ?? null;

  const startCommands = args.environment?.startCommands ?? [];
  const environmentSetupCommandCount =
    args.environment === undefined ? undefined : (args.environment.setupCommands?.length ?? 0);
  const skippedAgentSlugs = profileData.flatMap(data => data.agents.skippedSlugs);
  return {
    ...mergeLayers(layers),
    ...(startCommands.length > 0 ? { startCommands: [...startCommands] } : {}),
    ...(environmentSetupCommandCount === undefined ? {} : { environmentSetupCommandCount }),
    ...(resolvedProfileId ? { resolvedProfileId } : {}),
    ...(skippedAgentSlugs.length > 0 ? { skippedAgentSlugs } : {}),
  };
}

/**
 * Shape the cloud-agent-next client accepts for each MCP server in the
 * `mcpServers` record. Each env/header value is either a plain string or an
 * encrypted envelope; the worker decrypts envelope-shaped entries per key
 * just before writing KILO_CONFIG_CONTENT.
 */
export type ClientMcpServerValue =
  | {
      type: 'local';
      command: string[];
      environment?: Record<string, SessionMcpSecretValue>;
      enabled?: boolean;
      timeout?: number;
    }
  | {
      type: 'remote';
      url: string;
      headers?: Record<string, SessionMcpSecretValue>;
      enabled?: boolean;
      timeout?: number;
    };

/**
 * Convert the merged profile MCP servers into the Record<name, value>
 * shape accepted by the cloud-agent-next client.
 */
export function profileMcpServersToClientRecord(
  servers: McpServerForSession[] | undefined
): Record<string, ClientMcpServerValue> | undefined {
  if (!servers || servers.length === 0) return undefined;
  const out: Record<string, ClientMcpServerValue> = {};
  for (const server of servers) {
    if (server.type === 'local') {
      out[server.name] = {
        type: 'local',
        command: server.command ?? [],
        environment: server.environment,
        enabled: server.enabled,
        timeout: server.timeout,
      };
    } else {
      out[server.name] = {
        type: 'remote',
        url: server.url ?? '',
        headers: server.headers,
        enabled: server.enabled,
        timeout: server.timeout,
      };
    }
  }
  return out;
}
