import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profiles,
  agent_environment_profile_agents,
  agent_environment_profile_commands,
  agent_environment_profile_instructions,
  agent_environment_profile_kilo_commands,
  agent_environment_profile_mcp_servers,
  agent_environment_profile_repo_bindings,
  agent_environment_profile_skills,
  agent_environment_profile_vars,
} from '@kilocode/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import {
  anyEncryptedEnvelopeSchema,
  bindEnvelopeAad,
  buildAgentProfileNetworkSecretAad,
  buildAgentProfileVarAad,
  type AadBoundEnvelope,
} from '@kilocode/encryption';
import type { AgentConfig } from '@kilocode/db/schema-types';
import type { VarForSession } from './profile-vars-service';
import {
  mapMcpServerForSession,
  type McpServerForSession,
  type SessionMcpSecretValue,
} from './profile-mcp-service';
import { mapSkillForSession, type SkillForSession } from './profile-skills-service';
import {
  mapAgentsForSession,
  type AgentForSession,
  type SessionAgents,
} from './profile-agents-service';
import type { KiloCommandForSession } from './profile-kilo-commands-service';
import type { InstructionForSession } from './profile-instructions-service';
import {
  appliesRepoBindings,
  canonicalRepoFullName,
  resolveProfileLayers,
} from './profile-resolution';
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

function profileOwnershipSql(owner: ProfileOwner, userId?: string): SQL {
  const p = agent_environment_profiles;
  if (owner.type === 'organization') {
    // In org context, a user may also select their personal profile.
    return userId
      ? sql`(${p.owned_by_organization_id} = ${owner.id} OR ${p.owned_by_user_id} = ${userId})`
      : sql`${p.owned_by_organization_id} = ${owner.id}`;
  }
  return sql`${p.owned_by_user_id} = ${owner.id}`;
}

function bindingProfileSql(owner: ProfileOwner, repoFullName: string, platform: string): SQL {
  const b = agent_environment_profile_repo_bindings;
  const repo = canonicalRepoFullName(repoFullName);
  const ownership =
    owner.type === 'user'
      ? sql`${b.owned_by_user_id} = ${owner.id} AND ${b.owned_by_organization_id} IS NULL`
      : sql`${b.owned_by_organization_id} = ${owner.id} AND ${b.owned_by_user_id} IS NULL`;
  return sql`(
    SELECT ${b.profile_id} from ${b}
    WHERE ${b.repo_full_name} = ${repo}
      AND ${b.platform} = ${platform}
      AND ${ownership}
    LIMIT 1
  )`;
}

function defaultProfileSql(
  owner: ProfileOwner,
  userId?: string,
  includePersonalDefault?: boolean
): SQL {
  const p = agent_environment_profiles;
  if (owner.type === 'organization') {
    if (userId && (includePersonalDefault ?? true)) {
      return sql`(
        SELECT ${p.id} from ${p}
        WHERE ${p.is_default} = true
          AND (${p.owned_by_user_id} = ${userId} OR ${p.owned_by_organization_id} = ${owner.id})
        ORDER BY CASE WHEN ${p.owned_by_user_id} = ${userId} THEN 0 ELSE 1 END
        LIMIT 1
      )`;
    }
    if (userId) {
      return sql`(
        SELECT ${p.id} from ${p}
        WHERE ${p.is_default} = true AND ${p.owned_by_organization_id} = ${owner.id}
        LIMIT 1
      )`;
    }
    return sql`(
      SELECT ${p.id} from ${p}
      WHERE ${p.is_default} = true AND ${p.owned_by_organization_id} = ${owner.id}
      LIMIT 1
    )`;
  }
  return sql`(
    SELECT ${p.id} from ${p}
    WHERE ${p.is_default} = true AND ${p.owned_by_user_id} = ${owner.id}
    LIMIT 1
  )`;
}

function explicitProfileAccessSql(profileId: string, owner: ProfileOwner, userId?: string): SQL {
  const p = agent_environment_profiles;
  return sql`EXISTS (
    SELECT 1 from ${p}
    WHERE ${p.id} = ${profileId} AND ${profileOwnershipSql(owner, userId)}
  )`;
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

type ProfileSelection = {
  repoBindingProfileId: string | null;
  explicitOverrideProfileId: string | null;
  effectiveDefaultProfileId: string | null;
};

/**
 * Resolve the binding, explicit pick and default in one parameterized
 * statement. An explicit-only request without a profile touches no table.
 */
async function resolveProfileSelection(
  db: WorkerDb,
  args: MergeProfileConfigurationArgs,
  mode: ProfileResolutionMode
): Promise<ProfileSelection> {
  const { profileId, owner, userId, repoFullName, platform } = args;
  const implicit = mode === 'implicit-defaults';
  if (!implicit && !profileId) {
    return {
      repoBindingProfileId: null,
      explicitOverrideProfileId: null,
      effectiveDefaultProfileId: null,
    };
  }

  // A V2 environment has no single repository, so the repository binding does
  // not apply. The implicit default still does.
  const binds = appliesRepoBindings(args.environment);
  const bindingSelect =
    implicit && binds && repoFullName && platform
      ? bindingProfileSql(owner, repoFullName, platform)
      : sql`NULL::uuid`;

  if (profileId) {
    const result = await db.execute<{
      bindingProfileId: string | null;
      explicitAccessible: boolean;
    }>(sql`
      SELECT
        ${bindingSelect} AS "bindingProfileId",
        ${explicitProfileAccessSql(profileId, owner, userId)} AS "explicitAccessible"
    `);
    const row = result.rows[0];
    if (!row?.explicitAccessible) {
      throw new ProfileNotFoundError(profileId);
    }
    return {
      repoBindingProfileId: row.bindingProfileId ?? null,
      explicitOverrideProfileId: profileId,
      effectiveDefaultProfileId: null,
    };
  }

  const defaultSelect = defaultProfileSql(owner, userId, args.includePersonalDefault);
  const result = await db.execute<{
    bindingProfileId: string | null;
    effectiveDefaultProfileId: string | null;
  }>(sql`
    SELECT
      ${bindingSelect} AS "bindingProfileId",
      ${defaultSelect} AS "effectiveDefaultProfileId"
  `);
  const row = result.rows[0];
  return {
    repoBindingProfileId: row?.bindingProfileId ?? null,
    explicitOverrideProfileId: null,
    effectiveDefaultProfileId: row?.effectiveDefaultProfileId ?? null,
  };
}

type BatchMcpServerRow = Parameters<typeof mapMcpServerForSession>[1];
type BatchSkillRow = Parameters<typeof mapSkillForSession>[0];
type BatchAgentRow = { slug: string; name: string; config: unknown };

type BatchProfileCollectionsRow = {
  profileId: string;
  vars: VarForSession[];
  commands: string[];
  mcpServers: BatchMcpServerRow[];
  skills: BatchSkillRow[];
  agents: BatchAgentRow[];
  kiloCommands: KiloCommandForSession[];
  instructions: InstructionForSession[];
};

/**
 * Read every collection for all resolved profiles in one statement. Scalar
 * aggregates keep each collection independent (no Cartesian row
 * multiplication), and the single statement snapshot makes the whole bundle
 * consistent even while an import commits concurrently.
 */
async function loadProfileCollections(
  db: WorkerDb,
  profileIds: readonly string[]
): Promise<Map<string, ProfileLayerData>> {
  const ids = [...new Set(profileIds)];
  if (ids.length === 0) return new Map();

  const result = await db.execute<BatchProfileCollectionsRow>(sql`
    WITH requested AS (
      SELECT profile_id, ord
      from unnest(${sql.param(ids)}::uuid[]) WITH ORDINALITY AS input(profile_id, ord)
    )
    SELECT
      requested.profile_id AS "profileId",
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'key', v.key,
          'value', v.value,
          'isSecret', v.is_secret,
          'delivery', v.delivery,
          'allowedHosts', v.allowed_hosts,
          'locations', v.injection_locations
        ) ORDER BY v.key)
        from ${agent_environment_profile_vars} v
        WHERE v.profile_id = requested.profile_id
      ), '[]'::jsonb) AS "vars",
      coalesce((
        SELECT jsonb_agg(c.command ORDER BY c.sequence)
        from ${agent_environment_profile_commands} c
        WHERE c.profile_id = requested.profile_id
      ), '[]'::jsonb) AS "commands",
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'id', m.id,
          'name', m.name,
          'type', m.type,
          'enabled', m.enabled,
          'timeout', m.timeout,
          'config', m.config
        ) ORDER BY m.name)
        from ${agent_environment_profile_mcp_servers} m
        WHERE m.profile_id = requested.profile_id
      ), '[]'::jsonb) AS "mcpServers",
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'name', s.name,
          'sourceType', s.source_type,
          'sourceUrl', s.source_url,
          'rawMarkdown', s.raw_markdown,
          'files', s.files
        ) ORDER BY s.name)
        from ${agent_environment_profile_skills} s
        WHERE s.profile_id = requested.profile_id AND s.enabled = true
      ), '[]'::jsonb) AS "skills",
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'slug', a.slug,
          'name', a.name,
          'config', a.config
        ) ORDER BY a.slug)
        from ${agent_environment_profile_agents} a
        WHERE a.profile_id = requested.profile_id
      ), '[]'::jsonb) AS "agents",
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'name', k.name,
          'description', k.description,
          'template', k.template,
          'agent', k.agent,
          'model', k.model,
          'subtask', k.subtask
        ) ORDER BY k.sort_order, k.name)
        from ${agent_environment_profile_kilo_commands} k
        WHERE k.profile_id = requested.profile_id AND k.enabled = true
      ), '[]'::jsonb) AS "kiloCommands",
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'name', i.name,
          'content', i.content
        ) ORDER BY i.name)
        from ${agent_environment_profile_instructions} i
        WHERE i.profile_id = requested.profile_id AND i.enabled = true
      ), '[]'::jsonb) AS "instructions"
    from requested
    ORDER BY requested.ord
  `);

  const byProfileId = new Map<string, ProfileLayerData>();
  for (const row of result.rows) {
    byProfileId.set(row.profileId, {
      profileId: row.profileId,
      vars: row.vars,
      commands: row.commands,
      mcpServers: row.mcpServers.map(server => mapMcpServerForSession(row.profileId, server)),
      skills: row.skills.map(skill => mapSkillForSession(skill)),
      agents: mapAgentsForSession(row.agents),
      kiloCommands: row.kiloCommands,
      instructions: row.instructions,
    });
  }
  return byProfileId;
}

async function mergeProfileLayers(
  db: WorkerDb,
  args: MergeProfileConfigurationArgs,
  mode: ProfileResolutionMode
): Promise<MergeProfileConfigurationResult> {
  const selection = await resolveProfileSelection(db, args, mode);
  const { base, top } = resolveProfileLayers({
    repoBindingProfileId: selection.repoBindingProfileId,
    effectiveDefaultProfileId: selection.effectiveDefaultProfileId,
    explicitOverrideProfileId: selection.explicitOverrideProfileId,
  });

  const profilesToLoad: string[] = [];
  if (base) profilesToLoad.push(base.profileId);
  if (top) profilesToLoad.push(top.profileId);
  const profileData = await loadProfileCollections(db, profilesToLoad);

  // Stack layers in precedence order: environment < repo-binding base <
  // explicit/default top < inline. The inline layer is built from the args and
  // treated as just one more profile so the merge logic does not branch on its
  // source.
  const layers: Layer[] = [];
  const environmentLayer = environmentToLayer(args.environment);
  if (environmentLayer) layers.push(environmentLayer);
  for (const layer of [base, top]) {
    const data = layer ? profileData.get(layer.profileId) : undefined;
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
  const skippedAgentSlugs = [...new Set(profilesToLoad)].flatMap(
    id => profileData.get(id)?.agents.skippedSlugs ?? []
  );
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
