import { PENDING_APPROVAL_STATUS } from '@/lib/integrations/core/constants';

export type InstallationQueryData =
  | {
      installed?: boolean;
      installation?: { status?: string | null } | null;
    }
  | undefined;

export function isModelCatalogEnabled(
  installationData: InstallationQueryData,
  isMismatchLanding: boolean,
  isFromAppOutcomeLanding: boolean
): boolean {
  if (isMismatchLanding || isFromAppOutcomeLanding) return false;
  if (installationData === undefined) return true;
  const installation = installationData.installation;
  return Boolean(
    installationData.installed &&
    installation &&
    installation.status !== PENDING_APPROVAL_STATUS.AWAITING_INSTALLATION
  );
}

export function isPendingInstallationCheckEnabled(
  installationData: InstallationQueryData,
  isMismatchLanding: boolean,
  isFromAppOutcomeLanding: boolean
): boolean {
  if (isMismatchLanding || isFromAppOutcomeLanding) return false;
  if (installationData === undefined) return true;
  const installation = installationData.installation;
  const isPendingApproval = installation?.status === PENDING_APPROVAL_STATUS.AWAITING_INSTALLATION;
  return !isPendingApproval && !(installationData.installed && installation);
}

export const RETURN_REFRESH_COALESCE_MS = 500;

export type ReturnRefreshGate = {
  tryBegin(now: number): boolean;
  finish(): void;
};

export function createReturnRefreshGate(
  coalesceMs: number = RETURN_REFRESH_COALESCE_MS
): ReturnRefreshGate {
  let inFlight = false;
  let lastStartedAt = Number.NEGATIVE_INFINITY;
  return {
    tryBegin(now: number): boolean {
      if (inFlight || now - lastStartedAt < coalesceMs) return false;
      inFlight = true;
      lastStartedAt = now;
      return true;
    },
    finish(): void {
      inFlight = false;
    },
  };
}
