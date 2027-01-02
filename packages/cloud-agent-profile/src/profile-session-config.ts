import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_vars,
  agent_environment_profile_commands,
  agent_environment_profile_mcp_servers,
  agent_environment_profile_skills,
  agent_environment_profile_agents,
  agent_environment_profile_kilo_commands,
  agent_environment_profile_instructions,
} from '@kilocode/db/schema';
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import {
  anyEncryptedEnvelopeSchema,
  bindEnvelopeAad,
  buildAgentProfileNetworkSecretAad,
  buildAgentProfileVarAad,
  type AadBoundEnvelope,
} from '@kilocode/encryption';
import type { AgentConfig } from '@kilocode/db/schema-types';
import { resolveSessionProfileSelection } from './profile-service';
import { profileVarsSessionColumns, type VarForSession } from './profile-vars-service';
import {
  profileMcpServersSessionColumns,
  materializeMcpServerForSession,
  type McpServerForSession,
  type SessionMcpSecretValue,
  type StoredMcpServerForSessionRow,
} from './profile-mcp-service';
import {
  materializeSkillForSession,
  profileSkillsSessionColumns,
  profileSkillsSessionFilter,
  profileSkillsSessionOrder,
  type SkillForSession,
  type StoredSkillForSessionRow,
} from './profile-skills-service';
import {
  materializeAgentsForSession,
  profileAgentsSessionColumns,
  profileAgentsSessionOrder,
  type AgentForSession,
  type SessionAgents,
  type StoredAgentForSessionRow,
} from './profile-agents-service';
import {
  materializeCommandsForSession,
  profileCommandsSessionColumns,
  profileCommandsSessionOrder,
} from './profile-commands-service';
import {
  profileKiloCommandsSessionColumns,
  profileKiloCommandsSessionFilter,
  profileKiloCommandsSessionOrder,
  type KiloCommandForSession,
} from './profile-kilo-commands-service';
import {
  profileInstructionsSessionColumns,
  profileInstructionsSessionFilter,
  profileInstructionsSessionOrder,
  type InstructionForSession,
} from './profile-instructions-service';
import { appliesRepoBindings, resolveProfileLayers } from './profile-resolution';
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

type SessionCollectionRow = {
  profile_id: string;
  kind: 'vars' | 'commands' | 'mcpServers' | 'skills' | 'agents' | 'kiloCommands' | 'instructions';
  items: unknown;
};

function sessionProjection(columns: Record<string, SQLWrapper>): SQL {
  const fields = Object.entries(columns).map(
    ([key, column]) => sql`${sql.raw(`'${key}'`)}, ${column}`
  );
  return sql`jsonb_build_object(${sql.join(fields, sql`, `)})`;
}

function sessionAggregate(projection: SQL, order: readonly SQL[] = []): SQL {
  if (order.length === 0) return sql`jsonb_agg(${projection})`;
  return sql`jsonb_agg(${projection} order by ${sql.join([...order], sql`, `)})`;
}

export function sessionCollectionQuery(profileIds: string[]) {
  const ids = () =>
    sql.join(
      profileIds.map(id => sql`${id}::uuid`),
      sql`, `
    );

  return sql.join(
    [
      sql`
        select ${agent_environment_profile_vars.profile_id} as profile_id, 'vars' as kind,
          ${sessionAggregate(sessionProjection(profileVarsSessionColumns))} as items
        from ${agent_environment_profile_vars}
        where ${agent_environment_profile_vars.profile_id} in (${ids()})
        group by ${agent_environment_profile_vars.profile_id}
      `,
      sql`
        select ${agent_environment_profile_commands.profile_id} as profile_id, 'commands' as kind,
          ${sessionAggregate(
            sessionProjection(profileCommandsSessionColumns),
            profileCommandsSessionOrder
          )} as items
        from ${agent_environment_profile_commands}
        where ${agent_environment_profile_commands.profile_id} in (${ids()})
        group by ${agent_environment_profile_commands.profile_id}
      `,
      sql`
        select ${agent_environment_profile_mcp_servers.profile_id} as profile_id, 'mcpServers' as kind,
          ${sessionAggregate(sessionProjection(profileMcpServersSessionColumns))} as items
        from ${agent_environment_profile_mcp_servers}
        where ${agent_environment_profile_mcp_servers.profile_id} in (${ids()})
        group by ${agent_environment_profile_mcp_servers.profile_id}
      `,
      sql`
        select ${agent_environment_profile_skills.profile_id} as profile_id, 'skills' as kind,
          ${sessionAggregate(
            sessionProjection(profileSkillsSessionColumns),
            profileSkillsSessionOrder
          )} as items
        from ${agent_environment_profile_skills}
        where ${agent_environment_profile_skills.profile_id} in (${ids()})
          and ${profileSkillsSessionFilter}
        group by ${agent_environment_profile_skills.profile_id}
      `,
      sql`
        select ${agent_environment_profile_agents.profile_id} as profile_id, 'agents' as kind,
          ${sessionAggregate(
            sessionProjection(profileAgentsSessionColumns),
            profileAgentsSessionOrder
          )} as items
        from ${agent_environment_profile_agents}
        where ${agent_environment_profile_agents.profile_id} in (${ids()})
        group by ${agent_environment_profile_agents.profile_id}
      `,
      sql`
        select ${agent_environment_profile_kilo_commands.profile_id} as profile_id, 'kiloCommands' as kind,
          ${sessionAggregate(
            sessionProjection(profileKiloCommandsSessionColumns),
            profileKiloCommandsSessionOrder
          )} as items
        from ${agent_environment_profile_kilo_commands}
        where ${agent_environment_profile_kilo_commands.profile_id} in (${ids()})
          and ${profileKiloCommandsSessionFilter}
        group by ${agent_environment_profile_kilo_commands.profile_id}
      `,
      sql`
        select ${agent_environment_profile_instructions.profile_id} as profile_id, 'instructions' as kind,
          ${sessionAggregate(
            sessionProjection(profileInstructionsSessionColumns),
            profileInstructionsSessionOrder
          )} as items
        from ${agent_environment_profile_instructions}
        where ${agent_environment_profile_instructions.profile_id} in (${ids()})
          and ${profileInstructionsSessionFilter}
        group by ${agent_environment_profile_instructions.profile_id}
      `,
    ],
    sql` union all `
  );
}

async function loadSessionProfileData(
  db: WorkerDb,
  profileIds: string[]
): Promise<ProfileLayerData[]> {
  // Run inside a transaction so Worker DB clients apply the same lock bound
  // (`SET LOCAL lock_timeout`) as the previous session-layer transaction.
  const result = await db.transaction(tx => tx.execute(sessionCollectionQuery(profileIds)));
  const byProfile = new Map<string, ProfileLayerData>();
  const profileData: ProfileLayerData[] = [];
  for (const id of profileIds) {
    const data: ProfileLayerData = {
      profileId: id,
      vars: [],
      commands: [],
      mcpServers: [],
      skills: [],
      agents: { agents: [], skippedSlugs: [] },
      kiloCommands: [],
      instructions: [],
    };
    byProfile.set(id.toLowerCase(), data);
    profileData.push(data);
  }

  for (const row of result.rows as unknown as SessionCollectionRow[]) {
    const entry = byProfile.get(row.profile_id.toLowerCase());
    if (!entry) continue;
    const items = (row.items ?? []) as unknown[];
    switch (row.kind) {
      case 'vars':
        entry.vars = items as VarForSession[];
        break;
      case 'commands':
        entry.commands = materializeCommandsForSession(items as { command: string }[]);
        break;
      case 'mcpServers':
        entry.mcpServers = items.map(server =>
          materializeMcpServerForSession(row.profile_id, server as StoredMcpServerForSessionRow)
        );
        break;
      case 'skills':
        entry.skills = items.map(skill =>
          materializeSkillForSession(skill as StoredSkillForSessionRow)
        );
        break;
      case 'agents':
        entry.agents = materializeAgentsForSession(items as StoredAgentForSessionRow[]);
        break;
      case 'kiloCommands':
        entry.kiloCommands = items as KiloCommandForSession[];
        break;
      case 'instructions':
        entry.instructions = items as InstructionForSession[];
        break;
    }
  }

  return profileData;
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
    for (const [key, value] of Object.entries(layer.envVars)) {
      delete secrets[key];
      delete networkSecrets[key];
      envVars[key] = value;
    }
    for (const [key, value] of Object.entries(layer.secrets)) {
      delete envVars[key];
      delete networkSecrets[key];
      secrets[key] = value;
    }
    for (const [key, value] of Object.entries(layer.networkSecrets)) {
      delete envVars[key];
      delete secrets[key];
      networkSecrets[key] = value;
    }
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
  const includeBinding = Boolean(implicit && binds && repoFullName && platform);

  // Resolve the binding, explicit access, or default in one statement. An
  // explicit-only resolution that names no profile never reads.
  const selection = await resolveSessionProfileSelection(db, {
    profileId,
    owner,
    userId,
    includePersonalDefault: args.includePersonalDefault,
    repoFullName,
    platform,
    includeBinding,
    resolveDefault: implicit && !profileId,
  });

  if (profileId && !selection.explicitProfileId) {
    throw new ProfileNotFoundError(profileId);
  }

  const { base, top } = resolveProfileLayers({
    repoBindingProfileId: selection.repoBindingProfileId,
    effectiveDefaultProfileId: selection.defaultProfileId,
    explicitOverrideProfileId: selection.explicitProfileId,
  });

  const profilesToLoad: string[] = [];
  if (base) profilesToLoad.push(base.profileId);
  if (top) profilesToLoad.push(top.profileId);
  const distinctProfileIds = [
    ...new Map(profilesToLoad.map(id => [id.toLowerCase(), id])).values(),
  ];

  // One statement reads every collection for every resolved profile, so a
  // session prepared during an import sees one shared statement snapshot and
  // the same per-collection filters and orderings, without cross-product rows.
  const profileData =
    distinctProfileIds.length === 0 ? [] : await loadSessionProfileData(db, distinctProfileIds);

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
