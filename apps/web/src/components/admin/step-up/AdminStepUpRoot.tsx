'use client';

import React from 'react';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';
import { StepUpProvider } from './StepUpProvider';
import { stepUpEnabledForSession } from '@kilocode/web-shared/lib/admin/step-up-policy';

/**
 * Mounts the step-up provider with a stable element tree. `active` is true only
 * for an authenticated admin when the server says the switch is on; otherwise
 * the provider registers no handler and renders no dialog or query.
 */
export function AdminStepUpRoot({
  enabled,
  staffFederationEnabled = false,
  children,
}: {
  enabled: boolean;
  staffFederationEnabled?: boolean;
  children: React.ReactNode;
}) {
  const { status, isAdmin, hasStaffRole, family } = useBrowserViewer();
  const active =
    stepUpEnabledForSession(family, enabled, staffFederationEnabled) &&
    status === 'authenticated' &&
    (family === 'uts' ? hasStaffRole : isAdmin);
  return <StepUpProvider active={active}>{children}</StepUpProvider>;
}
