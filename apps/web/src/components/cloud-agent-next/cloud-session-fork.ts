/**
 * Pure decision logic for "continue this session in a new Cloud Agent
 * session". Both Cloud Agent and read-only CLI sources use a `prepareSession`
 * clone request.
 *
 * This module stays free of tRPC, React, and server-only imports so the
 * derivation rules can be unit tested in isolation.
 */

import type { ModelSelection, SessionConfig, StoredMessage } from '@kilocode/cloud-agent-sdk';
import { parseGitLabBaseUrl, parseGitLabCloneUrl } from '@kilocode/worker-utils/gitlab-url';
import {
  githubRepoPathSchema,
  gitlabProjectPathSchema,
} from '@kilocode/worker-utils/cloud-agent-authority';

import {
  agentVariantSchema,
  basePrepareSessionNextSchema,
} from '@/routers/cloud-agent-next-schemas';
import { isBuiltinAgentMode, normalizeAlias } from './session-config';

/** The subset of a cloud session's runtime state this feature reads. */
export type CloudRuntimeConfig = {
  platform?: 'github' | 'gitlab' | 'bitbucket' | (string & {});
  githubRepo?: string;
  gitUrl?: string;
  mode?: string;
  model?: string;
  variant?: string;
  autoCommit?: boolean;
  runtimeAgents?: SessionConfig['runtimeAgents'];
};

/** Runtime agent in the shape the `prepareSession` schema expects. */
export type CloudRuntimeAgentInput = {
  slug: string;
  name: string;
  config: {
    model?: string;
    variant?: string;
    mode?: 'primary' | 'subagent' | 'all' | undefined;
    hidden?: boolean | undefined;
    disable?: boolean | undefined;
  };
};

export type CloudForkRejectionReason =
  | 'not-a-cloud-session'
  | 'runtime-unavailable'
  | 'missing-model'
  | 'missing-mode'
  | 'invalid-mode'
  | 'missing-repository'
  | 'unparseable-repository'
  | 'unsupported-platform'
  | 'organization-mismatch';

export type CloudForkRepository =
  | { kind: 'github'; fullName: string }
  | { kind: 'gitlab'; projectPath: string; instanceUrl?: string };

export type CloudForkFields = {
  mode: string;
  model: string;
  variant?: string;
  autoCommit: boolean;
  repository: CloudForkRepository;
  runtimeAgents?: CloudRuntimeAgentInput[];
};

export type DeriveCloudSessionForkResult =
  | { ok: true; fields: CloudForkFields }
  | { ok: false; reason: CloudForkRejectionReason };

export type ReadOnlyForkSettings = Pick<CloudRuntimeConfig, 'mode' | 'model' | 'variant'>;
type ReadOnlyForkDestination = ReadOnlyForkSettings & {
  gitLabInstanceUrl?: string;
};

export function getReadOnlyForkSettings(
  composerSettings: Pick<SessionConfig, 'mode' | 'model' | 'variant'> | null,
  observedModel: ModelSelection | null,
  messages: readonly StoredMessage['info'][]
): ReadOnlyForkSettings {
  const lastAssistant = messages.findLast(message => message.role === 'assistant');
  const mode = [normalizeAlias(composerSettings?.mode), normalizeAlias(lastAssistant?.mode)].find(
    isBuiltinAgentMode
  );
  const gatewayModel = observedModel?.model.providerID === 'kilo' ? observedModel : null;
  return {
    mode: mode ?? 'code',
    model: gatewayModel?.model.modelID ?? composerSettings?.model,
    variant: (gatewayModel ? gatewayModel.variant : composerSettings?.variant) ?? undefined,
  };
}

const MODE_SLUG_PATTERN = /^[a-z][a-z0-9-]*$/;
const MAX_MODE_SLUG_LENGTH = 50;

export function deriveCloudSessionForkFields(input: {
  session: { cloud_agent_session_id: string | null; git_url?: string | null };
  runtime: CloudRuntimeConfig | null;
  readOnlySettings?: ReadOnlyForkDestination;
}): DeriveCloudSessionForkResult {
  const { session, readOnlySettings } = input;
  let runtime = input.runtime;

  if (!session.cloud_agent_session_id) {
    if (!readOnlySettings) {
      return { ok: false, reason: 'not-a-cloud-session' };
    }
    if (!session.git_url) {
      return { ok: false, reason: 'missing-repository' };
    }
    runtime = { ...readOnlySettings, gitUrl: session.git_url };
  }

  if (!runtime) {
    return { ok: false, reason: 'runtime-unavailable' };
  }

  if (!runtime.model) {
    return { ok: false, reason: 'missing-model' };
  }

  const mode = runtime.mode;
  if (!mode) {
    return { ok: false, reason: 'missing-mode' };
  }
  if (!MODE_SLUG_PATTERN.test(mode) || mode.length > MAX_MODE_SLUG_LENGTH) {
    return { ok: false, reason: 'invalid-mode' };
  }

  const repository = !session.cloud_agent_session_id
    ? deriveReadOnlyRepository(runtime, readOnlySettings?.gitLabInstanceUrl)
    : deriveRepository(runtime);
  if (!repository.ok) {
    return repository;
  }

  return {
    ok: true,
    fields: {
      mode,
      model: runtime.model,
      // `variant` is optional and model-specific; a runtime variant that does
      // not fit the prepare schema charset would reject the whole fork at the
      // zod boundary, so drop malformed variants instead of failing the fork.
      ...(isValidVariant(runtime.variant) ? { variant: runtime.variant } : {}),
      autoCommit: runtime.autoCommit ?? false,
      repository: repository.fields,
      ...(runtime.runtimeAgents && runtime.runtimeAgents.length > 0
        ? { runtimeAgents: toPrepareRuntimeAgents(runtime.runtimeAgents) }
        : {}),
    },
  };
}

/** Map the flat runtime-agent shape into the nested `prepareSession` input shape. */
function toPrepareRuntimeAgents(
  agents: NonNullable<SessionConfig['runtimeAgents']>
): CloudRuntimeAgentInput[] {
  const prepared: CloudRuntimeAgentInput[] = [];
  for (const agent of agents) {
    if (!/^[a-z][a-z0-9-]*$/.test(agent.slug) || agent.slug.length > 50) continue;
    if (!agent.name || agent.name.length > 100) continue;
    const config: CloudRuntimeAgentInput['config'] = {};
    if (agent.mode !== undefined) config.mode = agent.mode;
    if (agent.hidden !== undefined) config.hidden = agent.hidden;
    if (agent.disable !== undefined) config.disable = agent.disable;
    if (agent.model && agent.model.length <= 200) {
      config.model = agent.model;
      // A variant is model-specific; only forward it alongside its model.
      if (isValidVariant(agent.variant)) {
        config.variant = agent.variant;
      }
    }
    prepared.push({ slug: agent.slug, name: agent.name, config });
    if (prepared.length === 20) {
      break;
    }
  }
  return prepared;
}

/** Variants are model-specific keys, so the shared schema bounds only their length. */
function isValidVariant(variant: string | undefined): variant is string {
  return typeof variant === 'string' && agentVariantSchema.safeParse(variant).success;
}

type RepositoryResult =
  | { ok: true; fields: CloudForkRepository }
  | { ok: false; reason: CloudForkRejectionReason };

function deriveReadOnlyRepository(
  runtime: CloudRuntimeConfig,
  gitLabInstanceUrl: string | undefined
): RepositoryResult {
  if (!runtime.gitUrl) return { ok: false, reason: 'missing-repository' };
  if (isGitHubForkUrl(runtime.gitUrl)) return deriveRepository(runtime);

  if (!gitLabInstanceUrl) return { ok: false, reason: 'unsupported-platform' };
  const source = runtime.gitUrl.trim().replace(/^git@([^:/]+):\/?/, 'ssh://git@$1/');
  let cloneUrl = source;
  if (source.startsWith('ssh://')) {
    const ssh = URL.parse(source);
    const instance = parseGitLabBaseUrl(gitLabInstanceUrl);
    if (!ssh || !instance || ssh.hostname.toLowerCase() !== new URL(instance.origin).hostname) {
      return { ok: false, reason: 'unparseable-repository' };
    }
    // GitLab can use different HTTPS and SSH ports for the same instance, and a
    // self-hosted instance may serve under a relative URL root that its SSH
    // remote does not repeat. Rebuild the HTTPS clone URL on the instance path.
    const path = ssh.pathname.startsWith(`${instance.basePath}/`)
      ? ssh.pathname
      : `${instance.basePath}${ssh.pathname}`;
    cloneUrl = `${instance.origin}${path}`;
  }
  // A CLI remote may keep a trailing slash; the clone parser rejects it.
  const repository = parseGitLabCloneUrl(cloneUrl.replace(/\/+$/, ''), gitLabInstanceUrl);
  if (!repository.success) return { ok: false, reason: 'unparseable-repository' };
  return {
    ok: true,
    fields: {
      kind: 'gitlab',
      projectPath: repository.projectPath,
      instanceUrl: repository.instanceOrigin,
    },
  };
}

export function isGitHubForkUrl(gitUrl: string): boolean {
  return gitHostOf(gitUrl) === 'github.com';
}

function deriveRepository(runtime: CloudRuntimeConfig): RepositoryResult {
  const platform = resolvePlatform(runtime);

  switch (platform) {
    case 'github': {
      const fullName =
        runtime.githubRepo ??
        (runtime.gitUrl ? parseGitHubRepoFromGitUrl(runtime.gitUrl) : undefined);
      if (!fullName) {
        return { ok: false, reason: 'missing-repository' };
      }
      if (!githubRepoPathSchema.safeParse(fullName).success) {
        return { ok: false, reason: 'unparseable-repository' };
      }
      return { ok: true, fields: { kind: 'github', fullName } };
    }
    case 'gitlab': {
      if (!runtime.gitUrl) {
        return { ok: false, reason: 'missing-repository' };
      }
      const projectPath = parseGitLabProjectPath(runtime.gitUrl);
      if (!projectPath) {
        return { ok: false, reason: 'unparseable-repository' };
      }
      return { ok: true, fields: { kind: 'gitlab', projectPath } };
    }
    case 'bitbucket':
      return { ok: false, reason: 'unsupported-platform' };
    default:
      return { ok: false, reason: 'unsupported-platform' };
  }
}

function resolvePlatform(
  runtime: CloudRuntimeConfig
): 'github' | 'gitlab' | 'bitbucket' | undefined {
  const platform = runtime.platform;
  if (platform === 'github') return 'github';
  if (platform === 'gitlab') return 'gitlab';
  if (platform === 'bitbucket') return 'bitbucket';
  if (runtime.githubRepo) {
    return 'github';
  }
  if (!runtime.gitUrl) {
    return undefined;
  }
  const host = gitHostOf(runtime.gitUrl);
  if (host === 'github.com') return 'github';
  if (host === 'bitbucket.org') return 'bitbucket';
  if (host !== null && (host === 'gitlab.com' || host.endsWith('.gitlab.com'))) return 'gitlab';
  return undefined;
}

function gitHostOf(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) {
    return null;
  }
  const scpStyle = /^[^@/]+@([^:]+):.+$/.exec(trimmed);
  if (scpStyle) {
    return scpStyle[1].toLowerCase();
  }
  try {
    return new URL(trimmed).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Extract the raw repository path from a supported clone URL. */
function cloneUrlPath(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) {
    return null;
  }
  const scpStyle = /^[^@/]+@[^:]+:(.+)$/.exec(trimmed);
  if (scpStyle) {
    return scpStyle[1];
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'ssh:') {
    return null;
  }
  // Read the raw path from the URL's own authority so URL normalization cannot
  // hide `.`/`..` segments, while malformed inputs the parser silently rewrites
  // (missing slashes, backslash separators) are rejected instead of remapped.
  if (/[\s\\]/.test(trimmed)) {
    return null;
  }
  const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.exec(trimmed);
  if (!scheme) {
    return null;
  }
  const rest = trimmed.slice(scheme[0].length);
  const authorityEndMatch = /[/?#]/.exec(rest);
  const authorityLength = authorityEndMatch ? authorityEndMatch.index : rest.length;
  if (authorityLength === 0) {
    return null;
  }
  const rawAuthority = rest.slice(0, authorityLength);
  try {
    if (new URL(`${parsed.protocol}//${rawAuthority}`).host !== parsed.host) {
      return null;
    }
  } catch {
    return null;
  }
  const rawPath = rest.slice(authorityLength).split(/[?#]/, 1)[0];
  return rawPath.replace(/^\/+/, '');
}

/**
 * Extract the `owner/repo` path from a GitHub clone URL. Accepts https and
 * SCP-style URLs and strips a trailing `.git` or slash. Returns `null` when
 * the path is not exactly two segments.
 */
export function parseGitHubRepoFromGitUrl(url: string): string | null {
  const path = cloneUrlPath(url);
  if (path === null) {
    return null;
  }
  const repo = path.replace(/\.git$/i, '').replace(/\/+$/, '');
  return githubRepoPathSchema.safeParse(repo).success ? repo : null;
}

/**
 * Extract the namespace/project path from a GitLab clone URL. Accepts https,
 * ssh://, and SCP-style URLs and strips a trailing `.git` or slash.
 * Returns `null` when the path does not contain at least a `group/project`.
 */
export function parseGitLabProjectPath(url: string): string | null {
  const path = cloneUrlPath(url);
  if (path === null) {
    return null;
  }
  const projectPath = path.replace(/\.git$/i, '').replace(/\/+$/, '');
  return gitlabProjectPathSchema.safeParse(projectPath).success ? projectPath : null;
}

export function cloudForkRejectionMessage(reason: CloudForkRejectionReason): string {
  switch (reason) {
    case 'not-a-cloud-session':
      return 'Only Cloud Agent sessions can be forked to a new Cloud Agent session.';
    case 'runtime-unavailable':
      return 'This session has no saved Cloud Agent configuration to copy.';
    case 'missing-model':
      return 'This session has no model selected to copy.';
    case 'missing-mode':
      return 'This session has no agent mode selected to copy.';
    case 'invalid-mode':
      return "This session's agent mode cannot be reused.";
    case 'missing-repository':
      return 'This session has no repository to copy.';
    case 'unsupported-platform':
      return "Forking this session's repository to a new Cloud Agent session is not supported yet.";
    case 'unparseable-repository':
      return "This session's repository cannot be reused.";
    case 'organization-mismatch':
      return 'You can only fork this session inside its own organization.';
  }
}

/** The pieces of a `getWithRuntimeState` result this flow reads. */
export type CloudSessionForkRuntimeStateResult = {
  session: {
    session_id: string;
    cloud_agent_session_id: string | null;
    organization_id: string | null;
    git_url?: string | null;
  };
  runtimeState: CloudRuntimeConfig | null;
};

/** Input the caller-bound `prepareSession` mutation must accept. */
export type CloudSessionForkCreateInput = {
  mode: string;
  model: string;
  variant?: string;
  autoCommit: boolean;
  cloneFromKiloSessionId: string;
  workspaceContinuation?: true;
  autoInitiate: true;
  operationKey: string;
  organizationId?: string;
  githubRepo?: string;
  gitlabProject?: string;
  expectedGitLabInstanceUrl?: string;
  runtimeAgents?: CloudRuntimeAgentInput[];
};

export function parsePendingCloudClone(
  stored: string,
  sessionId: string
): CloudSessionForkCreateInput | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(stored);
  } catch {
    return undefined;
  }
  const parsed = basePrepareSessionNextSchema.safeParse(raw);
  if (
    !parsed.success ||
    !parsed.data.workspaceContinuation ||
    parsed.data.cloneFromKiloSessionId !== sessionId
  ) {
    return undefined;
  }
  const {
    mode,
    model,
    variant,
    githubRepo,
    gitlabProject,
    expectedGitLabInstanceUrl,
    operationKey,
  } = parsed.data;
  return {
    mode,
    model,
    variant,
    githubRepo,
    gitlabProject,
    expectedGitLabInstanceUrl,
    operationKey,
    autoCommit: false,
    autoInitiate: true,
    workspaceContinuation: true,
    cloneFromKiloSessionId: sessionId,
  };
}

/** The session storage API the pending-clone helpers need. */
export type PendingCloneStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Browser storage refused the request, so the retry guarantee cannot be offered. */
export class PendingCloneStorageError extends Error {
  constructor() {
    super('Allow browser storage to continue this session in Cloud Agent, then try again.');
  }
}

/**
 * Read the create request stored for this session. An entry that no longer
 * matches the current schema is dropped: a stored request is only useful while
 * it can replay the same intent, and keeping it would block every later
 * attempt. A storage failure is different, because the action cannot promise a
 * safe retry without it, so it propagates.
 */
export function readPendingCloudClone(
  storage: PendingCloneStorage,
  storageKey: string,
  sessionId: string
): CloudSessionForkCreateInput | undefined {
  let stored: string | null;
  try {
    stored = storage.getItem(storageKey);
  } catch {
    throw new PendingCloneStorageError();
  }
  if (stored === null) return undefined;
  const input = parsePendingCloudClone(stored, sessionId);
  if (input !== undefined) return input;
  clearPendingCloudClone(storage, storageKey);
  return undefined;
}

export function writePendingCloudClone(
  storage: PendingCloneStorage,
  storageKey: string,
  input: CloudSessionForkCreateInput
): void {
  try {
    storage.setItem(storageKey, JSON.stringify(input));
  } catch {
    throw new PendingCloneStorageError();
  }
}

/** Best-effort cleanup; replaying a completed request stays safe if it fails. */
export function clearPendingCloudClone(storage: PendingCloneStorage, storageKey: string): void {
  try {
    storage.removeItem(storageKey);
  } catch {
    // A stored request that cannot be removed only matters until the tab closes.
  }
}

/** tRPC codes that mean the Worker made a final decision about this create. */
export const CLONE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'PAYMENT_REQUIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'PRECONDITION_FAILED',
  'UNPROCESSABLE_CONTENT',
]);

/**
 * Whether a stored continuation request is finished. A definite refusal of a
 * dispatched create is final for this intent, so replaying it would fail the
 * same way; an ambiguous failure (transport, timeout) keeps the request so a
 * retry replays the same intent instead of creating a duplicate.
 */
export function pendingCloneDisposition(input: {
  tracked: boolean;
  attemptedCreate: boolean;
  settledFailure: boolean;
  code: string | undefined;
}): 'clear' | 'keep' {
  if (!input.tracked) return 'keep';
  if (input.settledFailure) return 'clear';
  return input.attemptedCreate && input.code !== undefined && CLONE_REFUSAL_CODES.has(input.code)
    ? 'clear'
    : 'keep';
}

/**
 * The catalog option for a saved model id. The catalog and a saved session may
 * name the same model with or without the `kilo/` gateway prefix. A model the
 * catalog no longer offers returns undefined, so the fork reports the missing
 * model instead of starting on an unrelated one.
 */
export function findModelOption<T extends { id: string }>(
  options: readonly T[],
  model: string | undefined
): T | undefined {
  if (!model) return undefined;
  const wanted = model.replace(/^kilo\//, '');
  return options.find(option => option.id === model || option.id.replace(/^kilo\//, '') === wanted);
}

export type CloudSessionForkDeps = {
  getRuntimeState: (sessionId: string) => Promise<CloudSessionForkRuntimeStateResult>;
  createSession: (
    input: CloudSessionForkCreateInput
  ) => Promise<{ kiloSessionId: string; worktreeId?: string }>;
};

/** UI glue around `continueInNewCloudSession`: invalidation, navigation, errors. */
export type CloudForkFlowDeps = CloudSessionForkDeps & {
  invalidateSessionQueries: () => Promise<unknown> | unknown;
  navigateToSession: (kiloSessionId: string) => void;
  notifyError: (message: string) => void;
};

type CloudForkRequest = {
  sessionId: string;
  organizationId?: string;
  operationKey: string;
  getReadOnlySettings?: (gitUrl: string) => Promise<ReadOnlyForkDestination>;
  pendingInput?: CloudSessionForkCreateInput;
};

export type ContinueInNewCloudSessionResult =
  | { ok: true; kiloSessionId: string }
  | { ok: false; reason: CloudForkRejectionReason };

/**
 * Run a cloud-to-cloud fork and drive the success UI. Returns `true` when the
 * fork settled and navigation was requested; `false` when the source session
 * cannot be forked (after notifying the user why). Cache invalidation is
 * best-effort — a failure must not block navigation to the new session.
 */
export async function runCloudForkFlow(
  params: CloudForkRequest & { deps: CloudForkFlowDeps }
): Promise<boolean> {
  const { deps } = params;
  const result = await continueInNewCloudSession(params);

  if (!result.ok) {
    deps.notifyError(
      params.getReadOnlySettings && result.reason === 'missing-model'
        ? 'No model is available to continue in Cloud Agent.'
        : cloudForkRejectionMessage(result.reason)
    );
    return false;
  }

  try {
    await deps.invalidateSessionQueries();
  } catch {
    // A failed cache invalidation is cosmetic; the fork already exists.
  }

  deps.navigateToSession(result.kiloSessionId);
  return true;
}

/**
 * Fork a source session into a brand-new Cloud Agent session and return the
 * new session id. The destination is cloned from the source transcript and
 * inherits the source runtime's repository, model, mode, and custom agents.
 * The source session's profile (env vars, secrets, setup commands, MCP
 * servers, skills) and branch are not inherited; the fork starts from the
 * caller's default profile instead.
 *
 * `organizationId` describes the context the user is acting from: a personal
 * listing passes nothing, an organization listing passes the organization id.
 * A fork must stay inside the source session's own organization, so a context
 * mismatch is rejected before any create call.
 */
export async function continueInNewCloudSession(
  params: CloudForkRequest & { deps: CloudSessionForkDeps }
): Promise<ContinueInNewCloudSessionResult> {
  const { sessionId, organizationId, operationKey, getReadOnlySettings, pendingInput, deps } =
    params;
  const { session, runtimeState } = await deps.getRuntimeState(sessionId);

  if (session.organization_id !== (organizationId ?? null)) {
    return { ok: false, reason: 'organization-mismatch' };
  }

  if (pendingInput) {
    const { kiloSessionId } = await deps.createSession(pendingInput);
    return { ok: true, kiloSessionId };
  }

  let readOnlySettings: ReadOnlyForkDestination | undefined;
  if (getReadOnlySettings && !session.cloud_agent_session_id) {
    if (!session.git_url) {
      return { ok: false, reason: 'missing-repository' };
    }
    readOnlySettings = await getReadOnlySettings(session.git_url);
  }
  const derived = deriveCloudSessionForkFields({
    session,
    runtime: runtimeState,
    readOnlySettings,
  });
  if (!derived.ok) {
    return derived;
  }

  const { fields } = derived;
  const repositoryField =
    fields.repository.kind === 'github'
      ? { githubRepo: fields.repository.fullName }
      : {
          gitlabProject: fields.repository.projectPath,
          ...(fields.repository.instanceUrl
            ? { expectedGitLabInstanceUrl: fields.repository.instanceUrl }
            : {}),
        };

  const { kiloSessionId } = await deps.createSession({
    mode: fields.mode,
    model: fields.model,
    ...(fields.variant ? { variant: fields.variant } : {}),
    autoCommit: fields.autoCommit,
    ...(fields.runtimeAgents ? { runtimeAgents: fields.runtimeAgents } : {}),
    cloneFromKiloSessionId: sessionId,
    ...(readOnlySettings ? { workspaceContinuation: true } : {}),
    autoInitiate: true,
    operationKey,
    ...(organizationId ? { organizationId } : {}),
    ...repositoryField,
  });

  return { ok: true, kiloSessionId };
}

/** Relative chat URL for a session id in the given personal or org context. */
export function buildCloudChatSessionPath(
  organizationId: string | undefined,
  sessionId: string
): string {
  const basePath = organizationId ? `/organizations/${organizationId}/cloud` : '/cloud';
  return `${basePath}/chat?sessionId=${sessionId}`;
}
