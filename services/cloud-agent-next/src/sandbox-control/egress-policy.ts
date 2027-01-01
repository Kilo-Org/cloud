import { z } from 'zod';
import { deriveKiloSandboxTargets, type KiloTargetEnv } from '../kilo/kilo-targets.js';
import { ProviderCreationError } from './provider.js';
import { runtimeCredentialProxyFacadeBaseUrl } from '../runtime-credential-proxy.js';
import { CLOUD_AGENT_SESSION_SYNC_ORIGIN } from '@kilocode/worker-utils/cloud-agent-session-sync';
import { egressDomainSchema, type EgressMode } from '@kilocode/worker-utils/egress-allowlist';
import {
  CLOUD_AGENT_MCP_URL_OVERRIDE_KEY,
  INVALID_CLOUD_AGENT_MCP_URL_OVERRIDE,
  resolveCloudAgentMcpUrl,
} from '../cloud-agent-authority.js';
import { logger } from '../logger.js';
import { parseReplaySnapshotUrl } from '../shared/replay-snapshot.js';
import { STANDARD_GIT_DOMAINS } from '../shared/standard-git-domains.js';

/** The canonical effective allowlist of a sandbox, for every provider. */
export const nativeEgressAllowlistSchema = z
  .array(egressDomainSchema)
  .transform(domains => [...new Set(domains)].sort());

export function isolatedRepositoryWorkerOrigin(workerUrl?: string): string | null {
  const url = workerUrl && URL.parse(workerUrl);
  return url &&
    url.protocol === 'https:' &&
    url.pathname === '/' &&
    url.href === `${url.origin}/` &&
    egressDomainSchema.safeParse(url.hostname).data === url.hostname &&
    !url.port
    ? url.origin
    : null;
}

export { isAllowedEgressUrl } from '@kilocode/worker-utils/egress-allowlist';

type AllowlistContext = {
  env: KiloTargetEnv & {
    WORKER_URL?: string;
    CODE_REVIEW_EVAL_SNAPSHOT_ORIGIN?: string;
    CLOUD_AGENT_MCP_URL_OVERRIDE?: string;
    R2_ENDPOINT?: string;
  };
  repositoryUrl?: string;
  repositoryUrls?: readonly string[];
  networkSecretHosts?: readonly string[];
  cloudAgentMcp?: boolean;
  /**
   * Whether the standard forge hosts (`GIT_DOMAINS`) join every allowlist.
   * Defaults to true. Code Review Eval replay passes false so the container
   * reaches only the facade, session sync and its sealed snapshot host.
   */
  includeStandardGitDomains?: boolean;
};

function repositoryTargets(input: AllowlistContext): string[] {
  return [
    ...(input.repositoryUrl === undefined ? [] : [input.repositoryUrl]),
    ...(input.repositoryUrls ?? []),
  ];
}

function cloudAgentMcpUrl(env: AllowlistContext['env']): string {
  const url = resolveCloudAgentMcpUrl(env.CLOUD_AGENT_MCP_URL_OVERRIDE);
  if (url !== null) return url;
  logger
    .withFields({ envKey: CLOUD_AGENT_MCP_URL_OVERRIDE_KEY })
    .error(INVALID_CLOUD_AGENT_MCP_URL_OVERRIDE);
  throw new ProviderCreationError('invalid_configuration');
}

/** Hosts the runtime adds for its own sources: network secrets, and the MCP and R2 endpoints when delegation is on. */
function contextHosts(input: AllowlistContext): string[] {
  return [
    ...(input.networkSecretHosts ?? []),
    ...(input.cloudAgentMcp
      ? [cloudAgentMcpUrl(input.env), input.env.R2_ENDPOINT].flatMap(value => {
          if (!value) return [];
          const url = URL.parse(value);
          if (!url) throw new ProviderCreationError('invalid_configuration');
          return url.protocol === 'https:' && url.port === '' && !url.username && !url.password
            ? [url.hostname]
            : [];
        })
      : []),
  ];
}

function compileAllowlist(
  allowlist: readonly string[],
  targets: string[],
  includeStandardGitDomains = true
): string[] {
  try {
    const urls = targets.map(value => new URL(value));
    if (urls.some(url => url.protocol !== 'https:' || url.port || url.username || url.password))
      throw new ProviderCreationError('invalid_configuration');
    return nativeEgressAllowlistSchema.parse([
      ...allowlist,
      ...(includeStandardGitDomains ? STANDARD_GIT_DOMAINS : []),
      ...urls.map(url => url.hostname),
    ]);
  } catch {
    throw new ProviderCreationError('invalid_configuration');
  }
}

/** The runtime uses only the facade. Upstream model and ingest requests run inside the Worker. */
export function buildNativeEgressAllowlist(
  input: AllowlistContext & {
    allowlist: readonly string[];
    providerRoutingTargets?: readonly string[];
  }
): string[] {
  const facade = input.env.WORKER_URL && runtimeCredentialProxyFacadeBaseUrl(input.env.WORKER_URL);
  if (!facade) throw new ProviderCreationError('invalid_configuration');
  if (input.includeStandardGitDomains === false) {
    // Replay derives the allowlist on the server: caller hosts, profile
    // network secrets, MCP/R2 endpoints and extra repository targets never
    // enter it. The only added host is the validated snapshot source.
    const snapshot = parseReplaySnapshotUrl(
      input.repositoryUrl,
      input.env.CODE_REVIEW_EVAL_SNAPSHOT_ORIGIN
    );
    if (snapshot === null) throw new ProviderCreationError('invalid_configuration');
    return compileAllowlist([], [facade, CLOUD_AGENT_SESSION_SYNC_ORIGIN, snapshot.url], false);
  }
  return compileAllowlist(
    [...input.allowlist, ...contextHosts(input)],
    [
      facade,
      CLOUD_AGENT_SESSION_SYNC_ORIGIN,
      ...(input.providerRoutingTargets ?? []),
      ...repositoryTargets(input),
    ],
    true
  );
}

type EgressPin = {
  egressAllowlist?: readonly string[];
  egressAudit?: boolean;
  isolatedReadOnlyRepository?: string;
};
type EgressRequest = {
  egressMode?: EgressMode;
  egressAllowlist?: string[];
  egressAudit?: boolean;
  includeStandardGitDomains?: boolean;
};

/**
 * Match the deployed baseline only for an immutable active pin. Never rewrite that pin or broaden its access.
 * The pre-facade reconstruction uses the current backend, provider and ingest URLs and the session token.
 * If a deployment changes one of them, an active pre-facade allocation fails prepare with
 * `invalid_configuration`. The next allocation after it stops uses the facade baseline.
 */
export function matchesActiveEgressPolicy(
  input: AllowlistContext & {
    stored: EgressPin | null;
    selected: EgressPin | undefined;
    request: EgressRequest | undefined;
    kiloToken?: string;
  }
): boolean {
  if (input.stored?.isolatedReadOnlyRepository !== input.selected?.isolatedReadOnlyRepository)
    return false;
  if ((input.stored?.egressAudit === true) !== (input.selected?.egressAudit === true)) return false;
  const stored = input.stored?.egressAllowlist;
  if (JSON.stringify(stored) === JSON.stringify(input.selected?.egressAllowlist)) return true;
  if (
    input.includeStandardGitDomains === false ||
    input.request?.includeStandardGitDomains === false
  ) {
    // A replay baseline is the exact server-derived allowlist. Older stored
    // baselines with extra hosts must not be reconstructed or accepted.
    return false;
  }
  if (!stored || !input.selected?.egressAllowlist || input.request?.egressMode !== 'allowlist')
    return false;
  // Prior releases included Worker-side upstream targets. Reconstruct that exact request for comparison only.
  const targets = deriveKiloSandboxTargets(input.env, input.kiloToken ?? '', {
    requireHttps: true,
  });
  if (!targets.success || !input.env.WORKER_URL) return false;
  try {
    const previous = compileAllowlist(
      [...(input.request.egressAllowlist ?? []), ...contextHosts(input)],
      [
        input.env.WORKER_URL,
        CLOUD_AGENT_SESSION_SYNC_ORIGIN,
        ...Object.values(targets.targets),
        ...repositoryTargets(input),
      ],
      true
    );
    return JSON.stringify(previous) === JSON.stringify(stored);
  } catch {
    return false;
  }
}
