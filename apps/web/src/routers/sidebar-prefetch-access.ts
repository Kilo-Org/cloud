import type { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';

type OrganizationAccessContext = Parameters<typeof ensureOrganizationAccess>[0];

export type SidebarPrefetchAccessContext = OrganizationAccessContext & {
  requestCache?: object;
};

type PendingOrganizationAccess = {
  key: string;
  promise: Promise<unknown>;
};

export type SidebarPrefetchAccessScope = {
  readonly deadlineAt: number;
  run<T>(key: string, resolve: () => Promise<T>): Promise<T>;
  invalidate(): void;
};

/**
 * One request-local pending slot for the two equivalent organization access
 * checks the sidebar prefetch starts concurrently. Reuse expires at the
 * prefetch deadline, and the slot is cleared as soon as the check settles.
 */
export function createSidebarPrefetchAccessScope(deadlineAt: number): SidebarPrefetchAccessScope {
  let pending: PendingOrganizationAccess | null = null;
  let invalidated = false;

  return {
    deadlineAt,
    run<T>(key: string, resolve: () => Promise<T>): Promise<T> {
      if (invalidated || Date.now() >= deadlineAt) {
        pending = null;
        return resolve();
      }

      if (pending !== null) {
        if (pending.key !== key) return resolve();
        return pending.promise as Promise<T>;
      }

      const promise = resolve();
      const entry: PendingOrganizationAccess = { key, promise };
      pending = entry;
      const clear = () => {
        if (pending === entry) pending = null;
      };
      promise.then(clear, clear);
      return promise;
    },
    invalidate() {
      invalidated = true;
      pending = null;
    },
  };
}

const sidebarPrefetchAccessScopes = new WeakMap<object, SidebarPrefetchAccessScope>();

function scopeKey(ctx: SidebarPrefetchAccessContext): object {
  return ctx.requestCache ?? ctx;
}

export function bindSidebarPrefetchAccessScope(
  ctx: SidebarPrefetchAccessContext,
  scope: SidebarPrefetchAccessScope
): void {
  sidebarPrefetchAccessScopes.set(scopeKey(ctx), scope);
}

/**
 * Only an ordinary, non-staff, non-UTS request in a sidebar prefetch scope can
 * share its organization access check. Staff and support admissions depend on
 * the procedure path and audit/step-up state, while UTS credentials can reach
 * the two procedures with different SSO contexts.
 */
function canCoalesceOrganizationAccess(
  ctx: SidebarPrefetchAccessContext,
  organizationId: string | null | undefined
): organizationId is string {
  if (organizationId === null || organizationId === undefined) return false;
  if (ctx.userBearerFamily === 'uts') return false;
  if (ctx.user.is_admin === true) return false;
  return true;
}

export function resolveSidebarPrefetchOrganizationAccess<T>(
  ctx: SidebarPrefetchAccessContext,
  organizationId: string | null | undefined,
  resolve: () => Promise<T>
): Promise<T> {
  if (!canCoalesceOrganizationAccess(ctx, organizationId)) return resolve();
  const scope = sidebarPrefetchAccessScopes.get(scopeKey(ctx));
  if (scope === undefined) return resolve();
  return scope.run(`${ctx.user.id}\u0000${organizationId.toLowerCase()}`, resolve);
}
