import { describe, expect, it } from 'vitest';

import {
  selectShareCliSpawnRows,
  type ShareCliSpawnRow,
  shouldCommitShareSpawnReady,
  shouldFetchShareCliInstances,
} from './share-cli-spawn';

function instance(
  overrides: Partial<ShareCliSpawnRow> & Pick<ShareCliSpawnRow, 'connectionId'>
): ShareCliSpawnRow {
  return {
    name: 'laptop',
    projectName: 'kilo',
    kind: 'cli',
    startedAt: null,
    gitBranch: null,
    ...overrides,
  };
}

const ROWS: readonly ShareCliSpawnRow[] = [
  instance({ connectionId: 'conn-1', name: 'MacBook', projectName: 'cloud' }),
  instance({
    connectionId: 'conn-2',
    name: 'Studio',
    projectName: 'mobile',
    kind: 'remote',
    startedAt: '2026-08-28T19:30:00.123Z',
    gitBranch: 'feature/share',
    capabilities: { attachments: true, sessionClone: true },
  }),
];

describe('shouldFetchShareCliInstances', () => {
  it('allows a personal account once org context is loaded and New session is shown', () => {
    expect(
      shouldFetchShareCliInstances({
        organizationId: null,
        orgLoaded: true,
        gateShowsNewSession: true,
      })
    ).toBe(true);
  });

  it('is false while org context is still loading', () => {
    expect(
      shouldFetchShareCliInstances({
        organizationId: null,
        orgLoaded: false,
        gateShowsNewSession: true,
      })
    ).toBe(false);
  });

  it('is false when an organization id is present', () => {
    expect(
      shouldFetchShareCliInstances({
        organizationId: 'org-1',
        orgLoaded: true,
        gateShowsNewSession: true,
      })
    ).toBe(false);
  });

  it('is false when the gate does not show New session', () => {
    expect(
      shouldFetchShareCliInstances({
        organizationId: null,
        orgLoaded: true,
        gateShowsNewSession: false,
      })
    ).toBe(false);
  });
});

describe('selectShareCliSpawnRows', () => {
  it('returns no rows when there are no instances', () => {
    expect(
      selectShareCliSpawnRows({
        instances: [],
        organizationId: null,
        orgLoaded: true,
        gateShowsNewSession: true,
      })
    ).toEqual([]);
  });

  it('returns no rows when an organization id is present', () => {
    expect(
      selectShareCliSpawnRows({
        instances: ROWS,
        organizationId: 'org-1',
        orgLoaded: true,
        gateShowsNewSession: true,
      })
    ).toEqual([]);
  });

  it('returns rows for a personal account once org context is loaded', () => {
    expect(
      selectShareCliSpawnRows({
        instances: ROWS,
        organizationId: null,
        orgLoaded: true,
        gateShowsNewSession: true,
      })
    ).toEqual(ROWS);
  });

  it('returns no rows while org context is still loading (null is not yet personal)', () => {
    expect(
      selectShareCliSpawnRows({
        instances: ROWS,
        organizationId: null,
        orgLoaded: false,
        gateShowsNewSession: true,
      })
    ).toEqual([]);
  });

  it('returns no rows in a terminal gate state (New-session row hidden)', () => {
    expect(
      selectShareCliSpawnRows({
        instances: ROWS,
        organizationId: null,
        orgLoaded: true,
        gateShowsNewSession: false,
      })
    ).toEqual([]);
  });
});

describe('shouldCommitShareSpawnReady', () => {
  it('is false when a share already committed (commit race)', () => {
    expect(
      shouldCommitShareSpawnReady({
        committedShareId: 'share-1',
        payloadStillStaged: true,
      })
    ).toBe(false);
  });

  it('is false when the payload was cleared mid-spawn (dismiss/unmount)', () => {
    expect(
      shouldCommitShareSpawnReady({
        committedShareId: null,
        payloadStillStaged: false,
      })
    ).toBe(false);
  });

  it('is true when nothing committed and the payload is still staged', () => {
    expect(
      shouldCommitShareSpawnReady({
        committedShareId: null,
        payloadStillStaged: true,
      })
    ).toBe(true);
  });

  it('is false when both committed and payload already gone', () => {
    expect(
      shouldCommitShareSpawnReady({
        committedShareId: 'share-1',
        payloadStillStaged: false,
      })
    ).toBe(false);
  });
});
