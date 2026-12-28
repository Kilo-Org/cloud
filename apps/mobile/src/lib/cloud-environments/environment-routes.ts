import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { type Href } from 'expo-router';

/** One row of `cloudEnvironments.listAll` for the active personal or organization owner. */
export type CloudEnvironmentSummary =
  inferRouterOutputs<MobileRouter>['cloudEnvironments']['listAll'][number];

/** The configuration counts an environment row summarizes. */
type EnvironmentCountKind = 'plainVars' | 'secrets' | 'commands';

export type EnvironmentCountItem = {
  kind: EnvironmentCountKind;
  count: number;
};

const ENVIRONMENTS_ROOT = '/(app)/(tabs)/(3_profile)/environments';

/** The environments list route for a personal or organization scope. */
export function environmentsListHref(organizationId?: string): Href {
  return (
    organizationId === undefined
      ? ENVIRONMENTS_ROOT
      : `${ENVIRONMENTS_ROOT}?org=${encodeURIComponent(organizationId)}`
  ) as Href;
}

/**
 * The repositories an environment covers. A v1 row names one repository
 * directly; a v2 row carries its repository list, which may be empty or hold
 * several repositories.
 */
export function environmentRepositorySummary(environment: CloudEnvironmentSummary): string {
  if ('repositories' in environment) {
    return environment.repositories.map(repository => repository.repoFullName).join(', ');
  }
  return environment.repoFullName;
}

/** The non-zero configuration counts an environment row shows, in canonical order. */
export function environmentCountItems(
  environment: CloudEnvironmentSummary
): EnvironmentCountItem[] {
  const items: EnvironmentCountItem[] = [
    { kind: 'plainVars', count: environment.plainVarCount },
    { kind: 'secrets', count: environment.secretCount },
    { kind: 'commands', count: environment.commandCount },
  ];
  return items.filter(item => item.count > 0);
}
