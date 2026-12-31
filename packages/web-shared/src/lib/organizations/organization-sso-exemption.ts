import type { BrowserSsoContext } from '@kilocode/app-shared/organizations/sso-policy';

export type OrganizationSsoExemptionContext = {
  user?: { is_bot?: boolean };
  credential?: string;
  botId?: string;
  cloudAgentAuthority?: unknown;
  cloudAgentRuntimeProxied?: boolean;
  delegatedWorkload?: boolean;
  internalApiUse?: boolean;
};

/**
 * A verified non-interactive credential stays on grant-based admission. Only proven account,
 * credential, or runtime provenance exempts a request: a derived `delegated_workload` credential
 * alone can originate from user-mintable legacy token metadata and is not proof.
 */
export function isVerifiedNonInteractiveSsoExempt(ctx: OrganizationSsoExemptionContext): boolean {
  return (
    ctx.user?.is_bot === true ||
    ctx.botId !== undefined ||
    ctx.cloudAgentAuthority !== undefined ||
    ctx.cloudAgentRuntimeProxied === true ||
    ctx.delegatedWorkload === true ||
    ctx.internalApiUse === true ||
    ctx.credential === 'service_assertion'
  );
}

export type LegacyHumanBearerSsoContext = OrganizationSsoExemptionContext & {
  userBearerFamily?: string;
  browserSso?: BrowserSsoContext;
};

/**
 * Whether a request is a legacy human bearer lacking UTS family, browser session provenance,
 * and verified non-interactive provenance. Such a request must answer to the target
 * organization's live SSO policy.
 */
export function isLegacyHumanBearerForSso(
  ctx: LegacyHumanBearerSsoContext,
  options: { browserSso?: BrowserSsoContext } = {}
): boolean {
  const browserSso = options.browserSso ?? ctx.browserSso;
  return (
    ctx.userBearerFamily !== 'uts' &&
    browserSso === undefined &&
    ctx.credential !== 'session' &&
    ctx.credential !== 'uts_session' &&
    !isVerifiedNonInteractiveSsoExempt(ctx)
  );
}

/**
 * Attaches an unproven browser-SSO context to a legacy human bearer so the live organization
 * SSO policy is enforced. Browser sessions, UTS bearers, and verified non-interactive
 * credentials keep their own provenance and stay unchanged.
 */
export function withLegacyHumanBearerSsoContext<T extends LegacyHumanBearerSsoContext>(
  ctx: T,
  options: { browserSso?: BrowserSsoContext } = {}
): T {
  return isLegacyHumanBearerForSso(ctx, options) ? { ...ctx, browserSso: {} } : ctx;
}
