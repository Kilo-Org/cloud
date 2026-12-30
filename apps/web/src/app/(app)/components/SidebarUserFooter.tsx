'use client';

import { SidebarFooter } from '@/components/ui/sidebar';
import { Skeleton } from '@/components/ui/skeleton';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Avatar, AvatarImage, AvatarFallback } from '@radix-ui/react-avatar';
import { ChevronsUpDown, FileDown, KeyRound, LogOut, Monitor, Trash2, UserCog } from 'lucide-react';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';
import { getInitialsFromName } from '@/lib/utils';
import { useRouter } from 'next/navigation';
import { useContext, useEffect, useRef, useState } from 'react';
import { QueryClientContext, useQuery } from '@tanstack/react-query';
import { useRawTRPCClient } from '@/lib/trpc/utils';
import {
  invalidateSidebarAccessQueries,
  pruneSidebarAccessCache,
  SIDEBAR_ACCESS_QUERY_OPTIONS,
  sidebarAccessQueryKey,
} from '@/lib/sidebar-access-queries';
import { SIDEBAR_FOOTER_ROUTE_PATHS } from './sidebar-footer-routes';

type User = {
  id: string;
  google_user_name: string;
  google_user_email: string;
  google_user_image_url: string;
};

type SidebarUserFooterProps = {
  user: User | null | undefined;
  isLoading: boolean;
};

export default function SidebarUserFooter({ user, isLoading }: SidebarUserFooterProps) {
  const trpcClient = useRawTRPCClient();
  const queryClient = useContext(QueryClientContext);
  const hadUserRef = useRef(Boolean(user));
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (hadUserRef.current && user == null) {
      invalidateSidebarAccessQueries(queryClient, { refetchType: 'none' });
    }
    if (user == null) {
      setMenuOpen(false);
    }
    hadUserRef.current = Boolean(user);
  }, [user, queryClient]);

  const { data: exportUIAccess, isSuccess } = useQuery({
    queryKey: sidebarAccessQueryKey('userExports', user),
    queryFn: async ({ signal }) => {
      const result = await trpcClient.userExports.uiAccess.query(undefined, { signal });
      if (queryClient) pruneSidebarAccessCache(queryClient, 'userExports');
      return result;
    },
    enabled: menuOpen && !isLoading && !!user,
    ...SIDEBAR_ACCESS_QUERY_OPTIONS,
  });
  const showDataExport =
    isSuccess &&
    exportUIAccess?.enabled === true &&
    exportUIAccess.email === user?.google_user_email;

  return (
    <SidebarUserFooterView
      user={user}
      isLoading={isLoading}
      dataExportEnabled={showDataExport}
      open={menuOpen}
      onOpenChange={setMenuOpen}
    />
  );
}

export function SidebarUserFooterView({
  user,
  isLoading,
  dataExportEnabled = false,
  open,
  onOpenChange,
}: SidebarUserFooterProps & {
  dataExportEnabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const router = useRouter();
  const queryClient = useContext(QueryClientContext);
  const signOutBrowser = useBrowserSignOut();

  const handleLogout = async () => {
    const confirmed = await signOutBrowser({
      callbackUrl: '/',
      revokeAllBrowsers: true,
      // The rendered account, so another tab's newer sign-in is refused with `session_changed`
      // instead of being revoked.
      ...(user ? { expectedUserId: user.id } : {}),
    });
    if (confirmed) {
      invalidateSidebarAccessQueries(queryClient, { refetchType: 'none' });
    }
  };

  return (
    <SidebarFooter className="p-4">
      {isLoading ? (
        <div className="flex items-center gap-3 p-2">
          <Skeleton className="h-8 w-8 rounded-full" />
          <div className="min-w-0 flex-1">
            <Skeleton className="mb-1 h-4 w-24" />
            <Skeleton className="h-3 w-32" />
          </div>
          <Skeleton className="h-8 w-8" />
        </div>
      ) : user ? (
        <DropdownMenu modal={false} open={open} onOpenChange={onOpenChange}>
          <DropdownMenuTrigger className="hover:bg-sidebar-accent hover:text-sidebar-accent-foreground flex w-full items-center gap-3 rounded-md p-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <Avatar className="bg-surface-overlay h-8 w-8 overflow-hidden rounded-full border border-border text-foreground">
              <AvatarImage
                src={user.google_user_image_url}
                alt={user.google_user_name}
                className="h-full w-full object-cover"
              />
              <AvatarFallback className="bg-surface-overlay flex h-full w-full items-center justify-center text-sm font-medium">
                {getInitialsFromName(user.google_user_name)}
              </AvatarFallback>
            </Avatar>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{user.google_user_name}</p>
              <p className="text-muted-foreground truncate text-xs">{user.google_user_email}</p>
            </div>
            <ChevronsUpDown className="text-muted-foreground h-4 w-4 shrink-0" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="w-[var(--radix-dropdown-menu-trigger-width)] min-w-56"
            align="start"
            side="top"
            sideOffset={4}
          >
            <DropdownMenuItem onClick={() => router.push(SIDEBAR_FOOTER_ROUTE_PATHS.profile)}>
              <KeyRound className="h-4 w-4" />
              Profile &amp; API Keys
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => router.push(SIDEBAR_FOOTER_ROUTE_PATHS.connectedAccounts)}
            >
              <UserCog className="h-4 w-4" />
              Connected Accounts
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => router.push(SIDEBAR_FOOTER_ROUTE_PATHS.sessions)}>
              <Monitor className="h-4 w-4" />
              My sessions
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => router.push(SIDEBAR_FOOTER_ROUTE_PATHS.dataExports)}>
              {dataExportEnabled === true ? (
                <>
                  <FileDown className="h-4 w-4" />
                  Request data export
                </>
              ) : (
                <>
                  <Trash2 className="h-4 w-4" />
                  Request data deletion
                </>
              )}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={handleLogout}>
              <LogOut className="h-4 w-4" />
              Sign out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </SidebarFooter>
  );
}
