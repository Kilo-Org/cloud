import * as z from 'zod';
import { parseCloudAgentCookie } from './cloud-agent-cookie';
import { DEFAULT_SIDEBAR_PLATFORM_FILTER } from './hooks/sidebar-queries';

/**
 * The sidebar choices the server renders with. They are kept in a cookie on the
 * Cloud Agent routes of one account (personal or one organization), so the first
 * HTML already shows the filtered rows and the collapsed folders.
 */
export type SidebarPreferences = {
  platformFilter: string[];
  projectFilter: string[];
  collapsedFolderIds: string[];
  initializedSmartDoneFolderIds: string[];
};

export const SIDEBAR_PREFERENCES_COOKIE = 'cloud-agent-sidebar';

const MAX_FILTER_ITEMS = 20;
const MAX_COLLAPSED_FOLDERS = 50;
// A browser ignores a cookie over 4 KB and keeps the old value.
const MAX_ENCODED_LENGTH = 3800;

export const DEFAULT_SIDEBAR_PREFERENCES: SidebarPreferences = {
  platformFilter: DEFAULT_SIDEBAR_PLATFORM_FILTER,
  projectFilter: [],
  collapsedFolderIds: [],
  initializedSmartDoneFolderIds: [],
};

const storedSchema = z.object({
  u: z.string(),
  p: z.array(z.string()).max(MAX_FILTER_ITEMS),
  r: z.array(z.string()).max(MAX_FILTER_ITEMS),
  c: z.array(z.string()).max(MAX_COLLAPSED_FOLDERS),
  // Added after the first cookie version; older cookies parse with an empty list.
  i: z.array(z.string()).max(MAX_COLLAPSED_FOLDERS).optional(),
});

/** The stored choices, or null when the cookie is missing, malformed or another user's. */
export function parseSidebarPreferences(
  value: string | undefined,
  userId: string
): SidebarPreferences | null {
  const stored = parseCloudAgentCookie(value, userId, storedSchema);
  return stored
    ? {
        platformFilter: stored.p,
        projectFilter: stored.r,
        collapsedFolderIds: stored.c,
        initializedSmartDoneFolderIds: stored.i ?? [],
      }
    : null;
}

/**
 * The encoded cookie value. When the choices do not fit, the oldest collapsed
 * folders and their smart-Done markers, then the oldest smart-Done markers, then
 * the last project filters are left out.
 */
export function encodeSidebarPreferences(preferences: SidebarPreferences, userId: string): string {
  const evictedCollapsedFolderIds = new Set(
    preferences.collapsedFolderIds.slice(0, -MAX_COLLAPSED_FOLDERS)
  );
  const platformFilter = preferences.platformFilter.slice(0, MAX_FILTER_ITEMS);
  let projectFilter = preferences.projectFilter.slice(0, MAX_FILTER_ITEMS);
  let collapsedFolderIds = preferences.collapsedFolderIds.slice(-MAX_COLLAPSED_FOLDERS);
  let initializedSmartDoneFolderIds = preferences.initializedSmartDoneFolderIds
    .slice(-MAX_COLLAPSED_FOLDERS)
    .filter(id => !evictedCollapsedFolderIds.has(id));
  const encode = () =>
    encodeURIComponent(
      JSON.stringify({
        u: userId,
        p: platformFilter,
        r: projectFilter,
        c: collapsedFolderIds,
        i: initializedSmartDoneFolderIds,
      })
    );
  let value = encode();
  while (value.length > MAX_ENCODED_LENGTH) {
    if (collapsedFolderIds.length > 0) {
      const evictedId = collapsedFolderIds[0];
      collapsedFolderIds = collapsedFolderIds.slice(1);
      initializedSmartDoneFolderIds = initializedSmartDoneFolderIds.filter(id => id !== evictedId);
    } else if (initializedSmartDoneFolderIds.length > 0) {
      initializedSmartDoneFolderIds = initializedSmartDoneFolderIds.slice(1);
    } else if (projectFilter.length > 0) {
      projectFilter = projectFilter.slice(0, -1);
    } else break;
    value = encode();
  }
  return value;
}
