import { z } from 'zod';
import type { EgressMode } from '@kilocode/worker-utils/egress-allowlist';
import {
  getSandboxAllocationProvider,
  normalizeSandboxAllocation,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import { egressRequestSupported } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import {
  classifySandboxId,
  hashToSandboxId,
  isPlacedSandboxKey,
  RETIRED_SHARED_SANDBOX_MESSAGE,
  selectDefaultSandboxProvider,
  type SandboxIdClass,
  type SandboxSelectionEnv,
} from './sandbox-id.js';
import type { AgentSandboxProvider, SandboxId } from './types.js';

/**
 * What a control-plane sandbox with a neutral `sbx-` key is. The key carries no
 * routing meaning, so session metadata stores the kind and every routing rule
 * reads it from there. Legacy prefixed keys store no kind and keep routing by
 * prefix.
 *
 * A sandbox belongs to one standalone session without a workspace, or to one
 * workspace containing multiple sessions. Independent owners never share it.
 * `shared` is legacy decode only, not a topology new features must support
 * ({@link PlacedSandboxKind}).
 */
export const sandboxKindSchema = z.enum(['isolated', 'isolated-standard', 'code-review', 'shared']);

export type SandboxKind = z.infer<typeof sandboxKindSchema>;

/** The kinds a new session can be placed on. */
export type PlacedSandboxKind = Exclude<SandboxKind, 'shared'>;

/**
 * The legacy key class each kind stands in for, so class-based rules (billing
 * pools, workspace layout) keep one table for both key formats.
 */
const KIND_SANDBOX_ID_CLASS: Record<SandboxKind, SandboxIdClass> = {
  isolated: 'isolated-small',
  'isolated-standard': 'isolated-standard',
  'code-review': 'code-review',
  shared: 'shared',
};

export type ControlPlaneSandboxDecision = {
  sandboxId: SandboxId;
  provider: AgentSandboxProvider;
  sandboxKind: PlacedSandboxKind;
};

/** Fresh standalone sessions and workspace anchors get exclusive placement; workspace siblings reuse it. */
export async function selectControlPlaneSandbox(input: {
  env: SandboxSelectionEnv;
  sessionId: string;
  userId: string;
  orgId?: string;
  codeReview: boolean;
  sandboxAllocation?: SandboxAllocation;
  /** The caller's normalized choice; the resolved default never changes the kind. */
  requestedAllocation?: SandboxAllocation;
}): Promise<ControlPlaneSandboxDecision> {
  const requestedAllocation =
    input.requestedAllocation !== undefined
      ? normalizeSandboxAllocation(input.requestedAllocation)
      : input.codeReview
        ? undefined
        : input.sandboxAllocation;
  const sandboxKind = controlPlaneSandboxKind({
    codeReview: input.codeReview,
    ...(requestedAllocation !== undefined ? { sandboxAllocation: requestedAllocation } : {}),
  });
  const provider =
    input.sandboxAllocation !== undefined
      ? getSandboxAllocationProvider(input.sandboxAllocation)
      : input.codeReview
        ? 'cloudflare-containers'
        : selectDefaultSandboxProvider({
            env: input.env,
            orgId: input.orgId,
            userId: input.userId,
            isolated: sandboxKind === 'isolated',
          });
  return {
    sandboxId: await hashToSandboxId(`control-isolated-v1:${input.sessionId}`, 'sbx'),
    provider,
    sandboxKind,
  };
}

function controlPlaneSandboxKind(input: {
  codeReview: boolean;
  sandboxAllocation?: SandboxAllocation;
}): PlacedSandboxKind {
  const allocation = input.sandboxAllocation;
  if (allocation !== undefined) {
    if (allocation === 'cloudflare-shared') {
      throw new Error(RETIRED_SHARED_SANDBOX_MESSAGE);
    }
    // A code review on a chosen allocation is a normal placed sandbox. Its
    // review attribution lives in session metadata, not in the sandbox kind, so
    // its billing class is the allocation's own class. Without a choice the
    // dedicated `code-review` kind still applies.
    return allocation === 'isolated-standard' ? 'isolated-standard' : 'isolated';
  }
  return input.codeReview ? 'code-review' : 'isolated';
}

/** A placed key requires a stored kind; a legacy key has none. */
export function sandboxKindMatchesKey(
  sandboxId: string,
  sandboxKind: SandboxKind | undefined
): boolean {
  return isPlacedSandboxKey(sandboxId) === (sandboxKind !== undefined);
}

/**
 * Whether a placement is isolated: a stored kind must be exactly `isolated`,
 * while a legacy key with no kind is isolated only with the `ses-` prefix.
 */
export function isIsolatedSandboxPlacement(input: {
  sandboxId?: string;
  sandboxKind?: SandboxKind;
}): boolean {
  return input.sandboxKind !== undefined
    ? input.sandboxKind === 'isolated'
    : input.sandboxId?.startsWith('ses-') === true;
}

/**
 * The one eligibility rule for an egress allowlist or audit: the provider must
 * enforce the request, the placement must be isolated, and no shared sandbox
 * route may be present. A request without an egress policy is always eligible.
 * A key-agnostic selection is validated before its sandbox key is known, so it
 * may omit the kind and is checked against the key later.
 */
export function isEgressEligibleSandbox(input: {
  provider?: AgentSandboxProvider;
  egressMode?: EgressMode;
  egressAudit?: boolean;
  sandboxId?: string;
  sandboxKind?: SandboxKind;
  sandboxRoute?: unknown;
  keyAgnostic?: boolean;
  includeStandardGitDomains?: boolean;
}): boolean {
  if (input.egressMode !== 'allowlist' && input.egressAudit !== true) return true;
  if (input.provider === undefined || !egressRequestSupported(input.provider, input)) return false;
  if (input.sandboxRoute !== undefined) return false;
  const replayCodeReview =
    input.sandboxKind === 'code-review' && input.includeStandardGitDomains === false;
  return input.keyAgnostic
    ? input.sandboxKind === undefined || input.sandboxKind === 'isolated' || replayCodeReview
    : isIsolatedSandboxPlacement(input) || replayCodeReview;
}

/** The sandbox class from the stored kind, or from a legacy key's prefix. */
export function resolveSandboxIdClass(input: {
  sandboxId: string;
  sandboxKind?: SandboxKind;
}): SandboxIdClass {
  if (!sandboxKindMatchesKey(input.sandboxId, input.sandboxKind)) {
    throw new Error('Sandbox key and kind do not match');
  }
  return input.sandboxKind === undefined
    ? classifySandboxId(input.sandboxId)
    : KIND_SANDBOX_ID_CLASS[input.sandboxKind];
}
