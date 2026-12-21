import type { Part } from '@kilocode/app-shared/opencode';
import type { MessageInfo } from '../types';
import { forgetPartUpdateTime, publishPartsChanged } from './helpers';
import type {
  PartOrderingEvidence,
  PartViewCache,
  PartsSnapshot,
  SubscriberRegistry,
} from './helpers';
import type { SessionStorage } from './types';
import { forgetMessageVersions, forgetPartVersion, storageVersions } from './versions';

/**
 * The backing state and narrow hooks a lifecycle step reads and writes. The
 * step owns the order in which state is forgotten, published and notified; the
 * backend owns how message ids are derived and supplies:
 * `beforeStructuralChange` (flush coalesced deltas), `publishPartsRevision`,
 * and `publishMessagesRevision` (revision hooks that do nothing for memory).
 */
type StorageLifecycle = {
  messages: Map<string, MessageInfo>;
  parts: Map<string, Part[]>;
  snapshot: PartsSnapshot;
  views: PartViewCache;
  evidence: PartOrderingEvidence;
  subscribers: SubscriberRegistry;
  messageIds(): readonly string[];
  removeMessageId(messageId: string): void;
  setMessageIds(ids: string[]): void;
  beforeStructuralChange(): void;
  publishPartsRevision(): void;
  publishMessagesRevision(): void;
};

/** Drop one part and republish its parts channel. */
function deletePartFromStorage(
  sessionStorage: SessionStorage,
  lifecycle: StorageLifecycle,
  messageId: string,
  partId: string
): void {
  forgetPartVersion(sessionStorage, messageId, partId);
  lifecycle.beforeStructuralChange();
  const arr = lifecycle.parts.get(messageId);
  if (!arr) return;
  lifecycle.parts.set(
    messageId,
    arr.filter(p => p.id !== partId)
  );
  forgetPartUpdateTime(lifecycle.evidence, messageId, partId);
  lifecycle.publishPartsRevision();
  publishPartsChanged(lifecycle.snapshot, lifecycle.subscribers, messageId);
}

/** Remove one message row, its parts, and notify every affected channel. */
function deleteMessageFromStorage(
  sessionStorage: SessionStorage,
  lifecycle: StorageLifecycle,
  messageId: string
): void {
  forgetMessageVersions(sessionStorage, messageId);
  lifecycle.beforeStructuralChange();
  // A part delta can create parts before the message row (see `applyPartDelta`),
  // so part state is dropped regardless of the row.
  const hadMessage = lifecycle.messages.has(messageId);
  if (hadMessage) {
    lifecycle.messages.delete(messageId);
    lifecycle.publishMessagesRevision();
    lifecycle.removeMessageId(messageId);
  }

  const hadParts = lifecycle.parts.has(messageId);
  for (const part of lifecycle.parts.get(messageId) ?? []) {
    forgetPartUpdateTime(lifecycle.evidence, messageId, part.id);
  }
  lifecycle.parts.delete(messageId);
  lifecycle.snapshot.delete(messageId);
  lifecycle.views.delete(messageId);
  if (hadParts) {
    lifecycle.publishPartsRevision();
    lifecycle.subscribers.notifyParts(messageId);
  }

  if (!hadMessage) return;
  lifecycle.subscribers.notifyMessage(messageId);
  lifecycle.subscribers.notifyMessageIds();
}

/** Drop the whole session and notify every affected channel. */
function clearStorage(sessionStorage: SessionStorage, lifecycle: StorageLifecycle): void {
  storageVersions.delete(sessionStorage);
  lifecycle.beforeStructuralChange();
  const existingMessageIds = [...lifecycle.messageIds()];
  const existingPartMessageIds = [...lifecycle.parts.keys()];

  lifecycle.messages.clear();
  lifecycle.publishMessagesRevision();
  lifecycle.setMessageIds([]);
  lifecycle.parts.clear();
  lifecycle.publishPartsRevision();
  lifecycle.snapshot.clear();
  lifecycle.views.clear();
  lifecycle.evidence.clear();

  for (const messageId of existingMessageIds) {
    lifecycle.subscribers.notifyMessage(messageId);
  }
  for (const messageId of existingPartMessageIds) {
    lifecycle.subscribers.notifyParts(messageId);
  }
  lifecycle.subscribers.notifyMessageIds();
}

export type { StorageLifecycle };
export { deletePartFromStorage, deleteMessageFromStorage, clearStorage };
