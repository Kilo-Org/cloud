/**
 * An IAM Identity Center user has no AWS console session until they open one from their access
 * portal. The portal's console shortcut signs in to one account and role, then opens a console
 * page, so one link replaces the separate sign-in step.
 */
const PORTAL_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.awsapps\.com$/;
const ROLE_NAME = /^[\w+=,.@-]{1,64}$/;

export const AWS_ACCESS_PORTAL_LEGACY_STORAGE_KEY = 'cloud-agent:aws-access-portal';

/** Removes the pre-scoping portal entry as soon as the client boots. */
export function clearLegacyAwsAccessPortalStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(AWS_ACCESS_PORTAL_LEGACY_STORAGE_KEY);
  } catch (error) {
    console.warn(
      `Error removing localStorage key “${AWS_ACCESS_PORTAL_LEGACY_STORAGE_KEY}”:`,
      error
    );
  }
}

/** The portal start URL, or null when the input is not an AWS access portal URL. */
export function awsAccessPortalStartUrl(input: string): string | null {
  const value = input.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (!PORTAL_HOST.test(url.hostname)) return null;
  if (url.pathname !== '/start' && !url.pathname.startsWith('/start/')) return null;
  return `https://${url.hostname}/start`;
}

/** The role name as the portal shows it, such as AdministratorAccess, or null. */
export function awsAccessPortalRoleName(input: string): string | null {
  const value = input.trim();
  return ROLE_NAME.test(value) ? value : null;
}

/** The console shortcut that signs in and then opens `destination`, or null for invalid input. */
export function awsAccessPortalLink(input: {
  portalUrl: string;
  roleName: string;
  accountId: string;
  destination: string;
}): string | null {
  const start = awsAccessPortalStartUrl(input.portalUrl);
  const roleName = awsAccessPortalRoleName(input.roleName);
  if (!start || !roleName || !/^\d{12}$/.test(input.accountId)) return null;
  return `${start}/#/console?account_id=${input.accountId}&role_name=${encodeURIComponent(roleName)}&destination=${encodeURIComponent(input.destination)}`;
}
