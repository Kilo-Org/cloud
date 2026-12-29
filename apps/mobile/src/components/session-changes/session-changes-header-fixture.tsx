// Development-only renderer for the Session Changes comparison metadata and
// fallback notice states. Each design-gate link opens one fixed state without a
// backend or a live session.

import { type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';
import { SessionChangesBody } from '@/components/session-changes/session-changes-body';
import { type SessionChangesSnapshot } from '@/lib/session-changes-review';

export type SessionChangesHeaderFixtureState =
  | 'base-branch'
  | 'multi-repo'
  | 'fallback'
  | 'empty-fallback';

const FIXTURE_STATES = ['base-branch', 'multi-repo', 'fallback', 'empty-fallback'] as const;

export function isSessionChangesHeaderFixtureState(
  value: string | undefined
): value is SessionChangesHeaderFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const MERGE_BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

const FILE: SessionChangesSnapshot['files'][number] = {
  path: 'src/app.ts',
  status: 'modified',
  additions: 3,
  deletions: 1,
  tracked: true,
  binary: false,
  countsComplete: true,
  revision: 4,
};

function comparison(baseRef: string, baseRefFallback?: { requested: string; used: string }) {
  return {
    baseRef,
    mergeBase: MERGE_BASE,
    head: HEAD,
    ...(baseRefFallback === undefined ? {} : { baseRefFallback }),
  };
}

function snapshotFor(state: SessionChangesHeaderFixtureState): SessionChangesSnapshot {
  const base = {
    schemaVersion: 2 as const,
    capturedAt: '2026-11-12T10:00:00.000Z',
    revision: 4,
    truncated: false,
  };
  const snapshots = {
    'multi-repo': {
      ...base,
      comparison: comparison('main'),
      repositories: [
        {
          path: 'api',
          repoFullName: 'acme/api',
          comparison: comparison('main'),
          truncated: false,
        },
        {
          path: 'web',
          repoFullName: 'acme/web',
          comparison: comparison('main'),
          truncated: false,
        },
      ],
      files: [FILE],
    },
    fallback: {
      ...base,
      comparison: comparison('main', { requested: 'release/old', used: 'main' }),
      files: [FILE],
    },
    'empty-fallback': {
      ...base,
      comparison: comparison('main', { requested: 'release/old', used: 'main' }),
      files: [],
    },
    'base-branch': {
      ...base,
      comparison: comparison('refs/remotes/origin/feature/a'),
      files: [FILE],
    },
  } satisfies Record<SessionChangesHeaderFixtureState, SessionChangesSnapshot>;
  return snapshots[state];
}

function noop() {
  // The fixture never mutates review or file state.
}

function bodyProps(snapshot: SessionChangesSnapshot): ComponentProps<typeof SessionChangesBody> {
  return {
    sessionPending: false,
    sessionFailed: false,
    onRetrySession: noop,
    readOnly: false,
    legacyFiles: null,
    legacyTooLarge: false,
    legacyUnavailable: false,
    legacyPending: false,
    legacyFailed: false,
    legacyReauthorizationRequired: false,
    reauthorizing: false,
    reauthorizeError: null,
    onReauthorize: noop,
    onRetryLegacy: noop,
    changesPending: false,
    changesFailed: false,
    onRetryChanges: noop,
    files: snapshot.files,
    truncated: snapshot.truncated,
    snapshot,
    refreshing: false,
    onRefresh: noop,
    openFile: null,
    onOpenFile: noop,
    patchState: null,
    filePending: false,
    fileFailed: false,
    commentsForFile: [],
    commentsDisabledReason: undefined,
    onTapLine: noop,
    onRetryFile: noop,
  };
}

export function SessionChangesHeaderFixture({
  state,
}: Readonly<{ state: SessionChangesHeaderFixtureState }>) {
  const { t } = useTranslation();
  const snapshot = snapshotFor(state);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.changes')} />
      <SessionChangesBody {...bodyProps(snapshot)} />
    </View>
  );
}
