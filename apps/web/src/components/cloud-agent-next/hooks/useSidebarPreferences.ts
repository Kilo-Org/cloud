'use client';

import { useEffect, useRef, useState } from 'react';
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

const LEGACY_PLATFORM_FILTER_KEY = 'cloud-sessions:platform-filter';

function legacyProjectFilterKey(organizationId: string | null): string {
  return `cloud-sessions:project-filter:${organizationId ?? 'personal'}`;
}

function legacyStorageKeys({ userId, organizationId }: Scope): string[] {
  return [
    LEGACY_PLATFORM_FILTER_KEY,
    legacyProjectFilterKey(organizationId),
    getCollapsedWorkspaceFoldersStorageKey(userId, organizationId ?? undefined),
    getInitializedSmartDoneFoldersStorageKey(userId, organizationId ?? undefined),
  ];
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
  setInitializedSmartDoneFolderIds: ListSetter;
} {
  const [preferences, setPreferences] = useState<SidebarPreferences>(
    () => initial ?? DEFAULT_SIDEBAR_PREFERENCES
  );
  const [migrated, setMigrated] = useState(false);
  const migrationRef = useRef(false);
  const [setters] = useState(() => {
    const setList =
      (key: keyof SidebarPreferences): ListSetter =>
      action =>
        setPreferences(current => ({
          ...current,
          [key]: typeof action === 'function' ? action(current[key]) : action,
        }));
    return {
      setPlatformFilter: setList('platformFilter'),
      setProjectFilter: setList('projectFilter'),
      setCollapsedFolderIds: setList('collapsedFolderIds'),
      setInitializedSmartDoneFolderIds: setList('initializedSmartDoneFolderIds'),
    };
  });

  useEffect(() => {
    // Legacy preferences are migrated once after mount so the first render
    // matches the server. Remove every legacy key so they can never be re-read
    // or override the cookie later. A ref keeps StrictMode re-invocation from
    // losing the migrated state after the keys are gone.
    if (migrationRef.current) return;
    migrationRef.current = true;
    const legacy = consumeLegacyStorage({ userId, organizationId });
    setPreferences(current => applyLegacyMigration(current, initial !== null, legacy));
    setMigrated(true);
  }, [initial, organizationId, userId]);

  useEffect(() => {
    // Wait for migration before writing so defaults never overwrite migrated
    // preferences in the cookie.
    if (!migrated) return;
    writeCloudAgentCookie(
      SIDEBAR_PREFERENCES_COOKIE,
      encodeSidebarPreferences(preferences, userId),
      organizationId
    );
  }, [migrated, organizationId, preferences, userId]);

  return { ...preferences, ...setters };
}

const stringListSchema = z.array(z.string());

type LegacyStoredPreferences = {
  platformFilter: string[] | null;
  projectFilter: string[] | null;
  collapsedFolderIds: string[] | null;
  initializedSmartDoneFolderIds: string[] | null;
};

function readStoredList(key: string): string[] | null {
  if (typeof window === 'undefined') return null;
  try {
    const value = window.localStorage.getItem(key);
    if (value === null) return null;
    const parsed = stringListSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function readCollapsedStoredList(key: string): string[] | null {
  if (typeof window === 'undefined') return null;
  try {
    const value = window.localStorage.getItem(key);
    return value === null ? null : parseCollapsedWorkspaceFolders(value);
  } catch {
    return null;
  }
}

/** Reads the legacy keys and removes them so they are consumed at most once. */
function consumeLegacyStorage(scope: Scope): LegacyStoredPreferences {
  const { userId, organizationId } = scope;
  const legacy: LegacyStoredPreferences = {
    platformFilter: readStoredList(LEGACY_PLATFORM_FILTER_KEY),
    projectFilter: readStoredList(legacyProjectFilterKey(organizationId)),
    collapsedFolderIds: readCollapsedStoredList(
      getCollapsedWorkspaceFoldersStorageKey(userId, organizationId ?? undefined)
    ),
    initializedSmartDoneFolderIds: readStoredList(
      getInitializedSmartDoneFoldersStorageKey(userId, organizationId ?? undefined)
    ),
  };
  if (typeof window !== 'undefined') {
    try {
      for (const key of legacyStorageKeys(scope)) {
        window.localStorage.removeItem(key);
      }
    } catch {
      // Storage can be blocked.
    }
  }
  return legacy;
}

/**
 * Applies legacy localStorage choices after mount. An existing cookie remains
 * authoritative for filters and collapsed folders; legacy smart-done
 * bookkeeping is always merged because older cookies did not contain it.
 */
function applyLegacyMigration(
  current: SidebarPreferences,
  hasCookie: boolean,
  legacy: LegacyStoredPreferences
): SidebarPreferences {
  const legacySmartDoneFolderIds = legacy.initializedSmartDoneFolderIds ?? [];
  if (hasCookie) {
    return {
      ...current,
      initializedSmartDoneFolderIds: [
        ...new Set([...current.initializedSmartDoneFolderIds, ...legacySmartDoneFolderIds]),
      ],
    };
  }
  return {
    platformFilter: legacy.platformFilter ?? DEFAULT_SIDEBAR_PREFERENCES.platformFilter,
    projectFilter: legacy.projectFilter ?? [],
    collapsedFolderIds: legacy.collapsedFolderIds ?? [],
    initializedSmartDoneFolderIds: [...new Set(legacySmartDoneFolderIds)],
  };
}
