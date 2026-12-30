'use client';

import { useQuery } from '@tanstack/react-query';
import { Building2, ChevronDown, User } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { useSidebar } from '@/components/ui/sidebar';
import { useUrlOrganizationId } from '@/hooks/useUrlOrganizationId';
import { useBrowserPathname } from '@/hooks/useBrowserPathname';
import { useUser } from '@/hooks/useUser';
import { useTRPC } from '@/lib/trpc/utils';
import { isSidebarFooterRoute } from './sidebar-footer-routes';
import { resolveOrganizationIdFromPath } from '@/lib/organizations/organization-pathname';

export function MobileWorkspaceIndicator({
  initialOrganizationId = null,
}: {
  initialOrganizationId?: string | null;
}) {
  const trpc = useTRPC();
  const urlOrganizationId = useUrlOrganizationId();
  const pathname = usePathname();
  const browserPathname = useBrowserPathname();
  const currentOrganizationId = resolveOrganizationIdFromPath({
    urlOrganizationId,
    pathname,
    initialOrganizationId,
    browserPathname,
  });
  const { data: user } = useUser();
  const { toggleSidebar } = useSidebar();
  const { data: organizations } = useQuery(
    trpc.organizations.listSidebar.queryOptions(undefined, {
      trpc: {
        context: {
          skipBatch: true,
        },
      },
    })
  );

  if (!organizations || organizations.length === 0) return null;

  const personalAccountDisabled = Boolean(user?.personal_account_disabled);
  // Mirror AppSidebar: on footer routes, users with a disabled personal account
  // stay in their default organization's sidebar even without an org URL segment.
  const defaultOrganizationForFooterRoute =
    personalAccountDisabled && !currentOrganizationId && isSidebarFooterRoute(pathname)
      ? organizations[0]
      : undefined;
  const inheritedChildren = organizations.flatMap(org => org.inheritedChildren ?? []);
  const currentOrg =
    inheritedChildren.find(org => org.organizationId === currentOrganizationId) ??
    organizations.find(org => org.organizationId === currentOrganizationId) ??
    defaultOrganizationForFooterRoute;
  const isOrganizationWorkspace = currentOrganizationId !== null || currentOrg !== undefined;
  const label =
    currentOrg?.organizationName ?? (isOrganizationWorkspace ? 'Organization' : 'Personal');

  return (
    <div className="flex shrink-0 items-center pr-2 md:hidden">
      <button
        type="button"
        onClick={toggleSidebar}
        aria-label={`Switch workspace, current workspace: ${label}`}
        className="type-label text-foreground border-border bg-surface-raised hover:border-border-strong hover:bg-accent focus-visible:ring-ring/50 flex min-h-11 max-w-48 items-center gap-2 rounded-md border px-2.5 py-1.5 transition-colors focus-visible:ring-[3px] focus-visible:outline-none motion-reduce:transition-none"
      >
        <span
          className="border-border bg-background text-muted-foreground flex size-6 shrink-0 items-center justify-center rounded-md border"
          data-workspace-icon={isOrganizationWorkspace ? 'organization' : 'personal'}
          aria-hidden="true"
        >
          {isOrganizationWorkspace ? (
            <Building2 className="size-3.5" aria-hidden="true" />
          ) : (
            <User className="size-3.5" aria-hidden="true" />
          )}
        </span>
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDown className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      </button>
    </div>
  );
}
