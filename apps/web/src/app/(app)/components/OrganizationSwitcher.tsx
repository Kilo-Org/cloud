'use client';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { Badge } from '@/components/ui/badge';
import { useTRPC } from '@/lib/trpc/utils';
import { cn } from '@/lib/utils';
import { AlertCircle, Building2, Check, ChevronDown, User } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { getRoleLabel } from '@/lib/organizations/organization-shared-utils';
import { useUser } from '@/hooks/useUser';
import { Fragment } from 'react';
import {
  partitionWorkspaceOrganizations,
  resolveActiveWorkspaceOrganization,
  type WorkspaceOrganization,
} from './workspace-selection';

type OrganizationSwitcherProps = {
  organizationId?: string | null;
};

export type OrganizationSwitcherOrganization = Omit<WorkspaceOrganization, 'inheritedChildren'> & {
  inheritedChildren?: OrganizationSwitcherChildOrganization[];
};

export type OrganizationSwitcherChildOrganization = Omit<
  OrganizationSwitcherOrganization,
  'inheritedChildren'
>;

type OrganizationSwitcherViewProps = {
  organizationId?: string | null;
  organizations?: OrganizationSwitcherOrganization[];
  isPending?: boolean;
  isError?: boolean;
  showPersonalOption?: boolean;
  onOrganizationSwitch: (organizationId: string | null) => void;
  onRetry?: () => void;
};

const triggerClassName =
  'h-auto min-h-12 w-full justify-between gap-2 rounded-lg border border-border bg-transparent px-3 py-1.5 text-left transition-colors hover:border-border-strong hover:bg-sidebar-accent hover:text-sidebar-accent-foreground motion-reduce:transition-none';

const menuItemClassName =
  'flex min-h-12 cursor-pointer items-center rounded-md border border-transparent px-3 py-1.5 transition-colors hover:border-border hover:bg-accent hover:text-accent-foreground motion-reduce:transition-none';

const selectedMenuItemClassName = 'border-border bg-surface-selected text-foreground';

const switcherTextClassName = 'flex min-w-0 flex-1 flex-col items-start gap-0.5';
const switcherRowClassName = 'flex w-full min-w-0 items-center justify-between gap-2';
const switcherTitleClassName =
  'text-foreground max-w-full truncate text-sm leading-4 font-semibold';
const switcherSubtitleClassName = 'text-muted-foreground max-w-full truncate text-xs leading-4';
const workspaceIconContainerClassName =
  'flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-surface-raised text-muted-foreground';
const workspaceIconGlyphClassName = 'size-4';
const switcherIconClassName = 'text-muted-foreground h-4 w-4 shrink-0';
const selectedIconClassName = 'text-primary h-4 w-4 shrink-0';

export default function OrganizationSwitcher({ organizationId = null }: OrganizationSwitcherProps) {
  const trpc = useTRPC();
  const router = useRouter();
  const { data: user } = useUser();

  // Fetch user organizations
  const {
    data: organizations,
    isPending,
    isError,
    refetch,
  } = useQuery(
    trpc.organizations.listSidebar.queryOptions(undefined, {
      trpc: {
        context: {
          skipBatch: true,
        },
      },
    })
  );

  const handleOrganizationSwitch = (orgId: string | null) => {
    if (orgId) {
      router.push(`/organizations/${orgId}`);
    } else {
      router.push('/profile');
    }
  };

  return (
    <OrganizationSwitcherView
      organizationId={organizationId}
      organizations={organizations}
      isPending={isPending}
      isError={isError}
      showPersonalOption={!user?.personal_account_disabled}
      onOrganizationSwitch={handleOrganizationSwitch}
      onRetry={() => {
        void refetch();
      }}
    />
  );
}

export function OrganizationSwitcherView({
  organizationId = null,
  organizations = [],
  isPending = false,
  isError = false,
  showPersonalOption = true,
  onOrganizationSwitch,
  onRetry,
}: OrganizationSwitcherViewProps) {
  const { visibleOrganizations } = partitionWorkspaceOrganizations(organizations);
  const currentOrg = resolveActiveWorkspaceOrganization(organizations, organizationId);
  const isOrganizationWorkspace = Boolean(organizationId) || currentOrg !== undefined;
  const hasOrganizations = organizations.length > 0;

  // Show loading skeleton on initial load (before any data is available)
  if (isPending) {
    return (
      <div>
        <Button
          variant="ghost"
          disabled
          className={triggerClassName}
          aria-label="Organization switcher"
        >
          <span className={workspaceIconContainerClassName} aria-hidden="true">
            <Skeleton className="size-4 rounded-sm" />
          </span>
          <div className={switcherTextClassName}>
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-4 w-16" />
          </div>
          <ChevronDown className={switcherIconClassName} aria-hidden="true" />
        </Button>
      </div>
    );
  }

  if (isError && !hasOrganizations) {
    return (
      <div>
        <Button
          variant="ghost"
          className={triggerClassName}
          onClick={onRetry}
          aria-label="Retry loading workspaces"
          data-workspace-error="true"
        >
          <span className={workspaceIconContainerClassName} aria-hidden="true">
            <AlertCircle className={workspaceIconGlyphClassName} aria-hidden="true" />
          </span>
          <div className={switcherTextClassName}>
            <div className={switcherTitleClassName}>Workspaces unavailable</div>
            <div className={switcherSubtitleClassName}>Retry</div>
          </div>
        </Button>
      </div>
    );
  }

  // Don't render if no organizations
  if (!hasOrganizations) {
    return null;
  }

  return (
    <div>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" className={triggerClassName}>
            <span
              className={workspaceIconContainerClassName}
              data-workspace-icon={isOrganizationWorkspace ? 'organization' : 'personal'}
              aria-hidden="true"
            >
              {isOrganizationWorkspace ? (
                <Building2 className={workspaceIconGlyphClassName} aria-hidden="true" />
              ) : (
                <User className={workspaceIconGlyphClassName} aria-hidden="true" />
              )}
            </span>
            <div className={switcherTextClassName}>
              <div className={switcherTitleClassName}>
                {currentOrg
                  ? currentOrg.organizationName
                  : isOrganizationWorkspace
                    ? 'Organization'
                    : 'Personal'}
              </div>
              <div className={switcherSubtitleClassName}>
                {currentOrg
                  ? getRoleLabel(currentOrg.role)
                  : isOrganizationWorkspace
                    ? 'Workspace'
                    : 'Your workspace'}
              </div>
            </div>
            <ChevronDown className={switcherIconClassName} aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          className="w-[var(--radix-dropdown-menu-trigger-width)] p-1"
          align="start"
          sideOffset={4}
        >
          {/* Organizations */}
          {visibleOrganizations.map(org => (
            <Fragment key={org.organizationId}>
              <DropdownMenuItem
                onClick={() => onOrganizationSwitch(org.organizationId)}
                className={cn(
                  menuItemClassName,
                  organizationId === org.organizationId && selectedMenuItemClassName
                )}
              >
                <div className={switcherRowClassName}>
                  <span
                    className={workspaceIconContainerClassName}
                    data-workspace-icon="organization"
                    aria-hidden="true"
                  >
                    <Building2 className={workspaceIconGlyphClassName} aria-hidden="true" />
                  </span>
                  <div className={switcherTextClassName}>
                    <div className={switcherTitleClassName}>{org.organizationName}</div>
                    <div className={switcherSubtitleClassName}>{getRoleLabel(org.role)}</div>
                  </div>
                  {organizationId === org.organizationId && (
                    <Check className={selectedIconClassName} aria-hidden="true" />
                  )}
                </div>
              </DropdownMenuItem>
              {org.inheritedChildren?.map(child => (
                <DropdownMenuItem
                  key={child.organizationId}
                  onClick={() => onOrganizationSwitch(child.organizationId)}
                  className={cn(
                    menuItemClassName,
                    'pl-6',
                    organizationId === child.organizationId && selectedMenuItemClassName
                  )}
                >
                  <div className={switcherRowClassName}>
                    <span
                      className={workspaceIconContainerClassName}
                      data-workspace-icon="organization"
                      aria-hidden="true"
                    >
                      <Building2 className={workspaceIconGlyphClassName} aria-hidden="true" />
                    </span>
                    <div className={switcherTextClassName}>
                      <div className="flex max-w-full min-w-0 items-center gap-1.5">
                        <div className={switcherTitleClassName}>{child.organizationName}</div>
                        <Badge variant="beta" className="px-1.5 py-0 text-[10px]">
                          Sub-org
                        </Badge>
                      </div>
                      <div className={switcherSubtitleClassName}>{getRoleLabel(child.role)}</div>
                    </div>
                    {organizationId === child.organizationId && (
                      <Check className={selectedIconClassName} aria-hidden="true" />
                    )}
                  </div>
                </DropdownMenuItem>
              ))}
            </Fragment>
          ))}

          {showPersonalOption && (
            <>
              {/* Separator */}
              <DropdownMenuSeparator />

              {/* Personal Option */}
              <DropdownMenuItem
                onClick={() => onOrganizationSwitch(null)}
                className={cn(menuItemClassName, !organizationId && selectedMenuItemClassName)}
              >
                <div className={switcherRowClassName}>
                  <span
                    className={workspaceIconContainerClassName}
                    data-workspace-icon="personal"
                    aria-hidden="true"
                  >
                    <User className={workspaceIconGlyphClassName} aria-hidden="true" />
                  </span>
                  <div className={switcherTextClassName}>
                    <div className={switcherTitleClassName}>Personal</div>
                    <div className={switcherSubtitleClassName}>Your workspace</div>
                  </div>
                  {!organizationId && (
                    <Check className={selectedIconClassName} aria-hidden="true" />
                  )}
                </div>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
