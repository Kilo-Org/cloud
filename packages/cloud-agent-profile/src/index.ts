// Types
export type {
  ProfileOwner,
  ProfileOwnerType,
  ProfileDatabase,
  ProfileTransaction,
  RepositoryPlatform,
  ProfileVarResponse,
  ProfileCommandResponse,
  ProfileMcpServerResponse,
  McpServerConfigFragment,
  ProfileSkillResponse,
  ProfileAgentResponse,
  ProfileKiloCommandResponse,
  ProfileInstructionMetadata,
  ProfileInstructionResponse,
  ProfileResponse,
  ProfileResponseWithOwner,
  ProfileMetadata,
  ProfileMetadataWithOwner,
  ProfileSummary,
  ProfileSummaryWithOwner,
  ProfileSelectorSummary,
  ProfileOverview,
  CombinedProfilesResult,
  CombinedProfileMetadataResult,
} from './types';
export { MASKED_SECRET_VALUE } from './types';

// Pure resolution helpers
export {
  appliesRepoBindings,
  canonicalRepoFullName,
  canApplyRepoBinding,
  isSupportedRepoBindingPlatform,
  resolveProfileLayers,
  resolveRepoBindingProfileId,
  type ProfileLayer,
  type ProfileLayerSource,
  type RepoBindingCandidate,
  type RepoBindingContext,
  type ResolvedProfileLayers,
  type ResolveProfileLayersInput,
  type ResolveRepoBindingProfileIdInput,
} from './profile-resolution';

// Session-config merge (main entry point for callers)
export {
  mergeProfileConfiguration,
  mergeExplicitProfileConfiguration,
  profileMcpServersToClientRecord,
  ProfileNotFoundError,
  type MergeProfileConfigurationArgs,
  type MergeProfileConfigurationResult,
  type EnvironmentInlineArgs,
  type MergedSkillForSession,
  type MergedAgentForSession,
  type MergedKiloCommandForSession,
  type MergedInstructionForSession,
  type ClientMcpServerValue,
  type InlineSkillInput,
  type InlineAgentInput,
} from './profile-session-config';

// Utilities
export {
  buildEffectiveDefaultLookup,
  buildOwnerColumns,
  buildOwnerCondition,
  buildOwnershipCondition,
  profileExistsForOwner,
  verifyProfileOwnership,
  type EffectiveDefaultLookup,
  type EffectiveDefaultLookupOptions,
} from './profile-utils';

// Profile response contracts (single source of truth for API schemas)
export {
  MAX_OWNER_PROFILES,
  profileOwnerTypeSchema,
  profileMetadataSchema,
  profileMetadataWithOwnerSchema,
  profileSummarySchema,
  profileSummaryWithOwnerSchema,
  profileSelectorSummarySchema,
  profileOverviewSchema,
  profileVarResponseSchema,
  profileCommandResponseSchema,
  mcpServerLocalConfigSchema,
  mcpServerRemoteConfigSchema,
  mcpServerConfigFragmentSchema,
  profileMcpServerResponseSchema,
  profileSkillResponseSchema,
  profileAgentResponseSchema,
  profileKiloCommandResponseSchema,
  profileInstructionMetadataSchema,
  profileInstructionResponseSchema,
  profileResponseSchema,
  profileResponseWithOwnerSchema,
  combinedProfilesResultSchema,
  combinedProfileMetadataResultSchema,
} from './contracts/profiles';

// Canonical environment and profile transport contracts
export {
  environmentEgressPolicySchema,
  environmentNameSchema,
  environmentKeySchema,
  environmentPlainVarsSchema,
  environmentSecretsSchema,
  environmentCommandsSchema,
  environmentSecretChangesSchema,
  environmentSandboxAllocationSchema,
  environmentRequiredHostsSchema,
  environmentRepositorySelectionSchema,
  environmentRepositorySelectionListSchema,
  environmentRepositoryFilterSchema,
  type EnvironmentRepositorySelection,
  type EnvironmentRepositoryFilter,
  createEnvironmentBodySchema,
  updateEnvironmentBodySchema,
  environmentSummarySchema,
  environmentResponseSchema,
  environmentListResponseSchema,
  createEnvironmentResponseSchema,
  updateEnvironmentResponseSchema,
  requestEnvironmentBuildBodySchema,
  environmentBuildLogsQuerySchema,
  profileNameSchema,
  profileDescriptionSchema,
  profileVarInputSchema,
  profileCommandsInputSchema,
  createProfileBodySchema,
  updateProfileBodySchema,
  profileListResponseSchema,
  successResponseSchema,
  createProfileResponseSchema,
} from './contracts/config-schemas';

// Profile CRUD + lookups
export {
  createProfile,
  insertProfileRow,
  updateProfile,
  deleteProfile,
  listProfileMetadata,
  listProfileSelectorSummaries,
  listProfiles,
  getProfile,
  getProfileOverview,
  setDefaultProfile,
  applyDefaultProfile,
  clearDefaultProfile,
  getDefaultProfile,
  resolveEffectiveDefaultProfileId,
  type EffectiveDefaultProfileInput,
} from './profile-service';

// Composite profile creation (profile + vars + commands + default in one transaction)
export {
  createProfileWithContent,
  type ProfileCreateInput,
  type ProfileCreateVar,
} from './profile-create-service';

// Var CRUD
export {
  MAX_PROFILE_VARS,
  profileVarColumns,
  setVar,
  setVars,
  type ProfileVarSetInput,
  deleteVar,
  listVars,
  type ProfileNetworkSecretPolicy,
  type VarForSession,
} from './profile-vars-service';

// Secret sealing (Cloud KMS, or the legacy RSA key outside production)
export type { CloudAgentSecretSealer, SecretEncryption } from './secret-sealing';

// Command CRUD
export {
  MAX_PROFILE_COMMANDS,
  MAX_PROFILE_COMMAND_LENGTH,
  filterWritableCommands,
  writableCommands,
  setCommands,
  listCommands,
} from './profile-commands-service';

// MCP server CRUD + session helpers
export {
  MAX_PROFILE_MCP_SERVERS,
  MAX_MCP_SERVER_NAME_LENGTH,
  MAX_MCP_ENV_OR_HEADERS,
  mcpLocalConfigInputSchema,
  mcpRemoteConfigInputSchema,
  mcpLocalServerInputSchema,
  mcpRemoteServerInputSchema,
  mcpServerFullInputSchema,
  listMcpServersForProfile,
  getProfileMcpServers,
  createMcpServer,
  updateMcpServer,
  deleteMcpServer,
  setMcpEnabled,
  getMcpServersForSession,
  type McpServerInput,
  type McpServerForSession,
} from './profile-mcp-service';

// Skill CRUD + session helpers
export {
  MAX_PROFILE_SKILLS,
  MAX_SKILL_NAME_LENGTH,
  MAX_SKILL_MARKDOWN_LENGTH,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_COMPANION_FILES,
  MAX_SKILL_COMPANION_FILE_SIZE,
  MAX_SKILL_COMPANION_FILES_TOTAL,
  MAX_SKILL_COMPANION_PATH_LENGTH,
  skillNameSchema,
  skillFilesSchema,
  skillCustomInputSchema,
  skillUpdateInputSchema,
  skillsShInputSchema,
  parseSkillFrontmatter,
  listSkillsForProfile,
  getProfileSkills,
  createCustomSkill,
  createSkillsShSkill,
  updateSkill,
  deleteSkill,
  setSkillEnabled,
  getSkillsForSession,
  type SkillCustomInput,
  type SkillUpdateInput,
  type SkillsShInput,
  type SkillForSession,
} from './profile-skills-service';

export type { SkillsShSource } from './skills-sh';

// Size-limit copy shared by the profile and runtime contracts
export { LIMIT_UNIT, overLimitMessage, overTotalMessage } from './contracts/limit-copy';

// Agent CRUD + session helpers
export {
  MAX_PROFILE_AGENTS,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENT_SLUG_LENGTH,
  BUILTIN_AGENT_SLUGS,
  agentSlugSchema,
  agentNameSchema,
  agentCreateInputSchema,
  agentUpdateInputSchema,
  listAgentsForProfile,
  getProfileAgents,
  createAgent,
  updateAgent,
  deleteAgent,
  type SessionAgents,
  type AgentCreateInput,
  type AgentUpdateInput,
  type AgentForSession,
} from './profile-agents-service';

// Kilo command CRUD + session helpers
export {
  MAX_PROFILE_KILO_COMMANDS,
  MAX_KILO_COMMAND_NAME_LENGTH,
  MAX_KILO_COMMAND_TEMPLATE_LENGTH,
  MAX_KILO_COMMAND_DESCRIPTION_LENGTH,
  MAX_KILO_COMMAND_AGENT_LENGTH,
  MAX_KILO_COMMAND_MODEL_LENGTH,
  BUILTIN_COMMAND_NAMES,
  kiloCommandNameSchema,
  kiloCommandReorderIdsSchema,
  kiloCommandCreateInputSchema,
  kiloCommandUpdateInputSchema,
  listKiloCommandsForProfile,
  getProfileKiloCommands,
  createKiloCommand,
  updateKiloCommand,
  deleteKiloCommand,
  setKiloCommandEnabled,
  reorderKiloCommands,
  getKiloCommandsForSession,
  type KiloCommandCreateInput,
  type KiloCommandUpdateInput,
  type KiloCommandForSession,
} from './profile-kilo-commands-service';

// Instruction CRUD + session helpers
export {
  MAX_PROFILE_INSTRUCTIONS,
  instructionCreateInputSchema,
  instructionUpdateInputSchema,
  listInstructionsForProfile,
  getProfileInstructions,
  listInstructionMetadataForProfile,
  getProfileInstructionMetadata,
  getProfileInstruction,
  createInstruction,
  updateInstruction,
  deleteInstruction,
  setInstructionEnabled,
  getInstructionsForSession,
  type InstructionCreateInput,
  type InstructionUpdateInput,
  type InstructionForSession,
} from './profile-instructions-service';

// Repo binding CRUD
export {
  bindProfileToRepo,
  unbindRepo,
  removeRepoBinding,
  listBindings,
  type RepoBinding,
} from './repo-binding-service';

// Combined repository settings (profile binding + allocation override)
export {
  setRepositorySettings,
  removeRepositorySettings,
  type RepositorySettingsInput,
} from './repository-settings-service';

// Sandbox allocation settings (context default + per-repository overrides)
export {
  MAX_OWNER_REPO_SANDBOX_ALLOCATIONS,
  getSandboxAllocationSettings,
  getRepoSandboxAllocation,
  getSandboxAllocationCandidates,
  setContextSandboxAllocation,
  clearContextSandboxAllocation,
  setRepoSandboxAllocation,
  clearRepoSandboxAllocation,
  type SandboxAllocationSettings,
  type SandboxAllocationCandidates,
  type RepositoryAllocationSetting,
} from './sandbox-allocation-settings-service';

// User-scoped built-in agent overrides (model, variant, visibility)
export {
  CLOUD_AGENT_BUILTIN_AGENTS,
  CLOUD_AGENT_BUILTIN_AGENT_SLUGS,
  BuiltinAgentOverrideSchema,
  BuiltinAgentSettingsSchema,
  BuiltinAgentSettingsInputSchema,
  getCloudAgentBuiltinAgent,
  normalizeBuiltinAgentSettings,
  hasBuiltinAgentSettings,
  parsePersistedBuiltinAgentSettings,
  mergeBuiltinAgentSettingsPreservingUnknown,
  MAX_BUILTIN_AGENT_MODEL_LENGTH,
  MAX_BUILTIN_AGENT_VARIANT_LENGTH,
  type CloudAgentBuiltinAgentDefinition,
  type CloudAgentBuiltinAgentSlug,
  type BuiltinAgentOverride,
  type BuiltinAgentSettings,
} from './builtin-agents';
export { getBuiltinAgentSettings, setBuiltinAgentSettings } from './builtin-agent-settings-service';

// User-scoped per-model context-window caps
export {
  ModelContextLimitsSchema,
  normalizeModelContextLimits,
  hasModelContextLimits,
  MAX_MODEL_CONTEXT_LIMITS,
  MAX_MODEL_CONTEXT_LIMIT_MODEL_LENGTH,
  MIN_MODEL_CONTEXT_TOKENS,
  MAX_MODEL_CONTEXT_TOKENS,
  type ModelContextLimits,
} from './model-context-limits';
export { getModelContextLimits, setModelContextLimits } from './model-context-limits-service';
export { getCloudAgentUserSettings, type CloudAgentUserSettings } from './user-settings-service';
export {
  getWebSearchPreference,
  parseWebSearchPreference,
  setWebSearchPreference,
  webSearchPreferenceSchema,
  type WebSearchPreference,
} from './web-search-settings-service';
export {
  DEFAULT_AUTO_GIT_SETTINGS,
  autoGitSettingsSchema,
  autoGitSettingsUpdateSchema,
  parseAutoGitSettings,
  setAutoGitSettings,
  type AutoGitSettings,
  type AutoGitSettingsUpdate,
} from './auto-git-settings-service';

// Local config import (preview diff + selective upsert)
export {
  buildImportPreview,
  applyImport,
  importFieldChangeSchema,
  postImportAgentSchema,
  postImportKiloCommandSchema,
  postImportSkillSchema,
  postImportInstructionSchema,
  importIssueSchema,
  importCategoryPreviewSchema,
  configImportPreviewSchema,
  type ConfigImportPreview,
  type ImportCategoryPreview,
  type ImportChangedItem,
  type ImportFieldChange,
  type PostImportAgent,
  type PostImportInstruction,
  type PostImportKiloCommand,
  type PostImportSkill,
} from './profile-import-service';
// Repository environments
export {
  ENVIRONMENT_SECRET_PLACEHOLDER,
  ENVIRONMENT_LIMITS,
  ENVIRONMENT_KEY_PATTERN,
  isReservedEnvironmentKey,
  validateEnvironmentName,
  assertValidEnvironmentKey,
  validateEnvironmentPlainVars,
  validateEnvironmentSecretValue,
  validateEnvironmentCommands,
  validateEnvironmentVarCount,
  environmentRepositoryMemberOf,
  environmentRepositoryMembers,
  bitbucketCloneUrl,
  environmentRepositoryKey,
  gitlabProjectPath,
  repositoryLeaf,
  isSafeRepositoryLeaf,
  normalizeRepoFullName,
  sameRepositoryIdentity,
  type EnvironmentRepositoryKeyInput,
  type EnvironmentOwner,
  type EnvironmentPlatform,
  type EnvironmentRepositoryIdentity,
  type EnvironmentReferenceRepository,
  type EnvironmentRepositoryMember,
  type EnvironmentIdentityInput,
  type EnvironmentIdentityResponse,
  type EnvironmentV1CreateInput,
  type EnvironmentV2CreateInput,
  type EnvironmentCreateInput,
  type EnvironmentSecretChange,
  type EnvironmentUpdateInput,
  type EnvironmentSessionLayer,
  type EnvironmentReference,
  type EnvironmentForSession,
  type EnvironmentBuildInput,
  type EnvironmentResponse,
  type EnvironmentSummary,
} from './environment-contracts';
export {
  environmentRepositoryEntrySchema,
  environmentRepositoriesSchema,
  type EnvironmentRepositoryEntry,
} from './environment-repository-entry';
export {
  createEnvironment,
  updateEnvironment,
  deleteEnvironment,
  getEnvironment,
  getEnvironments,
  getEnvironmentNames,
  getEnvironmentAllocation,
  listEnvironments,
  listEnvironmentsForOwner,
  listHostedEnvironmentSummaries,
  loadEnvironmentForSession,
  loadEnvironmentForSandbox,
  loadHostedEnvironmentForSession,
  loadEnvironmentBuildInput,
  readEnvironmentReference,
  lockActiveOrganization,
  type EnvironmentForSandboxResolution,
  type EnvironmentSessionResolution,
  type EnvironmentTransaction,
  type HostedEnvironmentCatalogPage,
  type HostedEnvironmentRepositorySummary,
  type HostedEnvironmentResolution,
  type HostedEnvironmentSummary,
} from './environment-service';
export {
  sandboxRepositoriesOf,
  type EnvironmentSandboxRepository,
} from './environment-repositories';
export {
  buildEnvironmentOwnershipCondition,
  setupRunOwnershipCondition,
} from './environment-lookup';
export {
  networkSecretWrites,
  type AwsNetworkSecretStore,
  type NetworkSecretWrites,
} from './network-secret-storage';

// Repository environment setup runs
export {
  ENVIRONMENT_SETUP_LIMITS,
  ENVIRONMENT_SETUP_RUN_STATUSES,
  ENVIRONMENT_SETUP_RUN_STATUS_METADATA,
  OPEN_SETUP_RUN_STATUSES,
  TERMINAL_SETUP_RUN_STATUSES,
  ABANDONABLE_SETUP_RUN_STATUSES,
  AGENT_WRITABLE_SETUP_RUN_STATUSES,
  AGENT_ACTIVE_SETUP_RUN_STATUSES,
  RESUMABLE_SETUP_RUN_STATUSES,
  STALE_DRAFT_SETUP_RUN_STATUSES,
  ENVIRONMENT_SETUP_STATUS_REASONS,
  PUBLISHABLE_SETUP_RUN_STATUSES,
  publishSetupRunRequirement,
  HIGH_PRIVILEGE_SECRET_PATTERNS,
  isHighPrivilegeSecretKey,
  isOpenSetupRunStatus,
  isTerminalSetupRunStatus,
  isResumableSetupRunStatus,
  isAgentWritableSetupRunStatus,
  isAgentActiveSetupRunStatus,
  isStaleDraftSetupRunStatus,
  pendingRequestCount,
  isRestrictedEgress,
  mergeRequiredHosts,
  evaluateCompletionGate,
  type EnvironmentSetupCheck,
  type EnvironmentSetupNetworkRequest,
  type EnvironmentSetupPendingVerification,
  type EnvironmentSetupPreviousConfiguration,
  type EnvironmentSetupRunStatus,
  type EnvironmentSetupSecretRequest,
  type EnvironmentSetupTargetSettings,
  type EnvironmentSetupVerification,
  type EnvironmentSetupCompletionGateInput,
  type EnvironmentSetupCompletionGateResult,
  type PublishSetupRunMode,
} from './environment-setup-contracts';

// Environment setup run domain service
export {
  createSetupRunWithDraft,
  attachSetupSession,
  cancelUnstartedSetupRun,
  failSetupRunByAgent,
  completeSetupRun,
  getSetupRun,
  getSetupRunBySession,
  listSetupRunsForEnvironment,
  listOpenSetupRunsForOwner,
  updateDraftByAgent,
  addSecretRequests,
  resolveSecretRequests,
  addNetworkRequests,
  resolveNetworkRequests,
  reserveVerification,
  attachVerificationChild,
  releaseVerification,
  recordVerification,
  getAgentWritableSetupRun,
  publishSetupRun,
  revertSetupRun,
  cancelSetupRun,
  resumeSetupRun,
  loadSetupRunForSession,
  cleanupSetupRuns,
  CLEANUP_STALE_DRAFT_LIMIT,
  CLEANUP_STALE_DRAFT_BATCH_SIZE,
  type AddNetworkRequestsInput,
  type AddSecretRequestsInput,
  type AttachSetupSessionInput,
  type AttachVerificationChildInput,
  type CancelSetupRunInput,
  type CleanupSetupRunsOptions,
  type CleanupSetupRunsResult,
  type CreateSetupRunWithDraftInput,
  type CreateSetupRunWithDraftResult,
  type EnvironmentSetupStatusReason,
  type FailSetupRunInput,
  type LoadSetupRunForSessionInput,
  type OpenSetupRunSummary,
  type PublishSetupRunInput,
  type PublishSetupRunResult,
  type RecordVerificationInput,
  type ReleaseVerificationInput,
  type ReserveVerificationInput,
  type ReserveVerificationResult,
  type ResolveNetworkRequestsInput,
  type ResolveSecretRequestsInput,
  type ResolveSecretRequestsResult,
  type ResumeSetupRunInput,
  type RevertSetupRunInput,
  type SetupNetworkRequestInput,
  type SetupSecretRequestInput,
  type UpdateDraftByAgentInput,
} from './environment-setup-service';
