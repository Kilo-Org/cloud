import 'server-only';
import { adminProcedure } from '@kilocode/web-shared/lib/trpc/init';
import {
  actionClassForAdminProcedure,
  markPrivilegedGuard,
} from '@kilocode/web-shared/lib/admin/privileged-inventory';
import {
  requirePrivilegedActor,
  type PrivilegedPermission,
} from '@/lib/admin/require-privileged-actor';

type SpecializedPrivilegedPermission = Exclude<PrivilegedPermission, 'admin'>;

function specializedAdminProcedure(permission: SpecializedPrivilegedPermission) {
  return adminProcedure.use(
    markPrivilegedGuard(async ({ ctx, path, type, next }) => {
      const { actionClass, inventoryId } = actionClassForAdminProcedure(path, type);
      await requirePrivilegedActor({ permission, actionClass, inventoryId }, ctx);
      return next();
    }, permission)
  );
}

export const creditManagerProcedure = specializedAdminProcedure('credit_manager');
export const superadminProcedure = specializedAdminProcedure('superadmin');
export const sessionViewerProcedure = specializedAdminProcedure('session_viewer');
export const apiRequestLogExporterProcedure = specializedAdminProcedure('api_request_log_exporter');
export const internalReadProxyProcedure = specializedAdminProcedure('internal_read_proxy_user');
