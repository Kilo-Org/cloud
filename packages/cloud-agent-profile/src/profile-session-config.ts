import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_agents,
  agent_environment_profile_commands,
  agent_environment_profile_instructions,
  agent_environment_profile_kilo_commands,
  agent_environment_profile_mcp_servers,
  agent_environment_profile_repo_bindings,
  agent_environment_profile_skills,
  agent_environment_profile_vars,
  agent_environment_profiles,
} from '@kilocode/db/schema';
import { and, eq, getTableName, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import type { EncryptedEnvelope } from '@kilocode/encryption';
import type { AgentConfig } from '@kilocode/db/schema-types';
import type { VarForSession } from './profile-vars-service';
import {
  mapMcpServerForSession,
  type McpServerForSession,
  type McpServerSessionRow,
  type StoredMcpSecretValue,
} from './profile-mcp-service';
import {
  mapSkillForSession,
  type SkillForSession,
  type SkillSessionRow,
} from './profile-skills-service';
import {
  mapAgentsForSession,
  type AgentForSession,
  type AgentSessionRow,
  type SessionAgents,
} from './profile-agents-service';
import type { KiloCommandForSession } from './profile-kilo-commands-service';
import type { InstructionForSession } from './profile-instructions-service';
import { appliesRepoBindings, resolveProfileLayers } from './profile-resolution';
import { buildBindingOwnerCondition, canonicalRepoFullName } from './repo-binding-db';
import { buildOwnershipCondition } from './profile-utils';
import { encryptedEnvelopeSchema, type EnvironmentSessionLayer } from './environment-contracts';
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
  encryptedSecrets?: Record<string, EncryptedEnvelope>;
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
  encryptedSecrets?: Record<string, EncryptedEnvelope>;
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

/**
 * Normalized per-source contribution. Profile rows and inline args are both
 * shaped into this so the merge becomes a single reduce.
 */
type Layer = {
  envVars: Record<string, string>;
  secrets: Record<string, EncryptedEnvelope>;
  networkSecrets: NetworkSecrets;
  commands: string[];
  mcpServers: McpServerForSession[];
  skills: SkillForSession[];
  agents: AgentForSession[];
  kiloCommands: KiloCommandForSession[];
  instructions: InstructionForSession[];
};

type ProfileLayerData = {
  vars: readonly VarForSession[];
  commands: readonly string[];
  mcpServers: readonly McpServerForSession[];
  skills: readonly SkillForSession[];
  agents: SessionAgents;
  kiloCommands: readonly KiloCommandForSession[];
  instructions: readonly InstructionForSession[];
};

function profileToLayer(data: ProfileLayerData): Layer {
  const envVars: Record<string, string> = {};
  const secrets: Record<string, EncryptedEnvelope> = {};
  const networkSecrets: NetworkSecrets = {};
  for (const variable of data.vars) {
    if (variable.delivery === 'network') {
      networkSecrets[variable.key] = storedNetworkSecret({
        ...variable,
        allowedHosts: variable.allowedHosts ?? null,
        locations: variable.locations ?? null,
      });
    } else if (variable.isSecret) {
      secrets[variable.key] = encryptedEnvelopeSchema.parse(JSON.parse(variable.value));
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
 * A later layer's key deletes the opposite representation of the same key from
 * earlier layers, so an environment secret cannot outlive a higher plaintext
 * override (and the reverse). Within one layer the secret representation wins.
 *
 * Disabled MCP servers (`enabled === false`) are skipped — they neither
 * contribute nor shadow an enabled entry of the same name in an earlier
 * layer. This matches the per-profile behavior so the inline layer behaves
 * symmetrically.
 */
function mergeLayers(layers: Layer[]): MergeProfileConfigurationResult {
  const envVars: Record<string, string> = {};
  const secrets: Record<string, EncryptedEnvelope> = {};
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

type ProfileCandidateRow = {
  id: string;
  vars: VarForSession[];
  commands: string[];
  mcpServers: McpServerSessionRow[];
  skills: SkillSessionRow[];
  agents: AgentSessionRow[];
  kiloCommands: KiloCommandForSession[];
  instructions: InstructionForSession[];
  repoBindingProfileId: string | null;
  topProfileId: string | null;
};

/**
 * Render a column as a table-qualified identifier. Drizzle's single-table
 * SELECT builder rewrites columns embedded directly in SQL selection fields to
 * bare identifiers, so the outer profile id in a correlated subquery must be
 * emitted as an explicit identifier instead of a column chunk.
 */
function qualifiedColumn(column: AnyColumn): SQL {
  return sql`${sql.identifier(getTableName(column.table))}.${sql.identifier(column.name)}`;
}

function profileCollectionSql() {
  const profileId = qualifiedColumn(agent_environment_profiles.id);

  const vars = sql<VarForSession[]>`coalesce((
    select json_agg(json_build_object(
      'key', ${agent_environment_profile_vars.key},
      'value', ${agent_environment_profile_vars.value},
      'isSecret', ${agent_environment_profile_vars.is_secret},
      'delivery', ${agent_environment_profile_vars.delivery},
      'allowedHosts', ${agent_environment_profile_vars.allowed_hosts},
      'locations', ${agent_environment_profile_vars.injection_locations}
    ) order by ${agent_environment_profile_vars.key})
    from ${agent_environment_profile_vars}
    where ${agent_environment_profile_vars.profile_id} = ${profileId}
  ), '[]'::json)`;

  const commands = sql<string[]>`coalesce((
    select json_agg(${agent_environment_profile_commands.command} order by ${agent_environment_profile_commands.sequence})
    from ${agent_environment_profile_commands}
    where ${agent_environment_profile_commands.profile_id} = ${profileId}
  ), '[]'::json)`;

  const mcpServers = sql<McpServerSessionRow[]>`coalesce((
    select json_agg(json_build_object(
      'name', ${agent_environment_profile_mcp_servers.name},
      'type', ${agent_environment_profile_mcp_servers.type},
      'enabled', ${agent_environment_profile_mcp_servers.enabled},
      'timeout', ${agent_environment_profile_mcp_servers.timeout},
      'config', ${agent_environment_profile_mcp_servers.config}
    ) order by ${agent_environment_profile_mcp_servers.name})
    from ${agent_environment_profile_mcp_servers}
    where ${agent_environment_profile_mcp_servers.profile_id} = ${profileId}
      and ${agent_environment_profile_mcp_servers.enabled} = true
  ), '[]'::json)`;

  const skills = sql<SkillSessionRow[]>`coalesce((
    select json_agg(json_build_object(
      'name', ${agent_environment_profile_skills.name},
      'sourceType', ${agent_environment_profile_skills.source_type},
      'sourceUrl', ${agent_environment_profile_skills.source_url},
      'rawMarkdown', ${agent_environment_profile_skills.raw_markdown},
      'files', ${agent_environment_profile_skills.files}
    ) order by ${agent_environment_profile_skills.name})
    from ${agent_environment_profile_skills}
    where ${agent_environment_profile_skills.profile_id} = ${profileId}
      and ${agent_environment_profile_skills.enabled} = true
  ), '[]'::json)`;

  const agents = sql<AgentSessionRow[]>`coalesce((
    select json_agg(json_build_object(
      'slug', ${agent_environment_profile_agents.slug},
      'name', ${agent_environment_profile_agents.name},
      'config', ${agent_environment_profile_agents.config}
    ) order by ${agent_environment_profile_agents.slug})
    from ${agent_environment_profile_agents}
    where ${agent_environment_profile_agents.profile_id} = ${profileId}
  ), '[]'::json)`;

  const kiloCommands = sql<KiloCommandForSession[]>`coalesce((
    select json_agg(json_build_object(
      'name', ${agent_environment_profile_kilo_commands.name},
      'description', ${agent_environment_profile_kilo_commands.description},
      'template', ${agent_environment_profile_kilo_commands.template},
      'agent', ${agent_environment_profile_kilo_commands.agent},
      'model', ${agent_environment_profile_kilo_commands.model},
      'subtask', ${agent_environment_profile_kilo_commands.subtask}
    ) order by ${agent_environment_profile_kilo_commands.sort_order}, ${agent_environment_profile_kilo_commands.name})
    from ${agent_environment_profile_kilo_commands}
    where ${agent_environment_profile_kilo_commands.profile_id} = ${profileId}
      and ${agent_environment_profile_kilo_commands.enabled} = true
  ), '[]'::json)`;

  const instructions = sql<InstructionForSession[]>`coalesce((
    select json_agg(json_build_object(
      'name', ${agent_environment_profile_instructions.name},
      'content', ${agent_environment_profile_instructions.content}
    ) order by ${agent_environment_profile_instructions.name})
    from ${agent_environment_profile_instructions}
    where ${agent_environment_profile_instructions.profile_id} = ${profileId}
      and ${agent_environment_profile_instructions.enabled} = true
  ), '[]'::json)`;

  return { vars, commands, mcpServers, skills, agents, kiloCommands, instructions };
}

function defaultProfileIdSql(owner: ProfileOwner, userId?: string) {
  if (owner.type === 'organization' && userId) {
    const personalDefault = sql<string | null>`(
      select ${agent_environment_profiles.id}
      from ${agent_environment_profiles}
      where ${and(
        eq(agent_environment_profiles.owned_by_user_id, userId),
        eq(agent_environment_profiles.is_default, true)
      )}
      limit 1
    )`;
    const orgDefault = sql<string | null>`(
      select ${agent_environment_profiles.id}
      from ${agent_environment_profiles}
      where ${and(
        eq(agent_environment_profiles.owned_by_organization_id, owner.id),
        eq(agent_environment_profiles.is_default, true)
      )}
      limit 1
    )`;
    return sql<string | null>`coalesce(${personalDefault}, ${orgDefault})`;
  }
  return sql<string | null>`(
    select ${agent_environment_profiles.id}
    from ${agent_environment_profiles}
    where ${and(buildOwnershipCondition(owner), eq(agent_environment_profiles.is_default, true))}
    limit 1
  )`;
}

function resolveCandidateProfileIdsSql(args: {
  implicit: boolean;
  binds: boolean;
  profileId?: string;
  owner: ProfileOwner;
  userId?: string;
  repoFullName?: string;
  platform?: 'github' | 'gitlab';
}) {
  const none = sql<string | null>`null::uuid`;
  const hasRepoBinding = Boolean(args.implicit && args.binds && args.repoFullName && args.platform);
  const repoBindingProfileId =
    hasRepoBinding && args.repoFullName && args.platform
      ? sql<string | null>`(
          select ${agent_environment_profile_repo_bindings.profile_id}
          from ${agent_environment_profile_repo_bindings}
          where ${and(
            eq(
              agent_environment_profile_repo_bindings.repo_full_name,
              canonicalRepoFullName(args.repoFullName)
            ),
            eq(agent_environment_profile_repo_bindings.platform, args.platform),
            buildBindingOwnerCondition(args.owner)
          )}
          limit 1
        )`
      : none;

  let topProfileId: SQL<string | null> = none;
  if (args.profileId) {
    const accessible =
      args.owner.type === 'organization' && args.userId
        ? or(
            buildOwnershipCondition(args.owner),
            buildOwnershipCondition({ type: 'user', id: args.userId })
          )
        : buildOwnershipCondition(args.owner);
    topProfileId = sql<string | null>`(
      select ${agent_environment_profiles.id}
      from ${agent_environment_profiles}
      where ${and(eq(agent_environment_profiles.id, args.profileId), accessible)}
      limit 1
    )`;
  } else if (args.implicit) {
    topProfileId = defaultProfileIdSql(args.owner, args.userId);
  }

  return { repoBindingProfileId, topProfileId, hasRepoBinding };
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

  // Explicit-only resolution with no named profile reads no profile at all.
  // Every other path resolves the candidate layers and all seven collections
  // in one SELECT, so the rows share one MVCC snapshot without a transaction.
  let rows: ProfileCandidateRow[] = [];
  if (implicit || profileId) {
    const { repoBindingProfileId, topProfileId, hasRepoBinding } = resolveCandidateProfileIdsSql({
      implicit,
      binds,
      profileId,
      owner,
      userId,
      repoFullName,
      platform,
    });
    const candidatePredicate = hasRepoBinding
      ? or(
          eq(agent_environment_profiles.id, repoBindingProfileId),
          eq(agent_environment_profiles.id, topProfileId)
        )
      : eq(agent_environment_profiles.id, topProfileId);
    rows = await db
      .select({
        id: agent_environment_profiles.id,
        ...profileCollectionSql(),
        repoBindingProfileId,
        topProfileId,
      })
      .from(agent_environment_profiles)
      .where(candidatePredicate)
      .limit(2);
  }

  // An explicit pick must resolve through the accessibility predicate even when
  // a repository binding also matched. The top-profile subquery only returns
  // the named id when the caller may access that profile, so a binding row
  // whose id happens to match the pick does not satisfy this check by itself.
  if (profileId && !rows.some(row => row.id === profileId && row.topProfileId === profileId)) {
    throw new ProfileNotFoundError(profileId);
  }

  const rowById = new Map(rows.map(row => [row.id, row]));
  const repoBindingProfileId = rows[0]?.repoBindingProfileId ?? null;
  const effectiveDefaultProfileId = !profileId && implicit ? (rows[0]?.topProfileId ?? null) : null;

  const { base, top } = resolveProfileLayers({
    repoBindingProfileId,
    effectiveDefaultProfileId,
    explicitOverrideProfileId: profileId || null,
  });

  // Stack layers in precedence order: environment < repo-binding base <
  // explicit/default top < inline. The inline layer is built from the args and
  // treated as just one more profile so the merge logic does not branch on its
  // source.
  const layers: Layer[] = [];
  const environmentLayer = environmentToLayer(args.environment);
  if (environmentLayer) layers.push(environmentLayer);
  const skippedAgentSlugs: string[] = [];
  for (const layer of [base, top]) {
    const row = layer ? rowById.get(layer.profileId) : undefined;
    if (!row) continue;
    const agents = mapAgentsForSession(row.agents);
    skippedAgentSlugs.push(...agents.skippedSlugs);
    // Profile setup commands are session setup: they run beside an environment
    // as non-fatal commands. A command that was also moved into the environment
    // runs twice; the user can remove the duplicate from the profile.
    layers.push(
      profileToLayer({
        vars: row.vars,
        commands: row.commands,
        mcpServers: row.mcpServers.map(mapMcpServerForSession),
        skills: row.skills.map(mapSkillForSession),
        agents,
        kiloCommands: row.kiloCommands,
        instructions: row.instructions,
      })
    );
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
      environment?: Record<string, StoredMcpSecretValue>;
      enabled?: boolean;
      timeout?: number;
    }
  | {
      type: 'remote';
      url: string;
      headers?: Record<string, StoredMcpSecretValue>;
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
