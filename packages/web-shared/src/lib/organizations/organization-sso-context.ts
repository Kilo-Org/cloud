import {
  personalUtsBearerSsoContext,
  type InteractiveOrganizationSsoContext,
} from './organization-sso-policy';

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
