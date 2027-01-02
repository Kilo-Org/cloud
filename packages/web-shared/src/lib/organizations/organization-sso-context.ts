import {
  personalUtsBearerSsoContext,
  type InteractiveOrganizationSsoContext,
} from './organization-sso-policy';

export type NonInteractiveCredentialInput = {
  user: { is_bot?: boolean };
  credential?: string;
  botId?: string;
  cloudAgentAuthority?: unknown;
  cloudAgentRuntimeProxied?: boolean;
  delegatedWorkload?: boolean;
  internalApiUse?: boolean;
};

/**
 * Explicit verified non-interactive provenance that keeps a credential's grant-based admission
 * instead of enforcing an organization's live SSO policy. A derived `credential:
 * 'delegated_workload'` is not included: it can come from user-mintable legacy token metadata, so
 * only verified fields prove the workload provenance.
 */
export function isExemptNonInteractiveCredential(input: NonInteractiveCredentialInput): boolean {
  return (
    input.user.is_bot === true ||
    input.botId !== undefined ||
    input.cloudAgentAuthority !== undefined ||
    input.cloudAgentRuntimeProxied === true ||
    input.delegatedWorkload === true ||
    input.internalApiUse === true ||
    input.credential === 'service_assertion'
  );
}

/**
 * Non-UTS credentials that lack verified browser-session SSO provenance still
 * answer to an organization's live SSO policy. A legacy credential or a cookie
 * session without `webSessionId` carries no verified provenance, so supplying an
 * empty `browserSso` makes it fail closed instead of letting `assertOrganizationSso`
 * skip the policy read. UTS credentials keep their existing provenance rules.
 */
export function failClosedOrganizationSsoContext<T extends InteractiveOrganizationSsoContext>(
  ctx: T
): T {
  if (ctx.userBearerFamily === 'uts') return personalUtsBearerSsoContext(ctx);
  if (ctx.browserSso !== undefined) return ctx;
  return { ...ctx, browserSso: {} };
}
