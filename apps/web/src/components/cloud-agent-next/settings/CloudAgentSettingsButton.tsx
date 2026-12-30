'use client';

import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { Settings } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useCloudAgentSettingsDeepLink } from './useCloudAgentSettingsDeepLink';

const CloudAgentSettingsDialog = lazy(() =>
  import('./CloudAgentSettingsDialog').then(module => ({
    default: module.CloudAgentSettingsDialog,
  }))
);

function CloudAgentSettingsDialogLoading() {
  return (
    <div
      role="status"
      className="bg-background/80 fixed inset-0 z-50 flex items-center justify-center text-sm"
    >
      Loading settings…
    </div>
  );
}

/**
 * Topbar button that opens the Cloud Agent settings dialog.
 *
 * Deep links use the `settings` query:
 * - `/cloud?settings` or `/cloud?settings=general` opens General.
 * - `/cloud?settings=environments` opens Environments.
 * - `/cloud?settings=profiles` opens the Profiles section for the caller's
 *   personal profiles.
 * - `/organizations/<id>/cloud?settings=personal-profiles` opens Personal profiles.
 * - `/cloud?settings=sidebar` opens Sidebar.
 * - `/organizations/<id>/cloud?settings=compute` opens Compute.
 *
 * Switching tabs updates `settings` so the URL always reflects the active
 * section, and closing the dialog removes it.
 */
export function CloudAgentSettingsButton({
  organizationId,
  currentUserId,
}: {
  organizationId?: string;
  currentUserId?: string;
}) {
  const { open, initialSection, setSection, clearSection } = useCloudAgentSettingsDeepLink();
  const [hasOpened, setHasOpened] = useState(open);

  useEffect(() => {
    if (open) setHasOpened(true);
  }, [open]);

  const openDialog = useCallback(() => {
    if (!open) setSection('general');
  }, [open, setSection]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        if (!open) setSection('general');
        return;
      }
      clearSection();
    },
    [open, setSection, clearSection]
  );

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground pointer-coarse:size-11"
            aria-label="Cloud Agent settings"
            onClick={openDialog}
          >
            <Settings />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">Settings</TooltipContent>
      </Tooltip>
      {(open || hasOpened) && (
        <Suspense fallback={open ? <CloudAgentSettingsDialogLoading /> : null}>
          <CloudAgentSettingsDialog
            organizationId={organizationId}
            currentUserId={currentUserId}
            initialSection={initialSection}
            onSectionChange={setSection}
            open={open}
            onOpenChange={handleOpenChange}
          />
        </Suspense>
      )}
    </>
  );
}
