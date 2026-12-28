import { readSearchParam } from './guards';
import { APP_SHELL_PLATFORM_LABELS, type AppShellPlatform } from './shell-paths';

export type AppShellIntegrationOutcome = {
  kind: 'success' | 'failure';
  title: string;
  description: string;
};

type ResolveAppShellIntegrationOutcomeInput = {
  platform: AppShellPlatform;
  search: Record<string, string | string[] | undefined>;
  organizationName?: string;
};

/**
 * Maps an integration OAuth callback's `success`/`error` query parameters to
 * the shell outcome view. A defined `success` wins over `error`; an empty
 * `error` alone produces no outcome so the integration details still render.
 */
export function resolveAppShellIntegrationOutcome({
  platform,
  search,
  organizationName,
}: ResolveAppShellIntegrationOutcomeInput): AppShellIntegrationOutcome | null {
  const success = readSearchParam(search, 'success') !== undefined;
  const error = readSearchParam(search, 'error');
  if (!success && !error) return null;

  const label = APP_SHELL_PLATFORM_LABELS[platform];
  if (success) {
    return {
      kind: 'success',
      title: `${label} connected`,
      description: organizationName
        ? `${organizationName} can now use this ${label} connection.`
        : `Kilo can now use your ${label} connection.`,
    };
  }

  return {
    kind: 'failure',
    title: `${label} not connected`,
    description: `The ${label} connection did not complete. Close this window and try again from the Kilo App.`,
  };
}
