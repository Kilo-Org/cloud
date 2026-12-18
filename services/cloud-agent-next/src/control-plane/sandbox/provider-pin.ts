import { z } from 'zod';
import { awsStackProxyGrantSchema } from '@kilocode/worker-utils/aws-stack-proxy';
import { egressPolicySchema, type EgressMode } from '@kilocode/worker-utils/egress-allowlist';
import {
  egressRequestSupported,
  type EgressRequest,
} from '@kilocode/worker-utils/sandbox-provider-capabilities';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import type { ByocSource } from '../../byoc/owner.js';
import type { SandboxBillingInput } from '../../container-usage-context.js';
import type { NetworkSecretGrant } from '../../network-secrets/grants.js';
import {
  getWorktreeCredentialContainment,
  type CredentialContainmentRequirements,
} from '../../sandbox-control/credential-containment.js';
import {
  buildNativeEgressAllowlist,
  nativeEgressAllowlistSchema,
} from '../../sandbox-control/egress-policy.js';
import { STANDARD_GIT_DOMAINS } from '../../shared/standard-git-domains.js';
import { parseReplaySnapshotUrl } from '../../shared/replay-snapshot.js';
import {
  ProviderCreationError,
  type SandboxProviderConfiguration,
} from '../../sandbox-control/provider.js';
import { ProviderLifecycleError } from '../../sandbox-control/provider-failure.js';
import { sandboxKindMatchesKey, type SandboxKind } from '../../sandbox-placement.js';
import { PROVIDER_DESCRIPTORS } from '../../shared/sandbox-provider.js';
import { agentSandboxProviderSchema, type AgentSandboxProvider, type Env } from '../../types.js';
import { readProviderPinJson } from './allocation-store.js';
import type { StoredProviderPin } from './provider-adapters.js';

/**
 * The provider pin: which provider, allocation name, billing and egress policy this Sandbox DO
 * launches with. It is chosen once per allocation and stored on the allocation row, so a stored
 * pin is checked again on read, the same way a requested one is.
 */
type ProviderPinDatabase = ReturnType<typeof drizzle>;
type PinContext = { sandboxId: string; env: Env };

export type EnsureAllocationInput = {
  byoc?: ByocSource;
  provider?: AgentSandboxProvider;
  allocationName?: string;
  configuration?: SandboxProviderConfiguration;
  billing?: SandboxBillingInput;
  containment?: CredentialContainmentRequirements;
  sandboxKind?: SandboxKind;
  egressMode?: EgressMode;
  egressAllowlist?: string[];
  egressAudit?: boolean;
  includeStandardGitDomains?: boolean;
};

export type LegacyCutover = {
  provider: AgentSandboxProvider;
  providerRef: string | null;
  allocationName: string | null;
  configuration: SandboxProviderConfiguration | null;
  billing: SandboxBillingInput | null;
};

export function pinFromInput(
  { sandboxId, env }: PinContext,
  input: EnsureAllocationInput,
  repositoryUrl?: string,
  networkSecrets: readonly NetworkSecretGrant[] = [],
  cloudAgentMcp?: boolean
): StoredProviderPin {
  const policy = egressPolicySchema.safeParse(input);
  if (!policy.success) throw new ProviderCreationError('invalid_configuration');
  if (!sandboxKindMatchesKey(sandboxId, input.sandboxKind)) {
    throw new Error('Sandbox selection kind does not match the sandbox key');
  }
  const replay = input.includeStandardGitDomains === false;
  if (
    replay &&
    (policy.data.egressMode !== 'allowlist' ||
      policy.data.egressAudit !== true ||
      parseReplaySnapshotUrl(repositoryUrl, env.CODE_REVIEW_EVAL_SNAPSHOT_ORIGIN) === null)
  ) {
    throw new ProviderCreationError('invalid_configuration');
  }
  // `ensureAllocation` forwards its input unparsed, so an unknown id must
  // fail as a creation error rather than a descriptor lookup `TypeError`.
  const parsedProvider = agentSandboxProviderSchema.safeParse(
    input.provider ?? 'cloudflare-containers'
  );
  if (!parsedProvider.success) throw new ProviderCreationError('invalid_configuration');
  const provider = parsedProvider.data;
  if (
    !egressRequestAllowed(
      sandboxId,
      provider,
      input.sandboxKind,
      policy.data,
      input.includeStandardGitDomains
    )
  ) {
    throw new ProviderCreationError('invalid_configuration');
  }
  const { requiresCustomerCredential } = PROVIDER_DESCRIPTORS[provider];
  if (input.byoc && !requiresCustomerCredential)
    throw new Error('This provider does not accept customer credentials');
  if (requiresCustomerCredential && !input.byoc)
    throw new ProviderLifecycleError('byoc_credential_missing');
  return {
    provider,
    allocationName: input.allocationName ?? sandboxId,
    configuration: input.configuration ?? { provider },
    billing: input.byoc ? null : (input.billing ?? null),
    containment: getWorktreeCredentialContainment(),
    ...(input.sandboxKind ? { sandboxKind: input.sandboxKind } : {}),
    ...(policy.data.egressMode !== 'allowlist'
      ? {}
      : {
          egressAllowlist: replay
            ? buildNativeEgressAllowlist({
                allowlist: [],
                env,
                repositoryUrl,
                includeStandardGitDomains: false,
              })
            : buildNativeEgressAllowlist({
                allowlist: policy.data.egressAllowlist ?? [],
                networkSecretHosts: networkSecrets.flatMap(secret => secret.allowedHosts),
                env: env,
                repositoryUrl,
                cloudAgentMcp,
                ...(input.includeStandardGitDomains === undefined
                  ? {}
                  : { includeStandardGitDomains: input.includeStandardGitDomains }),
              }),
        }),
    ...(input.byoc ? { byoc: input.byoc } : {}),
    ...(policy.data.egressAudit === true ? { egressAudit: true } : {}),
    ...(input.includeStandardGitDomains === false ? { includeStandardGitDomains: false } : {}),
    // Only an EC2 stack proxy needs the list: it terminates TLS for these hosts in open mode too.
    ...(provider === 'aws-ec2' && networkSecrets.length > 0
      ? {
          networkSecretHosts: [
            ...new Set(networkSecrets.flatMap(secret => secret.allowedHosts)),
          ].sort(),
        }
      : {}),
  };
}
export async function readProviderPin(
  db: ProviderPinDatabase,
  sandboxId: string
): Promise<StoredProviderPin | null> {
  const raw = await readProviderPinJson(db);
  if (typeof raw !== 'string') return null;
  let pin: StoredProviderPin;
  try {
    pin = JSON.parse(raw) as StoredProviderPin;
  } catch {
    return null;
  }
  if (
    !z.boolean().optional().safeParse(pin.egressAudit).success ||
    !z.boolean().optional().safeParse(pin.includeStandardGitDomains).success
  ) {
    throw new ProviderCreationError('invalid_configuration');
  }
  if (pin.egressAllowlist !== undefined) {
    pin.egressAllowlist = nativeEgressAllowlistSchema.parse(pin.egressAllowlist);
  }
  if (
    pin.includeStandardGitDomains === false &&
    (pin.egressAllowlist === undefined ||
      pin.egressAudit !== true ||
      pin.egressAllowlist.some(host => (STANDARD_GIT_DOMAINS as readonly string[]).includes(host)))
  ) {
    throw new ProviderCreationError('invalid_configuration');
  }
  pin.networkSecretHosts = awsStackProxyGrantSchema.shape.networkSecretHosts.parse(
    pin.networkSecretHosts
  );
  const request: EgressRequest = {
    egressMode: pin.egressAllowlist === undefined ? undefined : 'allowlist',
    egressAudit: pin.egressAudit,
  };
  if (
    !egressRequestAllowed(
      sandboxId,
      pin.provider,
      pin.sandboxKind,
      request,
      pin.includeStandardGitDomains
    )
  ) {
    throw new ProviderCreationError('invalid_configuration');
  }
  return pin;
}
export function cutoverPin(sandboxId: string, cutover: LegacyCutover): StoredProviderPin {
  return {
    provider: cutover.provider,
    allocationName: cutover.allocationName ?? sandboxId,
    configuration: cutover.configuration ?? { provider: cutover.provider },
    billing: cutover.billing,
    containment: null,
  };
}
export function defaultPin(sandboxId: string, provider: AgentSandboxProvider): StoredProviderPin {
  return {
    provider,
    allocationName: sandboxId,
    configuration: { provider },
    billing: null,
    containment: null,
  };
}
/** An egress request needs a provider that enforces it and an isolated sandbox. */
function egressRequestAllowed(
  sandboxId: string,
  provider: AgentSandboxProvider,
  sandboxKind: SandboxKind | undefined,
  request: EgressRequest,
  includeStandardGitDomains?: boolean
): boolean {
  if (includeStandardGitDomains === false) {
    if (request.egressMode !== 'allowlist' || request.egressAudit !== true) return false;
    if (sandboxKind !== 'code-review') return false;
  }
  if (request.egressMode !== 'allowlist' && request.egressAudit !== true) return true;
  const isolatedKind =
    sandboxKind === undefined
      ? sandboxId.startsWith('ses-')
      : sandboxKind === 'isolated' ||
        (sandboxKind === 'code-review' && includeStandardGitDomains === false);
  return egressRequestSupported(provider, request) && isolatedKind;
}
