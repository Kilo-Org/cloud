import { type OlderMessagesError, type StoredMessage } from '@kilocode/cloud-agent-sdk';
import { type ListRenderItem } from '@shopify/flash-list';
import { useTranslation } from 'react-i18next';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { MessageCircle } from '@/components/ui/icons';
import { isTerminalTrpcCode, readTrpcErrorField, trpcErrorVariant } from '@/lib/trpc-error';

import { MessageBubble } from './message-bubble';
import { PartDetailSheetHost } from './part-detail-sheet-host';
import { SessionMessageList } from './session-message-list';
import { SessionSkeletonMessages } from './session-detail-skeleton';
import { ToolAttachmentSessionContext } from './tool-attachment-session-context';
import { UntrustedTranscriptContext } from './untrusted-transcript-context';

// Message rows carry no preview state, so the renderer lives at module scope
// and is never recreated per render — the same contract as `quick-chat-screen`.
const renderItem: ListRenderItem<StoredMessage> = ({ item }) => <MessageBubble message={item} />;

/** Default loader for callers whose preview never pages older history. */
function noopLoadOlderMessages(): void {
  // Intentionally empty — `hasOlderMessages` defaults to false.
}

export type SessionPreviewTranscriptState = {
  sessionId: string;
  messages: readonly StoredMessage[];
  isLoading: boolean;
  isError: boolean;
  /** The failed read's error; undefined before the first failure. */
  error: unknown;
  onRetry: () => void;
  /**
   * True when the transcript comes from a public share link. Authenticated
   * lookups (attachment presigning, tool-summary translation, and viewer-owned
   * attachment caches) stay off inside the subtree.
   */
  untrusted?: boolean;
  /**
   * Where an empty transcript sits. The default `'static'` keeps the card's
   * reserved layout, so the state cannot move the card it renders in; `'center'`
   * is for a caller whose transcript is the whole surface below a screen header,
   * and lets the state centre itself in the free space below that header.
   */
  emptyPlacement?: 'center' | 'static';
  /** True when an older transcript page can be requested. */
  hasOlderMessages?: boolean;
  /** True while an older transcript page is in flight. */
  isLoadingOlderMessages?: boolean;
  /** Failure from the last older-page read, if any. */
  olderMessagesError?: OlderMessagesError | null;
  /** Older messages known to be omitted by the caller's retention bound. */
  olderMessagesOmittedItemCount?: number;
  /** Request the next older transcript page. */
  onLoadOlderMessages?: () => void;
};

/**
 * The preview's transcript region: the four read states plus loading. Loading,
 * an error and the rows render into the space the card already reserved, so a
 * card's swap cannot move it; the empty state is the one placement the caller
 * chooses, because a transcript that is a whole surface below a header centres
 * it instead of pinning it to the card's reserve — see `emptyPlacement`. There
 * is no composer and no send/stop/queue handler — the card is a viewer. The
 * part detail host supplies the rows' press handlers, so a tool row opens the
 * read-only part detail sheet and no write path is added.
 */
export function SessionPreviewTranscript({
  sessionId,
  messages,
  isLoading,
  isError,
  error,
  onRetry,
  emptyPlacement = 'static',
  untrusted = false,
  hasOlderMessages = false,
  isLoadingOlderMessages = false,
  olderMessagesError = null,
  olderMessagesOmittedItemCount = 0,
  onLoadOlderMessages = noopLoadOlderMessages,
}: Readonly<SessionPreviewTranscriptState>) {
  const { t } = useTranslation();
  const empty = messages.length === 0;

  if (isLoading && empty) {
    // Sized like the rows it replaces, so the swap into content does not move
    // the card.
    return <SessionSkeletonMessages sessionId={sessionId} />;
  }
  if (isError && empty) {
    // The variant names the cause: a denial or a missing page, an unexplained
    // server fault, or a read that ran out its deadline. A terminal failure —
    // an oversized or invalid page — cannot succeed on retry, so it renders
    // without the retry action.
    const retryable = !isTerminalTrpcCode(readTrpcErrorField(error, 'code'));
    return (
      <QueryError
        variant={trpcErrorVariant(error)}
        placement="static"
        inset="gutter"
        className="w-full"
        onRetry={retryable ? onRetry : undefined}
      />
    );
  }
  if (empty) {
    return (
      <EmptyState
        icon={MessageCircle}
        title={t('agentChat.session.emptyTitle')}
        placement={emptyPlacement}
        inset="gutter"
        className="w-full"
      />
    );
  }
  return (
    <UntrustedTranscriptContext.Provider value={untrusted}>
      <ToolAttachmentSessionContext.Provider value={untrusted ? null : sessionId}>
        <PartDetailSheetHost messages={messages}>
          <SessionMessageList<StoredMessage>
            sessionId={sessionId}
            items={messages}
            keyExtractor={message => message.info.id}
            getMessageId={message => message.info.id}
            hasOlderMessages={hasOlderMessages}
            isLoadingOlderMessages={isLoadingOlderMessages}
            olderMessagesError={olderMessagesError}
            olderMessagesOmittedItemCount={olderMessagesOmittedItemCount}
            onLoadOlderMessages={onLoadOlderMessages}
            renderItem={renderItem}
          />
        </PartDetailSheetHost>
      </ToolAttachmentSessionContext.Provider>
    </UntrustedTranscriptContext.Provider>
  );
}
