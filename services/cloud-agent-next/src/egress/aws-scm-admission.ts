import type { ScopedScmGrant } from '../scm-broker/scoped-admission.js';
import type { AuthorizationClass } from '../scm-broker/authorization.js';
import {
  controlPlaneScmForwardAdmissionSchema,
  type ControlPlaneScmForwardAdmission,
  type ControlPlaneScmForwardAdmissionResult,
} from '../shared/control-plane-protocol.js';
import { isAllowedEgressUrl } from '@kilocode/worker-utils/egress-allowlist';
import { buildEgressAuditRequest } from '@kilocode/worker-utils/egress-audit';
import type { Env } from '../types.js';
import { persistAwsEgressAudit } from './aws-egress-audit.js';
import { STANDARD_SCM_HOSTS } from '@kilocode/worker-utils/scm-capability-contract';
import {
  admitScopedScmRequest,
  type ScopedScmAdmissionDependencies,
} from '../scm-broker/scoped-admission.js';
import type {
  AwsEgressIdentity,
  AwsEgressProof,
  AwsScopedEgressContext,
} from './aws-egress-identity.js';
import {
  AwsEgressAdmissionError as AdmissionFailure,
  awsEgressFailure,
} from './aws-egress-error.js';

export type AwsScmAdmission = Omit<ControlPlaneScmForwardAdmission, 'oidcToken'>;
const scmAdmissionSchema = controlPlaneScmForwardAdmissionSchema.omit({ oidcToken: true });

/**
 * Public release downloads (gh, glab, bun) carry no Authorization or Private-Token header
 * and use read-only methods, so they need no repository grant. The stack proxy still
 * preserves other end-to-end headers such as Cookie. Requests with Authorization,
 * Private-Token, or write methods still require a grant whose host matches the target.
 */
export function allowPublicScmDownload(request: {
  url: URL;
  method: string;
  authorizationClass: AuthorizationClass;
}): boolean {
  return (
    request.authorizationClass === 'none' &&
    (request.method === 'GET' || request.method === 'HEAD') &&
    STANDARD_SCM_HOSTS.includes(request.url.hostname)
  );
}

export async function admitAwsScm<G extends ScopedScmGrant, C extends AwsScopedEgressContext<G>>(
  deps: Pick<ScopedScmAdmissionDependencies<G, C>, 'resolve' | 'persist' | 'memberIds'> & {
    env: Env;
    identity: AwsEgressIdentity<G, C>;
  },
  proof: AwsEgressProof,
  request: AwsScmAdmission
): Promise<ControlPlaneScmForwardAdmissionResult> {
  try {
    const parsed = scmAdmissionSchema.safeParse(request);
    if (!parsed.success) return { ok: false, status: 403, code: 'invalid_request' };
    const target = new URL(parsed.data.target.url);
    if (
      target.port ||
      target.username ||
      target.password ||
      target.hash ||
      target.protocol !== 'https:' ||
      !isAllowedEgressUrl(target, STANDARD_SCM_HOSTS)
    )
      throw new AdmissionFailure(403, 'target_denied');
    let authenticated: Awaited<ReturnType<typeof deps.identity.authenticate>> | undefined;
    const admission = await admitScopedScmRequest<
      G,
      C & { organizationId: string | undefined; identityBinding: string }
    >(parsed.data, {
      serial: deps.identity.serial,
      readContext: deps.identity.readContext,
      resolve: deps.resolve,
      persist: deps.persist,
      memberIds: deps.memberIds,
      allowUnmanagedTarget: allowPublicScmDownload,
      now: deps.identity.now,
      async authenticate(context) {
        const identity = await deps.identity.authenticate(context, proof);
        authenticated = identity;
        return { ok: true, isCurrent: () => identity.expiresAt > deps.identity.now() };
      },
    });
    if (!authenticated) {
      if (admission.ok) throw new AdmissionFailure(403, 'invalid_identity');
      // The broker can reject malformed credentials before it calls authenticate.
      const context = await deps.identity.serial(deps.identity.readContext);
      if (!context.audit) return admission;
      authenticated = await deps.identity.authenticate(context, proof);
    }
    const identity = authenticated;
    const { result, audit } = await deps.identity.withCurrent(identity, context => {
      const allowed =
        admission.ok &&
        (context.allowlist === undefined || isAllowedEgressUrl(target, context.allowlist));
      const result: ControlPlaneScmForwardAdmissionResult =
        admission.ok && !allowed
          ? { ok: false, status: 403, code: 'destination_denied' }
          : admission;
      const allocationRef = context.allocation.providerRef;
      const audit =
        context.audit && allocationRef !== null
          ? {
              sandboxId: context.sandboxId,
              row: buildEgressAuditRequest({
                requestId: crypto.randomUUID(),
                allocationRef,
                timestamp: new Date(deps.identity.now()).toISOString(),
                method: parsed.data.target.method,
                url: target,
                decision: result.ok ? 'allowed' : 'denied',
              }),
            }
          : undefined;
      return { result, audit };
    });
    if (audit) {
      try {
        await persistAwsEgressAudit(deps.env, audit.sandboxId, audit.row);
      } catch (error) {
        if (result.ok) throw error;
      }
      await deps.identity.withCurrent(identity, () => undefined);
    }
    return result;
  } catch (error) {
    return { ok: false, ...awsEgressFailure(error) };
  }
}
