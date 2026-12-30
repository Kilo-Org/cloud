'use client';

import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { toast } from 'sonner';
import type { RootRouter } from '@/routers/root-router';
import { useTRPC } from '@/lib/trpc/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { UserAvatarLink } from './UserAvatarLink';
import { UserSearchInput } from './UserSearchInput';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';
import { invalidateSidebarAccessQueries } from '@/lib/sidebar-access-queries';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';

type RouterOutputs = inferRouterOutputs<RootRouter>;
// Both procedures share the same server-side column projection
// (`platformAdminUserColumns` in admin-router.ts), so their outputs have the
// same shape; deriving from the roster's output type here means this type
// can't drift from the server contract the way a hand-copied literal could.
type PlatformAdminUser = RouterOutputs['admin']['users']['listPlatformAdmins']['admins'][number];

type ConfirmAction =
  | { type: 'grant'; user: PlatformAdminUser }
  | { type: 'revoke'; user: PlatformAdminUser };

type KFactoryConfirmAction = {
  user: PlatformAdminUser;
  canAccessFactory: boolean;
};

type PermissionValues = RouterOutputs['admin']['getPermissions'];

function AccountStatusBadge({ user }: { user: PlatformAdminUser }) {
  if (isBlockedAccount(user)) {
    return <Badge variant="destructive">Blocked</Badge>;
  }
  return <Badge variant="secondary">Active</Badge>;
}

export function PlatformAdminsContent() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const permissions = useAdminPermissions();
  const [searchTerm, setSearchTerm] = useState('');
  const [kfactorySearchTerm, setKfactorySearchTerm] = useState('');
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [kfactoryConfirmAction, setKfactoryConfirmAction] = useState<KFactoryConfirmAction | null>(
    null
  );
  const [permissionTarget, setPermissionTarget] = useState<PlatformAdminUser | null>(null);
  const [permissionValues, setPermissionValues] = useState<PermissionValues | null>(null);
  const [superadminAcknowledged, setSuperadminAcknowledged] = useState(false);
  // The dialog is controlled and has no DialogTrigger, so Radix has no trigger
  // ref to restore focus to on close and would leave focus on <body>. We track
  // the element that opened the dialog (the clicked Grant/Revoke button) and
  // restore focus to it on cancel/Escape/close-button/no-op closes.
  //
  // For a state-changing mutation we must NOT rely on `opener.isConnected` at
  // close time: onCloseAutoFocus fires right after the ~200ms Radix close
  // animation, but the opener row only unmounts once the invalidated queries
  // refetch (a network round trip that typically outlasts the animation). So
  // the opener is usually still connected at close time, we'd focus it, and
  // then the later refetch would drop focus to <body>. Instead we decide
  // deterministically in onSuccess: a changed result means the row is going
  // away, so redirect focus to the stable container.
  const contentRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const redirectFocusToContainerRef = useRef(false);
  const transitioningToConfirmRef = useRef(false);

  const trimmedSearchTerm = searchTerm.trim();
  const trimmedKFactorySearchTerm = kfactorySearchTerm.trim();

  const {
    data: rosterData,
    isLoading: isRosterLoading,
    error: rosterError,
  } = useQuery(trpc.admin.users.listPlatformAdmins.queryOptions());

  const canManageAdmins = permissions.isPermissionResolved && permissions.isSuperadmin;

  const {
    data: candidates,
    isFetching: isSearching,
    isError: isSearchError,
    error: searchError,
  } = useQuery({
    ...trpc.admin.users.searchPlatformAdminCandidates.queryOptions({ query: trimmedSearchTerm }),
    enabled: canManageAdmins && trimmedSearchTerm.length > 0,
  });

  const {
    data: kfactoryCandidates,
    isFetching: isSearchingKFactory,
    isError: isKFactorySearchError,
    error: kfactorySearchError,
  } = useQuery({
    ...trpc.admin.users.searchKFactoryCandidates.queryOptions({
      query: trimmedKFactorySearchTerm,
    }),
    enabled: canManageAdmins && trimmedKFactorySearchTerm.length > 0,
  });

  function invalidateAfterChange() {
    void queryClient.invalidateQueries({
      queryKey: trpc.admin.users.listPlatformAdmins.queryKey(),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.admin.users.searchPlatformAdminCandidates.queryKey(),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.admin.users.searchKFactoryCandidates.queryKey(),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.admin.getPermissions.queryKey(),
    });
    invalidateSidebarAccessQueries(queryClient);
  }

  const setKFactoryAccessMutation = useMutation(
    trpc.admin.users.setKFactoryAccess.mutationOptions({
      onSuccess: (result, variables) => {
        invalidateAfterChange();
        setKfactoryConfirmAction(null);
        if (!result.changed) {
          toast.message(
            variables.canAccessFactory
              ? `${result.user.google_user_email} already has KFactory access.`
              : `${result.user.google_user_email} already does not have KFactory access.`
          );
          return;
        }
        toast.success(
          variables.canAccessFactory
            ? `Granted KFactory access to ${result.user.google_user_email}.`
            : `Revoked KFactory access from ${result.user.google_user_email}.`
        );
      },
      onError: error => {
        toast.error(error.message || 'Failed to update KFactory access');
      },
    })
  );

  const setAccessMutation = useMutation(
    trpc.admin.users.setPlatformAdminAccess.mutationOptions({
      onSuccess: (result, variables) => {
        invalidateAfterChange();
        // A changed result unmounts the opener row once the refetch settles, so
        // send focus to the stable container rather than the doomed button. A
        // no-op leaves the row in place, so keep focus on the opener.
        redirectFocusToContainerRef.current = result.changed;
        setConfirmAction(null);
        if (!result.changed) {
          toast.message(
            variables.isAdmin
              ? `${result.user.google_user_email} already has platform admin access.`
              : `${result.user.google_user_email} already does not have platform admin access.`
          );
          return;
        }
        if (variables.isAdmin) {
          setSearchTerm('');
          toast.success(`Granted platform admin access to ${result.user.google_user_email}.`);
        } else {
          toast.success(`Revoked platform admin access from ${result.user.google_user_email}.`);
        }
      },
      onError: error => {
        toast.error(error.message || 'Failed to update platform admin access');
      },
    })
  );

  const setPermissionsMutation = useMutation(
    trpc.admin.users.setAdminPermissions.mutationOptions({
      onSuccess: (result, variables) => {
        invalidateAfterChange();
        setPermissionTarget(null);
        setPermissionValues(null);
        if (!result.changed) {
          toast.message(`Permissions for ${result.user.google_user_email} are already up to date.`);
          return;
        }
        toast.success(`Updated permissions for ${result.user.google_user_email}.`);
        if (variables.userId === currentUserId) {
          toast.message('Sign in again to use your updated permissions.');
        }
      },
      onError: error => {
        toast.error(error.message || 'Failed to update admin permissions');
      },
    })
  );

  const pendingUserId =
    setAccessMutation.isPending && setAccessMutation.variables
      ? setAccessMutation.variables.userId
      : null;
  const pendingKFactoryUserId =
    setKFactoryAccessMutation.isPending && setKFactoryAccessMutation.variables
      ? setKFactoryAccessMutation.variables.userId
      : null;

  const admins = rosterData?.admins ?? [];
  const currentUserId = rosterData?.currentUserId;

  const candidateRows = useMemo(() => candidates ?? [], [candidates]);
  const kfactoryCandidateRows = useMemo(() => kfactoryCandidates ?? [], [kfactoryCandidates]);

  function requestGrant(user: PlatformAdminUser, event: React.MouseEvent<HTMLButtonElement>) {
    openerRef.current = event.currentTarget;
    setConfirmAction({ type: 'grant', user });
  }

  function requestPermissionManagement(
    user: PlatformAdminUser,
    event: React.MouseEvent<HTMLButtonElement>
  ) {
    openerRef.current = event.currentTarget;
    setPermissionTarget(user);
    setPermissionValues({
      isSuperadmin: user.is_super_admin,
      canViewSessions: user.can_view_sessions,
      canManageCredits: user.can_manage_credits,
      canExportApiRequestLogs: user.can_export_api_request_logs,
      canUseInternalReadProxy: user.can_use_internal_read_proxy,
      canAccessFactory: user.can_access_factory,
    });
    setSuperadminAcknowledged(false);
  }

  const requiresSuperadminConfirmation =
    permissionTarget?.is_super_admin === false && permissionValues?.isSuperadmin === true;

  function savePermissions() {
    if (!permissionTarget || !permissionValues) return;
    if (requiresSuperadminConfirmation && !superadminAcknowledged) return;

    const permissions = {
      ...(permissionValues.isSuperadmin !== permissionTarget.is_super_admin && {
        isSuperadmin: permissionValues.isSuperadmin,
      }),
      ...(permissionValues.canViewSessions !== permissionTarget.can_view_sessions && {
        canViewSessions: permissionValues.canViewSessions,
      }),
      ...(permissionValues.canManageCredits !== permissionTarget.can_manage_credits && {
        canManageCredits: permissionValues.canManageCredits,
      }),
      ...(permissionValues.canExportApiRequestLogs !==
        permissionTarget.can_export_api_request_logs && {
        canExportApiRequestLogs: permissionValues.canExportApiRequestLogs,
      }),
      ...(permissionValues.canUseInternalReadProxy !==
        permissionTarget.can_use_internal_read_proxy && {
        canUseInternalReadProxy: permissionValues.canUseInternalReadProxy,
      }),
      ...(permissionValues.canAccessFactory !== permissionTarget.can_access_factory && {
        canAccessFactory: permissionValues.canAccessFactory,
      }),
    };

    if (Object.keys(permissions).length === 0) {
      setPermissionTarget(null);
      setPermissionValues(null);
      return;
    }

    setPermissionsMutation.mutate({ userId: permissionTarget.id, permissions });
  }

  function requestRevokeFromPermissionDialog() {
    if (!permissionTarget) return;
    transitioningToConfirmRef.current = true;
    setConfirmAction({ type: 'revoke', user: permissionTarget });
    setPermissionTarget(null);
    setPermissionValues(null);
  }

  function confirmPendingAction() {
    if (!confirmAction) return;
    setAccessMutation.mutate({
      userId: confirmAction.user.id,
      isAdmin: confirmAction.type === 'grant',
    });
  }

  function confirmPendingKFactoryAction() {
    if (!kfactoryConfirmAction) return;
    setKFactoryAccessMutation.mutate({
      userId: kfactoryConfirmAction.user.id,
      canAccessFactory: kfactoryConfirmAction.canAccessFactory,
    });
  }

  return (
    <div ref={contentRef} tabIndex={-1} className="flex flex-col gap-y-6 outline-none">
      <Card>
        <CardHeader>
          <CardTitle>Current admins</CardTitle>
          <CardDescription>
            Everyone with platform admin access and their subordinate permissions. Revoking platform
            admin access clears every permission and signs the user out.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isRosterLoading ? (
            <div className="text-muted-foreground py-8 text-center text-sm">Loading admins...</div>
          ) : rosterError ? (
            <div className="text-destructive py-8 text-center text-sm">
              {rosterError.message || 'Failed to load admins'}
            </div>
          ) : admins.length === 0 ? (
            <div className="text-muted-foreground py-8 text-center text-sm">
              No platform admins found.
            </div>
          ) : (
            <div className="overflow-x-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>User</TableHead>
                    <TableHead>Hosted domain</TableHead>
                    <TableHead>Account status</TableHead>
                    <TableHead>Permissions</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {admins.map(admin => (
                    <TableRow key={admin.id}>
                      <TableCell>
                        <UserAvatarLink user={admin} displayFormat="email-name" className="flex" />
                      </TableCell>
                      <TableCell className="text-muted-foreground text-sm">
                        {admin.hosted_domain ?? 'None'}
                      </TableCell>
                      <TableCell>
                        <AccountStatusBadge user={admin} />
                      </TableCell>
                      <TableCell>
                        <div className="flex min-w-40 flex-wrap gap-1.5">
                          {admin.is_super_admin && <Badge variant="warning">Superadmin</Badge>}
                          {admin.can_view_sessions && (
                            <Badge variant="secondary">Session viewer</Badge>
                          )}
                          {admin.can_manage_credits && (
                            <Badge variant="secondary">Credit manager</Badge>
                          )}
                          {admin.can_export_api_request_logs && (
                            <Badge variant="secondary">API request log exporter</Badge>
                          )}
                          {admin.can_use_internal_read_proxy && (
                            <Badge variant="secondary">Read Proxy</Badge>
                          )}
                          {admin.can_access_factory && (
                            <Badge variant="secondary">KFactory access</Badge>
                          )}
                          {!admin.is_super_admin &&
                            !admin.can_view_sessions &&
                            !admin.can_manage_credits &&
                            !admin.can_export_api_request_logs &&
                            !admin.can_use_internal_read_proxy &&
                            !admin.can_access_factory && (
                              <span className="text-muted-foreground text-sm">None</span>
                            )}
                        </div>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex min-h-11 items-center justify-end gap-2">
                          {admin.id === currentUserId && (
                            <span className="text-muted-foreground text-sm">You</span>
                          )}
                          {canManageAdmins && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-11"
                              disabled={pendingUserId === admin.id}
                              onClick={event => requestPermissionManagement(admin, event)}
                            >
                              Manage
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Grant admin access</CardTitle>
          <CardDescription>
            {isRosterLoading || (!permissions.isPermissionResolved && !permissions.isError)
              ? 'Checking your permissions…'
              : rosterError || permissions.isError
                ? 'Could not determine your permissions. Reload to try again.'
                : canManageAdmins
                  ? 'Search registered kilocode.ai or anaconda.com users who are not already admins. New admins receive Base admin access and no subordinate permissions.'
                  : 'Superadmin access is required to grant platform admin access or manage permissions.'}
          </CardDescription>
        </CardHeader>
        {!isRosterLoading && !rosterError && canManageAdmins && (
          <CardContent className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="platform-admin-candidate-search">Search for a user to grant</Label>
              <UserSearchInput
                id="platform-admin-candidate-search"
                value={searchTerm}
                onChange={setSearchTerm}
                isLoading={isSearching}
                placeholder="Search by email or name..."
                aria-describedby="platform-admin-candidate-search-hint"
              />
              <p
                id="platform-admin-candidate-search-hint"
                className="text-muted-foreground text-xs"
              >
                Only registered kilocode.ai or anaconda.com users who are not already admins can be
                granted access.
              </p>
            </div>

            {trimmedSearchTerm.length === 0 ? (
              <div className="text-muted-foreground py-4 text-center text-sm">
                Enter an email or name to search for eligible users.
              </div>
            ) : isSearchError ? (
              <div className="text-destructive py-4 text-center text-sm">
                {searchError instanceof Error
                  ? searchError.message
                  : 'Something went wrong while searching. Try again.'}
              </div>
            ) : candidateRows.length === 0 && !isSearching ? (
              <div className="text-muted-foreground py-4 text-center text-sm">
                No eligible kilocode.ai or anaconda.com users matched that search.
              </div>
            ) : (
              <div className="rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>User</TableHead>
                      <TableHead>Hosted domain</TableHead>
                      <TableHead>Account status</TableHead>
                      <TableHead className="text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {candidateRows.map(candidate => (
                      <TableRow key={candidate.id}>
                        <TableCell>
                          <UserAvatarLink
                            user={candidate}
                            displayFormat="email-name"
                            className="flex"
                          />
                        </TableCell>
                        <TableCell className="text-muted-foreground text-sm">
                          {candidate.hosted_domain ?? 'None'}
                        </TableCell>
                        <TableCell>
                          <AccountStatusBadge user={candidate} />
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            size="sm"
                            className="h-11"
                            disabled={pendingUserId === candidate.id}
                            onClick={event => requestGrant(candidate, event)}
                          >
                            Grant
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        )}
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>KFactory access</CardTitle>
          <CardDescription>
            {canManageAdmins
              ? 'Search any user to grant or revoke KFactory access for their Personal workspace and the organizations they belong to. No platform admin access is granted.'
              : 'Superadmin access is required to grant or revoke KFactory access.'}
          </CardDescription>
        </CardHeader>
        {!isRosterLoading && !rosterError && canManageAdmins && (
          <CardContent className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="kfactory-candidate-search">Search for any user</Label>
              <UserSearchInput
                id="kfactory-candidate-search"
                value={kfactorySearchTerm}
                onChange={setKfactorySearchTerm}
                isLoading={isSearchingKFactory}
                placeholder="Search by email, name or user id..."
                aria-describedby="kfactory-candidate-search-hint"
              />
              <p id="kfactory-candidate-search-hint" className="text-muted-foreground text-xs">
                Granting or revoking KFactory access rotates the user&apos;s credentials and signs
                them out.
              </p>
            </div>

            {trimmedKFactorySearchTerm.length === 0 ? (
              <div className="text-muted-foreground py-4 text-center text-sm">
                Enter an email, name or user id to search.
              </div>
            ) : isKFactorySearchError ? (
              <div className="text-destructive py-4 text-center text-sm">
                {kfactorySearchError instanceof Error
                  ? kfactorySearchError.message
                  : 'Something went wrong while searching. Try again.'}
              </div>
            ) : kfactoryCandidateRows.length === 0 && !isSearchingKFactory ? (
              <div className="text-muted-foreground py-4 text-center text-sm">
                No users matched that search.
              </div>
            ) : (
              <div className="rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>User</TableHead>
                      <TableHead>Hosted domain</TableHead>
                      <TableHead>Account status</TableHead>
                      <TableHead>Roles</TableHead>
                      <TableHead className="text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {kfactoryCandidateRows.map(candidate => (
                      <TableRow key={candidate.id}>
                        <TableCell>
                          <UserAvatarLink
                            user={candidate}
                            displayFormat="email-name"
                            className="flex"
                          />
                        </TableCell>
                        <TableCell className="text-muted-foreground text-sm">
                          {candidate.hosted_domain ?? 'None'}
                        </TableCell>
                        <TableCell>
                          <AccountStatusBadge user={candidate} />
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap gap-1.5">
                            {candidate.is_admin && (
                              <Badge variant="secondary">Platform admin</Badge>
                            )}
                            {candidate.can_access_factory && (
                              <Badge variant="secondary">KFactory access</Badge>
                            )}
                            {!candidate.is_admin && !candidate.can_access_factory && (
                              <span className="text-muted-foreground text-sm">None</span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            size="sm"
                            variant={candidate.can_access_factory ? 'outline' : 'default'}
                            className="h-11"
                            disabled={pendingKFactoryUserId === candidate.id}
                            onClick={() =>
                              setKfactoryConfirmAction({
                                user: candidate,
                                canAccessFactory: !candidate.can_access_factory,
                              })
                            }
                          >
                            {candidate.can_access_factory
                              ? 'Revoke KFactory access'
                              : 'Grant KFactory access'}
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        )}
      </Card>

      <Dialog
        open={confirmAction !== null}
        onOpenChange={open => {
          // Ignore Escape/backdrop/close-button dismissal while a mutation is
          // in flight: this is the single mutation shared by every row in both
          // tables, so letting the dialog close mid-request would let an admin
          // open a second confirmation for a different user before the first
          // request resolves, defeating the "one action at a time" intent of
          // `pendingUserId`-based row disabling below.
          if (!open && !setAccessMutation.isPending) {
            setConfirmAction(null);
          }
        }}
      >
        <DialogContent
          showCloseButton={!setAccessMutation.isPending}
          onCloseAutoFocus={event => {
            // Controlled dialog with no DialogTrigger: Radix can't restore focus
            // on its own. A state-changing mutation (flagged deterministically in
            // onSuccess) will unmount the opener row after its refetch settles, so
            // send focus to the stable container. Otherwise (cancel/Escape/close/
            // no-op) the opener still exists — restore focus to it, falling back
            // to the container only if it has somehow already been removed.
            event.preventDefault();
            const opener = openerRef.current;
            if (redirectFocusToContainerRef.current || !opener || !opener.isConnected) {
              contentRef.current?.focus();
            } else {
              opener.focus();
            }
            openerRef.current = null;
            redirectFocusToContainerRef.current = false;
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {confirmAction
                ? confirmAction.type === 'grant'
                  ? 'Grant platform admin access'
                  : 'Revoke platform admin access'
                : ''}
            </DialogTitle>
            <DialogDescription>
              {confirmAction && confirmAction.type === 'grant' ? (
                <>
                  Are you sure you want to grant platform admin access to{' '}
                  <span className="font-medium">{confirmAction.user.google_user_email}</span>? This
                  grants Base admin access to the admin console only. No additional permissions are
                  granted. Their current credentials will be rotated.
                </>
              ) : confirmAction ? (
                <>
                  Are you sure you want to revoke platform admin access from{' '}
                  <span className="font-medium">{confirmAction.user.google_user_email}</span>? Their
                  current credentials will be rotated. Every subordinate permission will also be
                  removed.
                </>
              ) : null}
            </DialogDescription>
          </DialogHeader>

          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" disabled={setAccessMutation.isPending}>
                Keep admin
              </Button>
            </DialogClose>
            <Button
              variant={confirmAction?.type === 'revoke' ? 'destructive' : 'default'}
              onClick={confirmPendingAction}
              disabled={setAccessMutation.isPending}
            >
              {setAccessMutation.isPending
                ? 'Saving...'
                : confirmAction?.type === 'grant'
                  ? 'Grant admin access'
                  : 'Revoke admin access'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={kfactoryConfirmAction !== null}
        onOpenChange={open => {
          if (!open && !setKFactoryAccessMutation.isPending) {
            setKfactoryConfirmAction(null);
          }
        }}
      >
        <DialogContent showCloseButton={!setKFactoryAccessMutation.isPending}>
          <DialogHeader>
            <DialogTitle>
              {kfactoryConfirmAction?.canAccessFactory
                ? 'Grant KFactory access'
                : 'Revoke KFactory access'}
            </DialogTitle>
            <DialogDescription>
              {kfactoryConfirmAction ? (
                kfactoryConfirmAction.canAccessFactory ? (
                  <>
                    Are you sure you want to grant KFactory access to{' '}
                    <span className="font-medium">
                      {kfactoryConfirmAction.user.google_user_email}
                    </span>
                    ? They can use KFactory in their Personal workspace and the organizations they
                    belong to. Their current credentials will be rotated.
                  </>
                ) : (
                  <>
                    Are you sure you want to revoke KFactory access from{' '}
                    <span className="font-medium">
                      {kfactoryConfirmAction.user.google_user_email}
                    </span>
                    ? They lose KFactory access in every workspace immediately. Their current
                    credentials will be rotated.
                  </>
                )
              ) : null}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" disabled={setKFactoryAccessMutation.isPending}>
                Cancel
              </Button>
            </DialogClose>
            <Button
              variant={kfactoryConfirmAction?.canAccessFactory ? 'default' : 'destructive'}
              onClick={confirmPendingKFactoryAction}
              disabled={setKFactoryAccessMutation.isPending}
            >
              {setKFactoryAccessMutation.isPending
                ? 'Saving...'
                : kfactoryConfirmAction?.canAccessFactory
                  ? 'Grant KFactory access'
                  : 'Revoke KFactory access'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={permissionTarget !== null}
        onOpenChange={open => {
          if (!open && !setPermissionsMutation.isPending) {
            setPermissionTarget(null);
            setPermissionValues(null);
            setSuperadminAcknowledged(false);
          }
        }}
      >
        <DialogContent
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
          showCloseButton={!setPermissionsMutation.isPending}
          onCloseAutoFocus={event => {
            event.preventDefault();
            if (transitioningToConfirmRef.current) {
              transitioningToConfirmRef.current = false;
              return;
            }
            openerRef.current?.focus();
            openerRef.current = null;
          }}
        >
          <DialogHeader>
            <DialogTitle>Manage admin permissions</DialogTitle>
            <DialogDescription className="break-all">
              {permissionTarget?.google_user_email}
            </DialogDescription>
          </DialogHeader>

          {permissionTarget && permissionValues && (
            <div className="flex flex-col gap-5 py-2">
              <div className="flex min-h-11 items-center justify-between gap-4">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="permission-base-admin">Base admin</Label>
                  <p id="permission-base-admin-help" className="text-muted-foreground text-sm">
                    Platform admin access to the admin console. Required for every admin; remove it
                    with Revoke admin access.
                  </p>
                </div>
                <Label
                  htmlFor="permission-base-admin"
                  className="flex size-11 shrink-0 cursor-default items-center justify-center"
                >
                  <Switch
                    id="permission-base-admin"
                    aria-describedby="permission-base-admin-help"
                    aria-disabled="true"
                    checked
                    disabled
                  />
                </Label>
              </div>

              <div className="flex min-h-11 items-center justify-between gap-4">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="permission-session-viewer">Session viewer</Label>
                  <p id="permission-session-viewer-help" className="text-muted-foreground text-sm">
                    Can inspect customer Session Traces and raw conversation history.
                  </p>
                </div>
                <Label
                  htmlFor="permission-session-viewer"
                  className="flex size-11 shrink-0 cursor-pointer items-center justify-center"
                >
                  <Switch
                    id="permission-session-viewer"
                    aria-describedby="permission-session-viewer-help"
                    checked={permissionValues.canViewSessions}
                    disabled={setPermissionsMutation.isPending}
                    onCheckedChange={canViewSessions =>
                      setPermissionValues(values => values && { ...values, canViewSessions })
                    }
                  />
                </Label>
              </div>

              <div className="flex min-h-11 items-center justify-between gap-4">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="permission-credit-manager">Credit manager</Label>
                  <p id="permission-credit-manager-help" className="text-muted-foreground text-sm">
                    Can grant, nullify, and otherwise manage customer credits.
                  </p>
                </div>
                <Label
                  htmlFor="permission-credit-manager"
                  className="flex size-11 shrink-0 cursor-pointer items-center justify-center"
                >
                  <Switch
                    id="permission-credit-manager"
                    aria-describedby="permission-credit-manager-help"
                    checked={permissionValues.canManageCredits}
                    disabled={setPermissionsMutation.isPending}
                    onCheckedChange={canManageCredits =>
                      setPermissionValues(values => values && { ...values, canManageCredits })
                    }
                  />
                </Label>
              </div>

              <div className="flex min-h-11 items-center justify-between gap-4">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="permission-api-request-log-exporter">
                    API request log exporter
                  </Label>
                  <p
                    id="permission-api-request-log-exporter-help"
                    className="text-muted-foreground text-sm"
                  >
                    Can export logged API requests and responses of opted-in accounts and
                    organizations, and provider metadata of any account or organization.
                  </p>
                </div>
                <Label
                  htmlFor="permission-api-request-log-exporter"
                  className="flex size-11 shrink-0 cursor-pointer items-center justify-center"
                >
                  <Switch
                    id="permission-api-request-log-exporter"
                    aria-describedby="permission-api-request-log-exporter-help"
                    checked={permissionValues.canExportApiRequestLogs}
                    disabled={setPermissionsMutation.isPending}
                    onCheckedChange={canExportApiRequestLogs =>
                      setPermissionValues(
                        values => values && { ...values, canExportApiRequestLogs }
                      )
                    }
                  />
                </Label>
              </div>

              <div className="flex min-h-11 items-center justify-between gap-4">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="permission-internal-read-proxy-user">Read Proxy</Label>
                  <p
                    id="permission-internal-read-proxy-user-help"
                    className="text-muted-foreground text-sm"
                  >
                    Mint temporary read-only internal proxy tokens (DB replica).
                  </p>
                </div>
                <Label
                  htmlFor="permission-internal-read-proxy-user"
                  className="flex size-11 shrink-0 cursor-pointer items-center justify-center"
                >
                  <Switch
                    id="permission-internal-read-proxy-user"
                    aria-describedby="permission-internal-read-proxy-user-help"
                    checked={permissionValues.canUseInternalReadProxy}
                    disabled={setPermissionsMutation.isPending}
                    onCheckedChange={canUseInternalReadProxy =>
                      setPermissionValues(
                        values => values && { ...values, canUseInternalReadProxy }
                      )
                    }
                  />
                </Label>
              </div>

              <div className="flex min-h-11 items-center justify-between gap-4">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="permission-kfactory-access">KFactory access</Label>
                  <p id="permission-kfactory-access-help" className="text-muted-foreground text-sm">
                    Can open KFactory in Personal and organization workspaces when enabled.
                  </p>
                </div>
                <Label
                  htmlFor="permission-kfactory-access"
                  className="flex size-11 shrink-0 cursor-pointer items-center justify-center"
                >
                  <Switch
                    id="permission-kfactory-access"
                    aria-describedby="permission-kfactory-access-help"
                    checked={permissionValues.canAccessFactory}
                    disabled={setPermissionsMutation.isPending}
                    onCheckedChange={canAccessFactory =>
                      setPermissionValues(values => values && { ...values, canAccessFactory })
                    }
                  />
                </Label>
              </div>

              <div className="border-status-warning-border border-t pt-5">
                <div className="border-status-warning-border bg-status-warning-surface flex flex-col gap-4 rounded-lg border p-4">
                  <div className="flex min-h-11 items-start justify-between gap-4">
                    <div className="flex flex-col gap-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <Label htmlFor="permission-superadmin">Superadmin</Label>
                        <Badge variant="warning">Super user</Badge>
                      </div>
                      <p id="permission-superadmin-help" className="text-muted-foreground text-sm">
                        SUPER USER credential: can grant and revoke admin access and every
                        permission above. Grant only to the small set of people who administer
                        admins. Most admins should NOT have this.
                      </p>
                      {permissionTarget.id === currentUserId && (
                        <p className="text-muted-foreground text-xs">
                          Another superadmin must change this permission.
                        </p>
                      )}
                    </div>
                    <Label
                      htmlFor="permission-superadmin"
                      className="mt-0.5 flex size-11 shrink-0 cursor-pointer items-center justify-center"
                    >
                      <Switch
                        id="permission-superadmin"
                        aria-describedby="permission-superadmin-help"
                        checked={permissionValues.isSuperadmin}
                        disabled={
                          setPermissionsMutation.isPending || permissionTarget.id === currentUserId
                        }
                        onCheckedChange={isSuperadmin => {
                          setSuperadminAcknowledged(false);
                          setPermissionValues(values => values && { ...values, isSuperadmin });
                        }}
                      />
                    </Label>
                  </div>

                  {requiresSuperadminConfirmation && (
                    <div className="border-status-warning-border flex items-start gap-3 border-t pt-4">
                      <Checkbox
                        id="permission-superadmin-confirm"
                        aria-describedby="permission-superadmin-confirm-help"
                        className="mt-0.5"
                        checked={superadminAcknowledged}
                        onCheckedChange={setSuperadminAcknowledged}
                        onClick={event => setSuperadminAcknowledged(event.currentTarget.checked)}
                      />
                      <div className="flex flex-col gap-1">
                        <Label htmlFor="permission-superadmin-confirm">
                          I understand this grants super user access
                        </Label>
                        <p
                          id="permission-superadmin-confirm-help"
                          className="text-muted-foreground text-sm"
                        >
                          This person can grant and revoke admin access and every permission.
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          <DialogFooter>
            {permissionTarget && permissionTarget.id !== currentUserId && (
              <Button
                variant="destructive"
                disabled={setPermissionsMutation.isPending}
                className="h-11 sm:mr-auto"
                onClick={requestRevokeFromPermissionDialog}
              >
                Revoke admin access
              </Button>
            )}
            <DialogClose asChild>
              <Button variant="outline" disabled={setPermissionsMutation.isPending}>
                Keep editing
              </Button>
            </DialogClose>
            <Button
              onClick={savePermissions}
              disabled={
                setPermissionsMutation.isPending ||
                (requiresSuperadminConfirmation && !superadminAcknowledged)
              }
            >
              {setPermissionsMutation.isPending ? 'Saving...' : 'Save permissions'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
