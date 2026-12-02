import 'server-only';

import { TRPCError } from '@trpc/server';
import { isAdminStepUpEnabled } from '@kilocode/web-shared/lib/config.server';
import {
  StepUpRequiredError,
  type AdminStepUpDecision,
  type AdminStepUpState,
  type PrivilegedCredentialKind,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import {
  isStaffStepUpEnabled,
  staffRefusalTrpcError,
} from '@kilocode/web-shared/lib/admin/admin-guard';
import { runStepUpGuard, stepUpDecisionCovers } from '@kilocode/web-shared/lib/admin/step-up-guard';
import {
  isOperationStepUpClass,
  stepUpPolicyFor,
} from '@kilocode/web-shared/lib/admin/step-up-policy';
import type {
  SupportActionClass,
  SupportStepUpCredential,
  SupportStepUpPort,
  SupportSurface,
} from '@kilocode/web-shared/lib/admin/support-access';

function refuse(actionClass: SupportActionClass): never {
  const policy = stepUpPolicyFor(actionClass);
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'Step-up must be enabled for this support access change',
    cause: new StepUpRequiredError({
      code: 'MFA_REQUIRED',
      actionClass,
      purpose: policy.purpose,
      maxAgeSeconds: Math.round(policy.maxAgeMs / 1000),
    }),
  });
}

/**
 * The request's credential as a support step-up names it. A UTS browser session carries no staff
 * authority until design 5.12 is built for it, so it is refused by name, as `admitStaff` refuses
 * it, whatever `ADMIN_STEP_UP_ENABLED` says. It is never passed on as another credential.
 */
export function supportStepUpCredential(
  credential: PrivilegedCredentialKind | undefined
): SupportStepUpCredential | undefined {
  if (credential === 'uts_session') throw staffRefusalTrpcError({ kind: 'uts_session' });
  return credential;
}

/**
 * Step-up for support access changes.
 *
 * A support write needs a passkey proof minted for that one write against that
 * one organization, and the guard spends it. That requirement does not depend
 * on `ADMIN_STEP_UP_ENABLED`: with the switch off a support write is refused
 * rather than allowed without a proof.
 *
 * A support read grant only needs a live session proof, exactly like the other
 * session-class actions, and it is skipped while the switch is off.
 *
 * A missing credential is treated as non-session, so bearer or unknown callers
 * are refused rather than silently assumed to have a passkey.
 */
export const supportStepUpPort: SupportStepUpPort = {
  async requireFresh(params) {
    const enabled = isAdminStepUpEnabled();
    if (!enabled && isOperationStepUpClass(params.actionClass)) {
      refuse(params.actionClass);
    }
    if (!enabled) return;

    await runStepUpGuard({
      userId: params.userId,
      credential: params.credential ?? 'human_bearer',
      webSessionId: params.webSessionId ?? null,
      actionClass: params.actionClass,
      target: { kind: 'organization', id: params.organizationId },
      enabled: true,
      route: params.route ?? null,
      method: params.method ?? null,
      surface: params.surface ?? 'trpc',
    });
  },
};

/**
 * Step-up for a use of an already-issued support write grant.
 *
 * With the switch off a support write is still refused.
 */
export async function requireSupportWriteUseStepUp(params: {
  userId: string;
  organizationId: string;
  /** The state the upstream guard left on the context, when one ran. */
  upstreamStepUpState?: AdminStepUpState;
  /**
   * What the upstream guard measured. A fresh state is trusted only when this
   * decision covers this support write against this organization.
   */
  upstreamStepUpDecision?: AdminStepUpDecision;
  /**
   * The request's claim set (`TRPCContext.stepUpClaims`). It is one mutable
   * value per request, which tRPC keeps across the context copies its
   * middleware makes.
   */
  claimStore?: Set<string>;
  /** The operation this request is confirming, as it appears in the set. */
  claimKey?: string;
  credential?: PrivilegedCredentialKind;
  webSessionId?: string | null;
  route?: string | null;
  method?: string | null;
  surface?: SupportSurface;
}): Promise<boolean> {
  if (!isStaffStepUpEnabled(params.credential)) {
    refuse('support_write');
  }
  if (params.claimStore && params.claimKey && params.claimStore.has(params.claimKey)) {
    return false;
  }

  const upstreamCoversUse =
    params.upstreamStepUpState?.status === 'fresh' &&
    stepUpDecisionCovers(params.upstreamStepUpDecision, 'support_write', {
      kind: 'organization',
      id: params.organizationId,
    });

  if (!upstreamCoversUse) {
    await supportStepUpPort.requireFresh({
      userId: params.userId,
      action: 'support_write_use',
      actionClass: 'support_write',
      organizationId: params.organizationId,
      credential: supportStepUpCredential(params.credential),
      webSessionId: params.webSessionId ?? null,
      route: params.route ?? null,
      method: params.method ?? null,
      surface: params.surface ?? 'trpc',
    });
  }

  if (params.claimStore && params.claimKey) params.claimStore.add(params.claimKey);
  return true;
}
