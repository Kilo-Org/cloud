'use client';

import { useEffect, useRef } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { Sidebar, useSidebar } from '@/components/ui/sidebar';
import { useUrlOrganizationId } from '@/hooks/useUrlOrganizationId';
import { useUser } from '@/hooks/useUser';
import { useTRPC } from '@/lib/trpc/utils';
import PersonalAppSidebar from './PersonalAppSidebar';
import OrganizationAppSidebar from './OrganizationAppSidebar';
import { isSidebarFooterRoute } from './sidebar-footer-routes';

const UUID = '[0-9a-f-]{36}';

function isKiloClawNewPath(pathname: string): boolean {
  return pathname === '/claw/new' || new RegExp(`^/organizations/${UUID}/claw/new$`).test(pathname);
}

function isOrganizationSetupStep(pathname: string, step: string | null): boolean {
  return new RegExp(`^/organizations/${UUID}/welcome$`).test(pathname) && step !== 'complete';
}

type AppSidebarProps = React.ComponentProps<typeof Sidebar> & {
  kfactoryAvailable?: boolean;
  initialOrganizationId?: string | null;
};

function resolveOrganizationId(
  urlOrganizationId: string | null | undefined,
  pathname: string | null | undefined,
  initialOrganizationId: string | null | undefined
): string | null {
  if (urlOrganizationId) return urlOrganizationId;
  // During a notFound() boundary render usePathname() can report null or
  // /_not-found instead of the requested organization path, so fall back to
  // the organization ID resolved from the server's x-pathname header.
  if (!pathname || pathname === '/_not-found') return initialOrganizationId ?? null;
  return null;
}

export default function AppSidebar({
  kfactoryAvailable = false,
  initialOrganizationId = null,
  ...props
}: AppSidebarProps) {
  const trpc = useTRPC();
  const urlOrganizationId = useUrlOrganizationId();
  const { data: user } = useUser();
  const rawPathname = usePathname();
  const pathname = rawPathname ?? '';
  const currentOrgId = resolveOrganizationId(urlOrganizationId, rawPathname, initialOrganizationId);
  const searchParams = useSearchParams();
  const setupStep = searchParams.get('step');
  const { open, setOpenMobile, setOpenTransient } = useSidebar();
  const personalAccountDisabled = Boolean(user?.personal_account_disabled);
  // Routes we still link to for these users via the footer user menu. On these we
  // keep them in their org sidebar instead of switching to the personal one; other
  // personal routes are not linked but remain accessible with the personal sidebar
  // if reached directly.
  const isFooterMenuRoute = isSidebarFooterRoute(pathname);
  const useOrgSidebarForFooterRoute = personalAccountDisabled && !currentOrgId && isFooterMenuRoute;
  const { data: organizations, isPending: isOrganizationsPending } = useQuery(
    trpc.organizations.list.queryOptions(undefined, {
      enabled: useOrgSidebarForFooterRoute,
      trpc: { context: { skipBatch: true } },
    })
  );
  // organizations.list already returns memberships in defaultOrganizationOrderBy
  // order, so the first entry is the canonical default used by redirects too.
  const defaultOrganizationId = organizations?.[0]?.organizationId ?? null;
  const previousSidebarOpen = useRef<boolean | null>(null);
  const currentSidebarOpen = useRef(open);
  const sidebarActions = useRef({ setOpenMobile, setOpenTransient });

  useEffect(() => {
    currentSidebarOpen.current = open;
  }, [open]);

  useEffect(() => {
    sidebarActions.current = { setOpenMobile, setOpenTransient };
  }, [setOpenMobile, setOpenTransient]);

  useEffect(() => {
    if (isKiloClawNewPath(pathname) || isOrganizationSetupStep(pathname, setupStep)) {
      if (previousSidebarOpen.current === null) {
        previousSidebarOpen.current = currentSidebarOpen.current;
      }
      sidebarActions.current.setOpenTransient(false);
      sidebarActions.current.setOpenMobile(false);
      return;
    }

    if (previousSidebarOpen.current !== null) {
      sidebarActions.current.setOpenTransient(previousSidebarOpen.current);
      previousSidebarOpen.current = null;
    }
  }, [pathname, setupStep]);

  // Render organization sidebar if viewing an organization
  if (currentOrgId) {
    return (
      <OrganizationAppSidebar
        organizationId={currentOrgId}
        kfactoryAvailable={kfactoryAvailable}
        {...props}
      />
    );
  }

  // On routes we link to from the footer user menu, keep users with a disabled
  // personal account in their default organization's sidebar rather than the
  // personal one. Any other personal route falls through to the personal sidebar.
  if (useOrgSidebarForFooterRoute) {
    if (defaultOrganizationId) {
      return (
        <OrganizationAppSidebar
          organizationId={defaultOrganizationId}
          kfactoryAvailable={kfactoryAvailable}
          {...props}
        />
      );
    }
    // Avoid flashing the personal sidebar while resolving their default org.
    // Only fall through for the rare case of a user with a disabled personal
    // account who belongs to no organizations.
    if (isOrganizationsPending) {
      return <Sidebar {...props} />;
    }
  }

  // Otherwise render personal sidebar
  return <PersonalAppSidebar kfactoryAvailable={kfactoryAvailable} {...props} />;
}
