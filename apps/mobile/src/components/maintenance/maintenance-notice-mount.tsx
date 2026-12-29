import { useQuery } from '@tanstack/react-query';
import { type Href, usePathname, useRouter } from 'expo-router';
import { useEffect, useRef } from 'react';

import { isGateRoutePath } from '@/lib/gate-routes';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import {
  maintenanceWindowSetKey,
  readMaintenanceDismissedSignature,
  shouldOpenMaintenanceNotice,
} from '@/lib/maintenance-windows';
import { useTRPC } from '@/lib/trpc';

const MAINTENANCE_NOTICE_HREF = '/(app)/maintenance-notice';

function isMaintenanceNoticePath(pathname: string): boolean {
  return pathname === '/maintenance-notice' || pathname.endsWith('/maintenance-notice');
}

/**
 * Opens the maintenance notice once per active window set per account. The
 * query and push stay off the consent, tour and other gate routes, and the
 * stored dismissal signature keeps a dismissed window set from reopening on
 * later mounts.
 */
export function MaintenanceNoticeMount() {
  const trpc = useTRPC();
  const router = useRouter();
  const pathname = usePathname();
  const { userId } = useCurrentUserId();
  const gateRoute = isGateRoutePath(pathname);
  const onNoticeRoute = isMaintenanceNoticePath(pathname);
  const { data: windows } = useQuery({
    ...trpc.maintenance.active.queryOptions(),
    enabled: userId !== undefined && !gateRoute && !onNoticeRoute,
  });
  const signature =
    windows !== undefined && windows.length > 0 ? maintenanceWindowSetKey(windows) : null;
  const openedForRef = useRef<string | null>(null);

  useEffect(() => {
    if (userId === undefined || signature === null || gateRoute || onNoticeRoute) {
      return undefined;
    }
    const openKey = `${userId}:${signature}`;
    if (openedForRef.current === openKey) {
      return undefined;
    }
    let cancelled = false;
    const open = async () => {
      const dismissed = await readMaintenanceDismissedSignature(userId);
      if (cancelled || openedForRef.current === openKey) {
        return;
      }
      if (!shouldOpenMaintenanceNotice(signature, dismissed)) {
        return;
      }
      openedForRef.current = openKey;
      router.push(MAINTENANCE_NOTICE_HREF as Href);
    };
    void open();
    return () => {
      cancelled = true;
    };
  }, [userId, signature, gateRoute, onNoticeRoute, router]);

  return null;
}
