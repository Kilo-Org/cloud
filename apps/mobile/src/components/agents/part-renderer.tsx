import { type MessageInfo, type Part, type StoredMessage } from '@kilocode/cloud-agent-sdk';
import { memo } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { cloudAgentFileLabel } from '@kilocode/app-shared/cloud-agent';
import { formatNumber } from '@/lib/format';

import { type RemoteMcpToolView } from '@/lib/chat/remote-mcp-state';
import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';

import { CompactionSeparator } from './compaction-separator';
import { FilePartRenderer } from './file-part-renderer';
import { MessageErrorBoundary } from './message-error-boundary';
import { partRendersContent } from './message-visibility';
import {
  isCompactionPart,
  isFilePart,
  isPartStreaming,
  isPatchPart,
  isReasoningPart,
  isSubtaskPart,
  isTextPart,
  isToolPart,
} from './part-types';
import { ReasoningPartRenderer } from './reasoning-part-renderer';
import { SubtaskPartRenderer } from './subtask-part-renderer';
import { TextPartRenderer } from './text-part-renderer';
import { ToolPartRenderer } from './tool-part-renderer';
import { type OpenChildSession } from './child-session-section';

// Matches PATCH_FILE_CAP in tool-patch-model.ts without importing the diff parser.
const PATCH_SUMMARY_MAX_FILES = 50;

type PartRendererProps = {
  part: Part;
  messageInfo?: MessageInfo;
  isStreaming?: boolean;
  getChildMessages?: (sessionId: string) => StoredMessage[];
  defaultReasoningExpanded?: boolean;
  onOpenChildSession?: OpenChildSession;
  modelOptions?: SessionModelOption[];
  resolveRemoteMcpView?: (toolName: string, callId: string) => RemoteMcpToolView | undefined;
};

function renderNestedPart(props: PartRendererProps) {
  return <PartRenderer {...props} />;
}

function PartRendererImpl({
  part,
  messageInfo,
  isStreaming,
  getChildMessages,
  defaultReasoningExpanded,
  onOpenChildSession,
  modelOptions,
  resolveRemoteMcpView,
}: Readonly<PartRendererProps>) {
  const { t } = useTranslation();
  if (!partRendersContent(part)) {
    return null;
  }
  if (isTextPart(part)) {
    return (
      <MessageErrorBoundary>
        <TextPartRenderer text={part.text} />
      </MessageErrorBoundary>
    );
  }
  if (isToolPart(part)) {
    return (
      <MessageErrorBoundary>
        <ToolPartRenderer
          part={part}
          getChildMessages={getChildMessages}
          renderPart={renderNestedPart}
          onOpenChildSession={onOpenChildSession}
          modelOptions={modelOptions}
          resolveRemoteMcpView={resolveRemoteMcpView}
        />
      </MessageErrorBoundary>
    );
  }
  if (isReasoningPart(part)) {
    return (
      <MessageErrorBoundary>
        <ReasoningPartRenderer
          partId={part.id}
          text={part.text}
          isStreaming={isStreaming && isPartStreaming(part)}
          defaultExpanded={defaultReasoningExpanded}
        />
      </MessageErrorBoundary>
    );
  }
  if (isFilePart(part)) {
    return (
      <MessageErrorBoundary>
        <FilePartRenderer part={part} />
      </MessageErrorBoundary>
    );
  }
  if (isCompactionPart(part)) {
    return <CompactionSeparator info={messageInfo} isStreaming={isStreaming} />;
  }
  if (isSubtaskPart(part)) {
    return (
      <MessageErrorBoundary>
        <SubtaskPartRenderer part={part} />
      </MessageErrorBoundary>
    );
  }
  // Standalone PatchPart (`type: 'patch'`) carries only file paths — no diff
  // text — so the diff engine cannot apply. The web renderer renders null for
  // it (apps/web/src/components/cloud-agent-next/PartRenderer.tsx:398-404).
  // If OpenCode ever ships diff text on the part, render it through `DiffLine`.
  if (isPatchPart(part)) {
    const fileCount = part.files.length;
    const truncated = fileCount > PATCH_SUMMARY_MAX_FILES;
    const visibleFiles = truncated ? part.files.slice(0, PATCH_SUMMARY_MAX_FILES) : part.files;
    const summary = t('agentChat.partRenderer.updatedFileCount', {
      count: fileCount,
      displayCount: formatNumber(fileCount, i18n.language),
    });
    return (
      <MessageErrorBoundary>
        <View className="my-1 gap-1">
          <Text className="text-xs text-muted-foreground">{summary}</Text>
          {visibleFiles.map((file, index) => (
            <Text
              key={`${index}:${file}`}
              className="font-mono text-xs text-muted-foreground"
              numberOfLines={1}
              ellipsizeMode="middle"
            >
              {cloudAgentFileLabel(file)}
            </Text>
          ))}
          {truncated ? (
            <Text
              accessibilityLabel={t('common.contentTruncated')}
              className="text-xs text-muted-foreground"
            >
              {t('common.truncated')}
            </Text>
          ) : null}
        </View>
      </MessageErrorBoundary>
    );
  }
  // step-start, step-finish, snapshot, agent, retry — not rendered
  return null;
}

function arePartRendererPropsEqual(
  prev: Readonly<PartRendererProps>,
  next: Readonly<PartRendererProps>
): boolean {
  if (prev.part !== next.part) {
    return false;
  }
  const { part } = prev;
  if (isCompactionPart(part)) {
    return prev.messageInfo === next.messageInfo && prev.isStreaming === next.isStreaming;
  }
  if (isReasoningPart(part)) {
    const prevPartStreaming = Boolean(prev.isStreaming) && isPartStreaming(part);
    const nextPartStreaming = Boolean(next.isStreaming) && isPartStreaming(part);
    return (
      prevPartStreaming === nextPartStreaming &&
      prev.defaultReasoningExpanded === next.defaultReasoningExpanded
    );
  }
  if (isToolPart(part)) {
    return (
      prev.getChildMessages === next.getChildMessages &&
      prev.onOpenChildSession === next.onOpenChildSession &&
      prev.modelOptions === next.modelOptions &&
      prev.resolveRemoteMcpView === next.resolveRemoteMcpView
    );
  }
  return true;
}

export const PartRenderer = memo(PartRendererImpl, arePartRendererPropsEqual);
