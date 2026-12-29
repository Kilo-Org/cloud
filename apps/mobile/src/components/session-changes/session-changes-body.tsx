// The content area of a session's changes screen: the opened file, or the
// changed-file list — the saved capture's list, or the read-only session diff
// for a session with no Cloud Agent.

import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { PrDiffFileListLoading } from '@/components/pr-review/diff/pr-diff-file-list-loading';
import { QueryError } from '@/components/query-error';
import { SessionChangesFileList } from '@/components/session-changes/session-changes-file-list';
import { SessionChangesFileView } from '@/components/session-changes/session-changes-file-view';
import { SessionDiffFileList } from '@/components/session-changes/session-diff-file-list';
import { AlertTriangle, FileDiff, GitBranch, UserRound } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatNumber } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { type PrReviewFile } from '@/lib/pr-review/diff/pr-review-file-types';
import { useSideInsetStyle } from '@/lib/screen-insets';
import {
  getSessionChangesComparisonMeta,
  type SessionChangesComparisonMeta,
} from '@/lib/session-changes';
import {
  type SessionChangesFile,
  type SessionChangesFilePatch,
  type SessionChangesReviewLine,
  type SessionChangesSnapshot,
} from '@/lib/session-changes-review';
import { type WorktreeReviewComment } from '@kilocode/app-shared/worktree-review';

type SessionChangesBodyProps = {
  sessionPending: boolean;
  sessionFailed: boolean;
  onRetrySession: () => void;
  readOnly: boolean;
  legacyFiles: PrReviewFile[] | null;
  legacyTooLarge: boolean;
  legacyUnavailable: boolean;
  legacyPending: boolean;
  legacyFailed: boolean;
  legacyReauthorizationRequired: boolean;
  reauthorizing: boolean;
  reauthorizeError: string | null;
  onReauthorize: () => void | Promise<void>;
  onRetryLegacy: () => void;
  changesPending: boolean;
  changesFailed: boolean;
  onRetryChanges: () => void;
  files: SessionChangesFile[];
  truncated: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  openFile: SessionChangesFile | null;
  onOpenFile: (file: SessionChangesFile) => void;
  patchState: SessionChangesFilePatch | null;
  filePending: boolean;
  fileFailed: boolean;
  commentsForFile: WorktreeReviewComment[];
  commentsDisabledReason: string | undefined;
  onTapLine: (line: SessionChangesReviewLine) => void;
  onRetryFile: () => void;
  snapshot?: SessionChangesSnapshot | null;
  comparisonMeta?: SessionChangesComparisonMeta;
};

function ReadOnlyNotice() {
  const { t } = useTranslation();
  // The band is full-bleed: the fill and the divider sit on the wrapper that
  // takes the side inset, so padding paints under them and the strip beside a
  // landscape cutout keeps the band's color. The inner bar keeps `px-4` so the
  // paragraph still starts at its own page gutter — inline padding on the
  // wrapper would replace that gutter.
  const sideInsetStyle = useSideInsetStyle();
  return (
    <View className="border-b border-hair-soft bg-secondary" style={sideInsetStyle}>
      <View className="px-4 py-2">
        <Text variant="muted" className="text-xs" testID="session-changes-read-only">
          {t('agentChat.sessionChanges.readOnlyReason')}
        </Text>
      </View>
    </View>
  );
}

function SessionChangesComparisonMetaBar({
  meta,
}: Readonly<{ meta: SessionChangesComparisonMeta }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const sideInsetStyle = useSideInsetStyle();
  const hasSummary = meta.repositoryCount !== null || meta.baseRef !== null;
  if (!hasSummary && meta.baseRefFallback === null) {
    return null;
  }
  let summary: string | null = null;
  if (meta.repositoryCount !== null) {
    const count = meta.repositoryCount;
    summary = t('agentChat.sessionChanges.repositoryCount', {
      count,
      displayCount: formatNumber(count, i18n.language),
    });
    if (count === 2) {
      // A dual form that inflects the noun itself ("مستودعان") already names
      // the count, so repeating the numeral beside it reads awkwardly in RTL.
      const dual = t('agentChat.sessionChanges.repositoryCount', {
        count,
        displayCount: '',
      }).trim();
      const plural = t('agentChat.sessionChanges.repositoryCount', {
        count: 3,
        displayCount: '',
      }).trim();
      if (dual !== plural) {
        summary = dual;
      }
    }
  } else if (meta.baseRef !== null) {
    summary = t('agentChat.sessionChanges.baseBranch', {
      branch: isolateLtrBidiText(meta.baseRef),
    });
  }
  return (
    <View
      className="border-b border-hair-soft bg-secondary"
      style={sideInsetStyle}
      testID="session-changes-comparison-meta"
    >
      <View className="gap-1 px-4 py-2">
        {summary === null ? null : (
          <View className="flex-row items-center gap-2">
            <GitBranch size={14} color={colors.mutedForeground} />
            <Text
              variant="caption"
              numberOfLines={2}
              className="flex-1"
              testID="session-changes-comparison-meta-summary"
            >
              {summary}
            </Text>
          </View>
        )}
        {meta.baseRefFallback === null ? null : (
          <View
            className="flex-row items-center gap-2 rounded-md border border-warn-tile-border bg-warn-tile-bg px-2 py-1"
            accessibilityLiveRegion="polite"
            testID="session-changes-comparison-meta-fallback"
          >
            <AlertTriangle size={14} color={colors.warn} />
            <Text className="min-w-0 flex-1 text-xs text-warn">
              {t('agentChat.sessionChanges.baseRefFallback', {
                requested: isolateLtrBidiText(meta.baseRefFallback.requested),
                used: isolateLtrBidiText(meta.baseRefFallback.used),
              })}
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

export function SessionChangesBody(props: Readonly<SessionChangesBodyProps>) {
  const { t } = useTranslation();
  if (props.sessionPending) {
    return <PrDiffFileListLoading />;
  }
  if (props.sessionFailed) {
    return <QueryError variant="server" onRetry={props.onRetrySession} />;
  }
  if (props.openFile !== null) {
    return (
      <SessionChangesFileView
        path={props.openFile.path}
        patchState={props.patchState}
        comments={props.commentsForFile}
        isPending={props.filePending}
        isError={props.fileFailed}
        refreshing={props.refreshing}
        onRefresh={props.onRefresh}
        onRetry={props.onRetryFile}
        onTapLine={props.onTapLine}
        commentsDisabledReason={props.commentsDisabledReason}
      />
    );
  }
  if (props.readOnly) {
    if (props.legacyPending) {
      return <PrDiffFileListLoading />;
    }
    if (props.legacyReauthorizationRequired) {
      return (
        <EmptyState
          icon={FileDiff}
          title={t('login.sessionEnded')}
          description={props.reauthorizeError ?? undefined}
          action={
            <StateAction
              icon={UserRound}
              label={t('modelChat.mcpOAuth.signIn')}
              loading={props.reauthorizing}
              disabled={props.reauthorizing}
              onPress={() => {
                void props.onReauthorize();
              }}
            />
          }
        />
      );
    }
    if (props.legacyFailed) {
      return <QueryError variant="server" onRetry={props.onRetryLegacy} />;
    }
    if (props.legacyTooLarge) {
      return <EmptyState icon={FileDiff} title={t('agentChat.sessionChanges.tooLarge')} />;
    }
    if (props.legacyUnavailable) {
      return <EmptyState icon={FileDiff} title={t('agentChat.modelSelector.unavailable')} />;
    }
    if (props.legacyFiles !== null && props.legacyFiles.length > 0) {
      return (
        <View className="flex-1">
          <ReadOnlyNotice />
          <SessionDiffFileList files={props.legacyFiles} />
        </View>
      );
    }
    return (
      <View className="flex-1">
        <ReadOnlyNotice />
        <EmptyState icon={FileDiff} title={t('agentChat.sessionChanges.empty')} />
      </View>
    );
  }
  if (props.changesPending) {
    return <PrDiffFileListLoading />;
  }
  if (props.changesFailed) {
    return <QueryError variant="server" onRetry={props.onRetryChanges} />;
  }
  const comparisonMeta = props.comparisonMeta ?? getSessionChangesComparisonMeta(props.snapshot);
  const metaBar = <SessionChangesComparisonMetaBar meta={comparisonMeta} />;
  if (props.files.length === 0) {
    return (
      <View className="flex-1">
        {metaBar}
        <EmptyState icon={FileDiff} title={t('agentChat.sessionChanges.empty')} />
      </View>
    );
  }
  return (
    <View className="flex-1">
      {metaBar}
      <SessionChangesFileList
        files={props.files}
        truncated={props.truncated}
        refreshing={props.refreshing}
        onRefresh={props.onRefresh}
        onOpen={props.onOpenFile}
      />
    </View>
  );
}
