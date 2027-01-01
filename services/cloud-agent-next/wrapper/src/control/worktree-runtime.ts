import {
  BITBUCKET_REVIEW_TARGET_ENV,
  BITBUCKET_TOKEN_ENV,
  KILO_BITBUCKET_REPOSITORY_SLUG_ENV,
  KILO_BITBUCKET_REPOSITORY_UUID_ENV,
  KILO_BITBUCKET_WORKSPACE_SLUG_ENV,
  KILO_BITBUCKET_WORKSPACE_UUID_ENV,
} from '../../../src/shared/bitbucket-review-target.js';
import {
  CONTROL_PLANE_SANDBOX_PERMISSION,
  NATIVE_WAKEUP_DENIALS,
} from '../../../src/shared/control-plane-permission.js';
import type {
  ControlPlaneRouteSpec,
  ControlPlaneSessionCredentialsPayload,
} from '../../../src/shared/control-plane-protocol.js';
import {
  GITHUB_REVIEW_MCP_BINARY,
  GITHUB_REVIEW_MCP_SERVER_NAME,
  GITHUB_REVIEW_TARGET_ENV,
  serializeGitHubReviewTarget,
} from '../../../src/shared/github-review-target.js';
import { applyGitHubReviewPublishConfig } from '../github-review-publish-config.js';

import {
  type ControlErrorCode,
  type SessionAttachPayload,
  type SessionRequestIdentity,
} from '../../../src/shared/sandbox-control-protocol.js';
import {
  CLOUD_WEB_SEARCH_DISABLED_ENV,
  CLOUD_WEB_SEARCH_PROVIDER_ENV,
  buildSystemGitConfigEnv,
  isReservedProfileEnvVar,
  isStrippedGitConfigEnvVar,
  isStrippedInheritedEnvVar,
  isStrippedRepositorySelectionGitEnvVar,
  type GitSigningEnvironment,
} from '../../../src/shared/runtime-environment.js';
import { kiloServerEnvForOrigin } from '../../../src/shared/kilo-server-env.js';
import { isCodeReviewReplayOrigin } from '../../../src/shared/review-origin.js';
import {
  REPLAY_SANDBOX_SHELL_ENV,
  REPLAY_SANDBOX_WORKSPACE_ENV,
} from '../../../src/shared/replay-sandbox.js';
import { REPLAY_SANDBOX_SHELL_PATH } from '../../../src/shared/runtime-distribution.js';
import {
  EVAL_REVIEW_MCP_BINARY,
  EVAL_REVIEW_MCP_SERVER_NAME,
  EVAL_REVIEW_MCP_TIMEOUT_MS,
  EVAL_REVIEW_TOOL_PERMISSION_KEY,
} from '../../../src/shared/eval-review-capture.js';
import { type WrapperKiloClient } from '../kilo-api.js';
import { fixedHomeEnvironment } from '../control-plane/workspace-home.js';
import { isCredentialFreeProxy } from '../control-plane/proxy-url.js';

export type WorktreeKiloAuth = NonNullable<SessionAttachPayload['kilo']>;
type RuntimeIsolation = 'directory-shared' | 'per-session';

/**
 * Reserved name of the workspace-owned built-in Cloud Agent MCP server. It
 * carries a rotating workspace credential, not user configuration, so it is
 * excluded from workspace-profile MCP sets and from MCP drift comparison.
 */
export const WORKSPACE_MCP_SERVER_NAME = 'kilo-cloud-agent';

export type WorktreeKiloRuntime = {
  readonly identity?: SessionRequestIdentity;
  readonly isolation?: RuntimeIsolation;
  readonly scopeId: string;
  readonly runtimeId: string;
  readonly directory: string;
  readonly env: Record<string, string>;
  readonly kiloClient: WrapperKiloClient;
  readonly signal: AbortSignal;
};
const MAX_KILO_CONFIG_BYTES = 96 * 1024;
const PROXY_ENV_NAME = /^(?:https?|all)_proxy$/i;
const BITBUCKET_METADATA_ENV_VARS = new Set([
  KILO_BITBUCKET_WORKSPACE_SLUG_ENV,
  KILO_BITBUCKET_REPOSITORY_SLUG_ENV,
  KILO_BITBUCKET_WORKSPACE_UUID_ENV,
  KILO_BITBUCKET_REPOSITORY_UUID_ENV,
  BITBUCKET_REVIEW_TARGET_ENV,
]);
export const INHERITED_GIT_CREDENTIALS = new Set([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GITLAB_TOKEN',
  'GITLAB_OAUTH_TOKEN',
  BITBUCKET_TOKEN_ENV,
  'BITBUCKET_APP_PASSWORD',
]);

export class WorktreeKiloRuntimeError extends Error {
  constructor(
    readonly code: ControlErrorCode,
    message: string,
    readonly retryable: boolean
  ) {
    super(message);
    this.name = 'WorktreeKiloRuntimeError';
  }
}

/**
 * Personal per-model context caps become `provider.kilo.models.<id>.limit.context`
 * entries, so Kilo compacts the conversation against the lowered window. The
 * config key is the gateway model id without the `kilo/` provider prefix.
 */
function buildModelContextLimitEntries(
  limits: ControlPlaneRouteSpec['modelContextLimits']
): Record<string, { limit: { context: number } }> | undefined {
  if (!limits || Object.keys(limits).length === 0) return undefined;
  const entries: Record<string, { limit: { context: number } }> = {};
  for (const [model, context] of Object.entries(limits)) {
    const id = model.replace(/^kilo\//, '');
    if (id) entries[id] = { limit: { context } };
  }
  return Object.keys(entries).length > 0 ? entries : undefined;
}

export function buildWorktreeKiloEnvironment(
  directory: string,
  home: string,
  kilo: WorktreeKiloAuth,
  environment: Record<string, string> = {},
  inherited: NodeJS.ProcessEnv = process.env,
  mcp?: SessionAttachPayload['mcp'],
  runtimeConfig?: Pick<
    ControlPlaneRouteSpec,
    | 'permission'
    | 'githubReviewTarget'
    | 'createdOnPlatform'
    | 'modelContextLimits'
    | 'webSearchDisabled'
    | 'webSearchProvider'
  > & {
    cloudAgentMcp?: ControlPlaneSessionCredentialsPayload['cloudAgentMcp'];
    /** Present only when the Worker authorized personal commit signing for this workspace. */
    gitSigning?: GitSigningEnvironment;
  }
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const [name, value] of Object.entries(inherited)) {
    if (
      value !== undefined &&
      !isStrippedInheritedEnvVar(name) &&
      !INHERITED_GIT_CREDENTIALS.has(name) &&
      !isStrippedGitConfigEnvVar(name) &&
      !isStrippedRepositorySelectionGitEnvVar(name) &&
      // The agent can read this environment, so a proxy credential stays in the wrapper.
      (!PROXY_ENV_NAME.test(name) || isCredentialFreeProxy(value))
    ) {
      env[name] = value;
    }
  }
  for (const [name, value] of Object.entries(environment)) {
    if (
      (!isReservedProfileEnvVar(name) || BITBUCKET_METADATA_ENV_VARS.has(name)) &&
      !isStrippedGitConfigEnvVar(name) &&
      !isStrippedRepositorySelectionGitEnvVar(name)
    ) {
      env[name] = value;
    }
  }

  const modelLimitEntries = buildModelContextLimitEntries(runtimeConfig?.modelContextLimits);
  const replayReview = isCodeReviewReplayOrigin(runtimeConfig?.createdOnPlatform);
  // The eval capture server is wrapper-owned and replay-only. It validates a
  // structured review submission and makes no network call or token read.
  const mcpServers: Record<string, unknown> = {
    ...Object.fromEntries(
      Object.entries(mcp ?? {}).filter(
        ([name]) => name !== GITHUB_REVIEW_MCP_SERVER_NAME && name !== WORKSPACE_MCP_SERVER_NAME
      )
    ),
    ...(runtimeConfig?.cloudAgentMcp
      ? {
          [WORKSPACE_MCP_SERVER_NAME]: {
            type: 'remote',
            url: runtimeConfig.cloudAgentMcp.url,
            oauth: false,
            headers: { Authorization: `Bearer ${runtimeConfig.cloudAgentMcp.token}` },
          },
        }
      : {}),
    ...(replayReview
      ? {
          [EVAL_REVIEW_MCP_SERVER_NAME]: {
            type: 'local',
            command: [EVAL_REVIEW_MCP_BINARY],
            timeout: EVAL_REVIEW_MCP_TIMEOUT_MS,
            // Keep the capture tool in the model's direct tool list.
            codemode: false,
          },
        }
      : {}),
  };
  let config: Record<string, unknown> = {
    autoupdate: false,
    snapshot: false,
    ...(replayReview ? { shell: REPLAY_SANDBOX_SHELL_PATH } : {}),
    permission: {
      ...CONTROL_PLANE_SANDBOX_PERMISSION,
      ...runtimeConfig?.permission,
      ...NATIVE_WAKEUP_DENIALS,
      ...(replayReview ? { [EVAL_REVIEW_TOOL_PERMISSION_KEY]: 'allow' } : {}),
    },
    provider: {
      kilo: {
        options: {
          apiKey: kilo.token,
          kilocodeToken: kilo.token,
          ...(kilo.organizationId ? { kilocodeOrganizationId: kilo.organizationId } : {}),
          baseURL: kilo.targets.providerBaseUrl,
        },
        ...(modelLimitEntries ? { models: modelLimitEntries } : {}),
      },
    },
    ...(mcp !== undefined || runtimeConfig?.cloudAgentMcp !== undefined || replayReview
      ? { mcp: mcpServers }
      : {}),
  };
  if (runtimeConfig?.githubReviewTarget) {
    config = applyGitHubReviewPublishConfig(config, GITHUB_REVIEW_MCP_BINARY);
  }
  const configContent = JSON.stringify(config);
  if (Buffer.byteLength(configContent, 'utf8') > MAX_KILO_CONFIG_BYTES) {
    throw new WorktreeKiloRuntimeError('protocol_error', 'Kilo configuration is too large', false);
  }

  return {
    ...env,
    ...fixedHomeEnvironment(directory, home),
    ...(runtimeConfig?.webSearchDisabled ? { [CLOUD_WEB_SEARCH_DISABLED_ENV]: '1' } : {}),
    ...(runtimeConfig?.webSearchProvider
      ? { [CLOUD_WEB_SEARCH_PROVIDER_ENV]: runtimeConfig.webSearchProvider }
      : {}),
    ...(runtimeConfig?.githubReviewTarget
      ? {
          [GITHUB_REVIEW_TARGET_ENV]: serializeGitHubReviewTarget(runtimeConfig.githubReviewTarget),
        }
      : {}),
    KILO_DISABLE_AUTOUPDATE: 'true',
    // Backstop for a layout change or a non-symlinked gh-stack install: the
    // agent's terminals are real TTYs, so `gh` and gh-stack would otherwise run
    // their update checks and call the GitHub API with the session token.
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
    GH_STACK_NO_UPDATE_NOTIFIER: '1',
    KILO_DISABLE_CODEBASE_INDEXING: 'vscode-no-workspace',
    KILO_EXPERIMENTAL_BACKGROUND_SUBAGENTS: 'false',
    KILO_DEBUG_SESSION_INGEST: '1',
    ...kiloServerEnvForOrigin(runtimeConfig?.createdOnPlatform),
    KILOCODE_TOKEN: kilo.token,
    ...(kilo.organizationId ? { KILOCODE_ORGANIZATION_ID: kilo.organizationId } : {}),
    KILO_AUTH_CONTENT: JSON.stringify({ kilo: { type: 'api', key: kilo.token } }),
    KILOCODE_BACKEND_BASE_URL: kilo.targets.backendBaseUrl,
    KILO_API_URL: kilo.targets.backendBaseUrl,
    KILO_OPENROUTER_BASE: kilo.targets.providerBaseUrl,
    KILO_SESSION_INGEST_URL: kilo.targets.sessionIngestBaseUrl,
    KILO_CONFIG_CONTENT: configContent,
    OPENCODE_CONFIG_CONTENT: configContent,
    // Replay sessions run bash only through the wrapper-owned launcher, which
    // enforces the workspace boundary and scrubs credentials. The wrapper also
    // verifies this launcher before starting the runtime; it never falls back
    // to an unrestricted shell.
    ...(replayReview
      ? {
          [REPLAY_SANDBOX_WORKSPACE_ENV]: directory,
          [REPLAY_SANDBOX_SHELL_ENV]: REPLAY_SANDBOX_SHELL_PATH,
          SHELL: REPLAY_SANDBOX_SHELL_PATH,
        }
      : {}),
    // Every process in the sandbox authenticates git through the platform's
    // read-only helper: the wrapper's own clone/fetch, the Kilo CLI and the
    // workspace terminal. The credential itself lives in the per-session record,
    // never in `origin`. Pinned last so profile values cannot displace it.
    ...buildSystemGitConfigEnv(runtimeConfig?.gitSigning),
    GIT_TERMINAL_PROMPT: '0',
  };
}
