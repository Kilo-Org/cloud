'use client';

import { useCallback, useEffect, useState } from 'react';
import type { SetStateAction } from 'react';
import * as z from 'zod';
import { writeCloudAgentCookie } from '../cloud-agent-cookie';
import {
  DEFAULT_SIDEBAR_PREFERENCES,
  SIDEBAR_PREFERENCES_COOKIE,
  encodeSidebarPreferences,
} from '../sidebar-preferences';
import type { SidebarPreferences } from '../sidebar-preferences';
import {
  getCollapsedWorkspaceFoldersStorageKey,
  getInitializedSmartDoneFoldersStorageKey,
  parseCollapsedWorkspaceFolders,
} from '../workspace-folders';

type ListSetter = (action: SetStateAction<string[]>) => void;
type Scope = { userId: string; organizationId: string | null };
type PreferenceState = {
  preferences: SidebarPreferences;
  shouldWrite: boolean;
};
type LegacyPreferences = {
  platformFilter: string[] | null;
  projectFilter: string[] | null;
  collapsedFolderIds: string[] | null;
  initializedSmartDoneFolderIds: string[] | null;
};

const LEGACY_PLATFORM_FILTER_KEY = 'cloud-sessions:platform-filter';

function legacyProjectFilterKey(organizationId: string | null): string {
  return `cloud-sessions:project-filter:${organizationId ?? 'personal'}`;
}

/**
 * The sidebar choices, starting from what the server rendered with. Each change
 * is written to the cookie the server reads on the next load.
 */
export function useSidebarPreferences(
  initial: SidebarPreferences | null,
  { userId, organizationId }: Scope
): SidebarPreferences & {
  setPlatformFilter: ListSetter;
  setProjectFilter: ListSetter;
  setCollapsedFolderIds: ListSetter;
  collapseSmartDoneFolders: (folderIds: readonly string[]) => void;
} {
  const [state, setState] = useState<PreferenceState>(() => ({
    preferences: initial ?? DEFAULT_SIDEBAR_PREFERENCES,
    shouldWrite: false,
  }));
  const { preferences, shouldWrite } = state;
  const [hadCookie] = useState(initial !== null);
  const [initialScope] = useState<Scope>(() => ({ userId, organizationId }));
  const [setters] = useState(() => {
    const setList =
      (key: keyof SidebarPreferences): ListSetter =>
      action =>
        setState(current => ({
          preferences: {
            ...current.preferences,
            [key]: typeof action === 'function' ? action(current.preferences[key]) : action,
          },
          shouldWrite: true,
        }));
    return {
      setPlatformFilter: setList('platformFilter'),
      setProjectFilter: setList('projectFilter'),
      setCollapsedFolderIds: setList('collapsedFolderIds'),
    };
  });
  const collapseSmartDoneFolders = useCallback((folderIds: readonly string[]) => {
    setState(current => {
      const unseen = folderIds.filter(
        id => !current.preferences.initializedSmartDoneFolderIds.includes(id)
      );
      if (unseen.length === 0) return current;
      return {
        preferences: {
          ...current.preferences,
          collapsedFolderIds: [...new Set([...current.preferences.collapsedFolderIds, ...unseen])],
          initializedSmartDoneFolderIds: [
            ...new Set([...current.preferences.initializedSmartDoneFolderIds, ...unseen]),
          ],
        },
        shouldWrite: true,
      };
    });
  }, []);

  useEffect(() => {
    // Move pre-cookie choices into this account's cookie once, then drop them so
    // they cannot revive stale values or leak into another account later.
    const legacy = readAndRemoveLegacyPreferences(initialScope);
    if (!legacy) return;
    setState(current => {
      const merged = mergeLegacyPreferences(current.preferences, legacy, hadCookie);
      if (merged === current.preferences) return current;
      return { preferences: merged, shouldWrite: true };
    });
  }, [hadCookie, initialScope]);

  useEffect(() => {
    if (!shouldWrite) return;
    writeCloudAgentCookie(
      SIDEBAR_PREFERENCES_COOKIE,
      encodeSidebarPreferences(preferences, userId),
      organizationId
    );
  }, [organizationId, preferences, shouldWrite, userId]);

  return { ...preferences, ...setters, collapseSmartDoneFolders };
}

const stringListSchema = z.array(z.string());

function parseStoredList(value: string | null): string[] | null {
  if (value === null) return null;
  try {
    const parsed = stringListSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Reads and deletes the choices kept in `localStorage` before the cookie. */
function readAndRemoveLegacyPreferences({
  userId,
  organizationId,
}: Scope): LegacyPreferences | null {
  if (typeof window === 'undefined') return null;
  const keys = {
    platformFilter: LEGACY_PLATFORM_FILTER_KEY,
    projectFilter: legacyProjectFilterKey(organizationId),
    collapsedFolderIds: getCollapsedWorkspaceFoldersStorageKey(userId, organizationId ?? undefined),
    initializedSmartDoneFolderIds: getInitializedSmartDoneFoldersStorageKey(
      userId,
      organizationId ?? undefined
    ),
  };
  try {
    const storage = window.localStorage;
    const platformFilter = parseStoredList(storage.getItem(keys.platformFilter));
    const projectFilter = parseStoredList(storage.getItem(keys.projectFilter));
    const collapsedRaw = storage.getItem(keys.collapsedFolderIds);
    const collapsedFolderIds =
      collapsedRaw === null ? null : parseCollapsedWorkspaceFolders(collapsedRaw);
    const initializedSmartDoneFolderIds = parseStoredList(
      storage.getItem(keys.initializedSmartDoneFolderIds)
    );
    const found =
      platformFilter !== null ||
      projectFilter !== null ||
      collapsedRaw !== null ||
      initializedSmartDoneFolderIds !== null;
    for (const key of Object.values(keys)) storage.removeItem(key);
    if (!found) return null;
    return { platformFilter, projectFilter, collapsedFolderIds, initializedSmartDoneFolderIds };
  } catch {
    return null;
  }
}

function mergeList(current: string[], incoming: string[] | null): string[] {
  if (!incoming || incoming.length === 0) return current;
  const additions = incoming.filter(id => !current.includes(id));
  return additions.length === 0 ? current : [...current, ...additions];
}

function mergeLegacyPreferences(
  current: SidebarPreferences,
  legacy: LegacyPreferences,
  hadCookie: boolean
): SidebarPreferences {
  if (!hadCookie) {
    return {
      platformFilter: legacy.platformFilter ?? current.platformFilter,
      projectFilter: legacy.projectFilter ?? current.projectFilter,
      collapsedFolderIds: legacy.collapsedFolderIds ?? current.collapsedFolderIds,
      initializedSmartDoneFolderIds:
        legacy.initializedSmartDoneFolderIds ?? current.initializedSmartDoneFolderIds,
    };
  }
  const initializedSmartDoneFolderIds = mergeList(
    current.initializedSmartDoneFolderIds,
    legacy.initializedSmartDoneFolderIds
  );
  if (initializedSmartDoneFolderIds === current.initializedSmartDoneFolderIds) return current;
  return { ...current, initializedSmartDoneFolderIds };
}
