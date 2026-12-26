import { describe, expect, it } from '@jest/globals';
import type { SidebarPreferences } from './sidebar-preferences';
import { encodeSidebarPreferences, parseSidebarPreferences } from './sidebar-preferences';

const preferences = {
  platformFilter: ['cloud-agent'],
  projectFilter: ['https://github.com/acme/app'],
  collapsedFolderIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
  initializedSmartDoneFolderIds: ['00000000-0000-4000-8000-000000000002'],
};

// The server reads the cookie value decoded.
function roundTrip(value: SidebarPreferences, writer: string, reader: string) {
  return parseSidebarPreferences(
    decodeURIComponent(encodeSidebarPreferences(value, writer)),
    reader
  );
}

describe('sidebar preferences cookie', () => {
  it('reads back what it wrote for the same user', () => {
    expect(roundTrip(preferences, 'user-1', 'user-1')).toEqual(preferences);
  });

  it('ignores a value written for another user', () => {
    expect(roundTrip(preferences, 'user-1', 'user-2')).toBeNull();
  });

  it('ignores a missing or malformed value', () => {
    expect(parseSidebarPreferences(undefined, 'user-1')).toBeNull();
    expect(parseSidebarPreferences('{not json', 'user-1')).toBeNull();
    expect(parseSidebarPreferences(JSON.stringify({ u: 'user-1', p: 'x' }), 'user-1')).toBeNull();
  });

  it('reads cookies from before the smart-Done field with an empty initialized list', () => {
    const legacy = JSON.stringify({
      u: 'user-1',
      p: preferences.platformFilter,
      r: preferences.projectFilter,
      c: preferences.collapsedFolderIds,
    });
    expect(parseSidebarPreferences(legacy, 'user-1')).toEqual({
      ...preferences,
      initializedSmartDoneFolderIds: [],
    });
  });

  it('encodes the additive smart-Done field without changing older fields', () => {
    const raw = JSON.parse(decodeURIComponent(encodeSidebarPreferences(preferences, 'user-1')));
    expect(raw).toEqual({
      u: 'user-1',
      p: preferences.platformFilter,
      r: preferences.projectFilter,
      c: preferences.collapsedFolderIds,
      i: preferences.initializedSmartDoneFolderIds,
    });
  });

  it('stays under the cookie size and keeps the most recent collapsed folders', () => {
    const collapsedFolderIds = Array.from(
      { length: 60 },
      (_, index) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`
    );
    const projectFilter = Array.from(
      { length: 20 },
      (_, index) => `https://github.com/an-organization-with-a-long-name/repository-${index}`
    );
    const value = { ...preferences, projectFilter, collapsedFolderIds };

    const encoded = encodeSidebarPreferences(value, 'user-1');
    const parsed = parseSidebarPreferences(decodeURIComponent(encoded), 'user-1');

    expect(encoded.length).toBeLessThanOrEqual(3800);
    expect(parsed?.projectFilter).toEqual(projectFilter);
    expect(parsed?.collapsedFolderIds.length).toBeGreaterThan(0);
    expect(collapsedFolderIds.slice(-(parsed?.collapsedFolderIds.length ?? 0))).toEqual(
      parsed?.collapsedFolderIds
    );
  });

  it('drops smart-Done markers for collapsed folders evicted before size trimming', () => {
    const collapsedFolderIds = Array.from(
      { length: 51 },
      (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
    );
    const doneFolderId = collapsedFolderIds[0];
    const value = {
      ...preferences,
      projectFilter: [],
      collapsedFolderIds,
      initializedSmartDoneFolderIds: [doneFolderId],
    };

    const encoded = encodeSidebarPreferences(value, 'user-1');
    const parsed = parseSidebarPreferences(decodeURIComponent(encoded), 'user-1');

    expect(encoded.length).toBeLessThan(3800);
    expect(parsed?.collapsedFolderIds).toEqual(collapsedFolderIds.slice(1));
    expect(parsed?.initializedSmartDoneFolderIds).toEqual([]);
  });

  it('trims collapsed folders and their initialized smart-Done markers together', () => {
    const ids = Array.from(
      { length: 60 },
      (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
    );
    const value = {
      ...preferences,
      collapsedFolderIds: ids,
      initializedSmartDoneFolderIds: ids,
    };

    const encoded = encodeSidebarPreferences(value, 'user-1');
    const parsed = parseSidebarPreferences(decodeURIComponent(encoded), 'user-1');

    expect(encoded.length).toBeLessThanOrEqual(3800);
    expect(parsed?.collapsedFolderIds.length).toBeGreaterThan(0);
    expect(parsed?.initializedSmartDoneFolderIds).toEqual(parsed?.collapsedFolderIds);
  });
});
