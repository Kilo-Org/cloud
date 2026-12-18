'use client';

import { Button } from '@/components/ui/button';

export type UsageScopeIndicatorProps = {
  organizationName?: string | null;
  canSwitchToOrganization?: boolean;
  onSwitchToOrganization?: () => void;
};

/**
 * Inline indicator for organization usage pages when the active scope is the
 * caller's own usage. Organization admins also get an action to return to the
 * organization-wide view; members only see the informational indicator.
 */
export function UsageScopeIndicator({
  organizationName,
  canSwitchToOrganization = false,
  onSwitchToOrganization,
}: UsageScopeIndicatorProps) {
  const organizationLabel = organizationName ?? 'this organization';

  return (
    <div
      role="status"
      className="bg-surface-inset flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm"
    >
      <p>
        You&apos;re viewing <span className="font-medium">My Usage</span> in {organizationLabel}.
      </p>
      {canSwitchToOrganization && onSwitchToOrganization && (
        <Button variant="outline" size="sm" onClick={onSwitchToOrganization}>
          View organization-wide usage
        </Button>
      )}
    </div>
  );
}
