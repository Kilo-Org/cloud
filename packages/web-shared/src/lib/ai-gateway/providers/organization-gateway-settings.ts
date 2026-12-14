import type { OrganizationDataRegion, OrganizationSettings } from '@kilocode/db/schema-types';
import type { OrganizationPlan } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { BYOKResult, Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { isDelegatedBillingProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import { getDomain } from 'tldts';

export type ManagedGatewayId = 'openrouter';

/**
 * The organization's advanced gateway policies, as they apply to requests Kilo pays for. A user's
 * own BYOK key (a provider key, or an OpenRouter or Vercel AI Gateway key) is exempt from both, as
 * are a linked ChatGPT subscription or Claude billing connection, and autocomplete (FIM)
 * completions, which go straight to their providers without this policy.
 *
 * Organization model lists leave out the models they refuse; see `packages/web-shared/AGENTS.md`.
 */
export type OrganizationGatewaySettings = {
  /**
   * OpenRouter may not serve a request Kilo pays for. Set when the organization disabled it, and
   * whenever an inference region is set, since OpenRouter cannot pin a region.
   */
  openRouterDisabled: boolean;
  /**
   * Requests Kilo pays for run only through Kilo's Vercel AI Gateway account, pinned to this
   * region. Every other provider is refused for them.
   */
  dataRegion: OrganizationDataRegion | null;
};

export const NO_ORGANIZATION_GATEWAY_SETTINGS: OrganizationGatewaySettings = {
  openRouterDisabled: false,
  dataRegion: null,
};

/**
 * Personal requests never inherit organization policies. A downgraded organization keeps
 * its stored settings, but they apply only while it is on the enterprise plan.
 */
export function getOrganizationGatewaySettings(organization: {
  id: string | undefined;
  plan: OrganizationPlan | undefined;
  settings: OrganizationSettings | undefined;
}): OrganizationGatewaySettings {
  const { id, plan, settings } = organization;
  if (!id || plan !== 'enterprise' || !settings) {
    return NO_ORGANIZATION_GATEWAY_SETTINGS;
  }
  const dataRegion = settings.data_region ?? null;
  return {
    openRouterDisabled: !!settings.disable_openrouter || dataRegion !== null,
    dataRegion,
  };
}

export function getManagedGatewayFromUrl(url: string): ManagedGatewayId | undefined {
  const hostname = URL.parse(url)?.hostname;
  if (!hostname) return undefined;
  switch (getDomain(hostname, { allowPrivateDomains: false })) {
    case 'openrouter.ai':
      return 'openrouter';
    default:
      return undefined;
  }
}

/** One way to serve a request, as far as the gateway settings are concerned. */
export type GatewayPolicyRoute = {
  provider: Pick<Provider, 'type' | 'apiUrl'>;
  userByok: readonly BYOKResult[] | null;
};

/**
 * Whether the user's own credential pays for the route: a BYOK key, or a linked ChatGPT
 * subscription or Claude billing connection, which usage accounting treats the same way.
 */
function isUserPaidRoute(
  route: Pick<GatewayPolicyRoute, 'userByok'> & { provider: Pick<Provider, 'type'> }
): boolean {
  return (
    (!!route.userByok && route.userByok.length > 0) ||
    isDelegatedBillingProvider(route.provider.type)
  );
}

/**
 * Why the gateway settings refuse a route, or null when it may serve the request. A route the
 * user's own credential pays for is never refused. Otherwise an inference region admits only Kilo's Vercel AI Gateway,
 * and a disabled OpenRouter refuses OpenRouter and any upstream URL on its domain.
 */
export function getGatewaySettingsRefusal(
  settings: OrganizationGatewaySettings,
  route: GatewayPolicyRoute
):
  | { kind: 'inference-region'; region: OrganizationDataRegion }
  | { kind: ManagedGatewayId }
  | null {
  if (isUserPaidRoute(route)) return null;
  if (settings.dataRegion && route.provider.type !== 'vercel') {
    return { kind: 'inference-region', region: settings.dataRegion };
  }
  if (
    settings.openRouterDisabled &&
    (route.provider.type === 'openrouter' ||
      getManagedGatewayFromUrl(route.provider.apiUrl) === 'openrouter')
  ) {
    return { kind: 'openrouter' };
  }
  return null;
}

/** The region to pin the route's inference to: only Kilo's own Vercel AI Gateway route is pinned. */
export function getRouteInferenceRegion(
  settings: OrganizationGatewaySettings,
  route: Pick<GatewayPolicyRoute, 'userByok'> & { provider: Pick<Provider, 'type'> }
): OrganizationDataRegion | null {
  if (isUserPaidRoute(route) || route.provider.type !== 'vercel') return null;
  return settings.dataRegion;
}
