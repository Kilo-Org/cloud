import {
  MESSAGE_ITEM_ID_PREFIX,
  parseMessageItemIdentity,
  parsePartItemIdentity,
} from './compaction';

/**
 * Inclusive message cut shared by session clone and session export.
 *
 * With a cut, a transcript keeps the session row, every message whose ID is
 * <= `upToMessageId` (message IDs are ascending, compared as strings), and the
 * parts of those messages. The session diff is always dropped: it describes the
 * whole session, so files are rebuilt from the kept messages' summary diffs.
 *
 * The test reads only the ingest item identity (`message/{messageId}` for
 * messages, `part/{messageId}/{partId}` for parts, and `{messageId}/{partId}`
 * for part rows in the older layout), never the item body, so it works the same
 * for inline and R2-backed rows.
 */
export function isItemWithinMessageCut(
  item: { itemType: string; itemId: string },
  upToMessageId: string
): boolean {
  switch (item.itemType) {
    case 'session':
      return true;
    case 'message': {
      const messageId =
        parseMessageItemIdentity(item.itemId) ?? item.itemId.slice(MESSAGE_ITEM_ID_PREFIX.length);
      return messageId <= upToMessageId;
    }
    case 'part': {
      // An id this build cannot split still compares on its first segment, as it always has.
      const messageId =
        parsePartItemIdentity(item.itemId)?.messageId ?? item.itemId.split('/', 1)[0];
      return messageId <= upToMessageId;
    }
    default:
      return false;
  }
}
