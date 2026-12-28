import type { ReactNode } from 'react';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { AppShellPlatform } from '@/lib/app-shell/shell-paths';
import { renderIntegrationDetail } from '@/components/integrations/integration-detail-registry';

type AppShellIntegrationDetailsProps = {
  platform: AppShellPlatform;
  organizationId?: string;
  /** The viewer's organization role; absent for a personal connection. */
  role?: OrganizationRole;
  success: boolean;
  error?: string;
  /** The shell page an install started here returns to. */
  selfPath: string;
};

/**
 * The provider detail the shell renders. It comes from the same shared
 * registry as the full web page, pointed at the shell's own OAuth start route
 * and, inside the shell, without the links that leave it.
 */
export async function AppShellIntegrationDetails({
  platform,
  organizationId,
  role,
  success,
  error,
  selfPath,
}: AppShellIntegrationDetailsProps): Promise<ReactNode> {
  return renderIntegrationDetail({
    surface: 'app-shell',
    platform,
    organizationId,
    role,
    success,
    error,
    selfPath,
  });
}
