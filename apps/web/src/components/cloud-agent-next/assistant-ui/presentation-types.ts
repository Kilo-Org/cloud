import type { ThreadMessageLike } from '@assistant-ui/react';
import type {
  MessageDeliveryState,
  PreparationAttempt,
  SessionCommit,
} from '@kilocode/cloud-agent-sdk';
import type { Part, StoredMessage } from '../types';
import type { SharedTranscriptSegment } from '../shared-transcript-presentation';

export type CloudProjectedSegment =
  | (Extract<SharedTranscriptSegment, { type: 'chat' }> & {
      id: string;
      partIndices: readonly number[];
    })
  | (Extract<SharedTranscriptSegment, { type: 'agent-work' }> & {
      id: string;
      partIndices: readonly number[];
      scrollAnchorIds: readonly string[];
      working: boolean;
      activity?: string;
    });

export type CloudPartPresentation = {
  id: string;
  messageId: string;
  source: Part;
  toolCallId?: string;
};

export type CloudMessagePresentation = {
  id: string;
  messageIds: readonly string[];
  sources: readonly StoredMessage[];
  parts: readonly CloudPartPresentation[];
  visibleParts: readonly Part[];
  segments: readonly CloudProjectedSegment[];
  displayTimestamp: number;
  isStreaming: boolean;
  error?: Extract<StoredMessage['info'], { role: 'assistant' }>['error'];
  deliveryState?: MessageDeliveryState;
  isSending: boolean;
  preparations: readonly PreparationAttempt[];
  commits: readonly SessionCommit[];
};

export type CloudProjectedMessage = {
  presentation: CloudMessagePresentation;
  message: ThreadMessageLike;
};

export type CloudProjectionInput = {
  messages: readonly StoredMessage[];
  /** Explicit groups preserve historical and nested consumer presentation. */
  messageGroups?: readonly (readonly StoredMessage[])[];
  /** Consecutive-assistant grouping skips user/parent/commit barriers. */
  groupingMode?: 'consecutive-assistant';
  presentationMode?: 'live' | 'historical';
  isStreaming: boolean;
  pendingMessages?: ReadonlyMap<string, MessageDeliveryState>;
  sendingMessageIds?: ReadonlySet<string>;
  preparationByMessageId?: ReadonlyMap<string, readonly PreparationAttempt[]>;
  commitsAfterMessage?: ReadonlyMap<string, readonly SessionCommit[]>;
};

export type CloudThreadState = {
  isLoading: boolean;
  isRunning: boolean;
  isReadOnly: boolean;
  isSendDisabled: boolean;
  canInterrupt: boolean;
};

export function cloudRuntimeGates(state: CloudThreadState) {
  return {
    isLoading: state.isLoading,
    isRunning: state.isRunning,
    isDisabled: state.isReadOnly,
    isSendDisabled: state.isReadOnly || state.isSendDisabled,
    canCancel: !state.isReadOnly && state.canInterrupt,
  };
}
