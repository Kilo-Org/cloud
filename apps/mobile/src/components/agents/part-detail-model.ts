import { type Part, type StoredMessage } from '@kilocode/cloud-agent-sdk';

import { i18n } from '@/i18n';

import { isPartStreaming, isReasoningPart, isToolPart } from './part-types';
import { isMarkdownPath, type ReadFileDisplay, resolveReadFileDisplay } from './read-tool-markdown';
import { getToolFileAttachments, getToolImageAttachments } from './tool-card-attachments';
import { getToolDisplay } from './tool-card-display';
import {
  buildResultRowsModel,
  buildTodoListModel,
  type ResultRowsModel,
  type TodoListModel,
} from './tool-list-model';
import { toolInputFields } from './tool-input-fields';
import { toolPartInput } from './tool-part-input';
import { resolveToolPresentationKind } from './tool-presentation';

export type ShouldCenterPartDetailOptions = {
  imageFailed?: boolean;
  resultModel?: ResultRowsModel;
  readDisplay?: ReadFileDisplay | null;
  todoModel?: TodoListModel | null;
};

export function shouldCenterPartDetail(
  part: Part,
  hasCachedAttachment: boolean,
  options: boolean | ShouldCenterPartDetailOptions = false
): boolean {
  const imageFailed =
    options === true || options === false ? options : (options.imageFailed ?? false);
  const resultModel = options === true || options === false ? undefined : options.resultModel;
  const providedReadDisplay =
    options === true || options === false ? undefined : options.readDisplay;
  const providedTodoModel = options === true || options === false ? undefined : options.todoModel;
  if (!isToolPart(part)) {
    return false;
  }

  const hasImages = getToolImageAttachments(part).length > 0;
  const hasFiles = getToolFileAttachments(part).length > 0;
  const hasAttachments = hasImages || hasFiles;
  if (hasCachedAttachment && (hasFiles || (hasImages && !imageFailed))) {
    return false;
  }

  const { state } = part;
  const input = toolPartInput(part);
  const fields = toolInputFields(part);
  const output = state.status === 'completed' ? state.output : '';
  const hasState = hasAttachments || (state.status === 'error' && Boolean(state.error));

  const toolKind = resolveToolPresentationKind(part.tool);
  switch (toolKind) {
    case 'read': {
      const display =
        providedReadDisplay !== undefined
          ? (providedReadDisplay ?? undefined)
          : resolveReadFileDisplay(part);
      const filePath = fields.filePath ?? '';
      if (display && (!hasImages || isMarkdownPath(filePath))) {
        return display.text === '';
      }
      return hasState && (hasImages || !output);
    }
    case 'write': {
      const content = fields.content ?? '';
      return content === '' && (state.status === 'completed' || state.status === 'error');
    }
    case 'todo': {
      const model = providedTodoModel !== undefined ? providedTodoModel : buildTodoListModel(part);
      return model ? model.tasks.length === 0 : hasState && !output;
    }
    case 'glob':
    case 'grep':
    case 'list': {
      const model = resultModel ?? (output ? buildResultRowsModel(output, toolKind) : undefined);
      return model
        ? model.rows.length === 0 && (Boolean(model.caption) || model.truncated || hasAttachments)
        : hasState;
    }
    case 'edit': {
      return hasState && !fields.oldString && !fields.newString;
    }
    case 'bash': {
      return hasState && !fields.command && !output;
    }
    case 'task':
    case 'websearch': {
      return hasState && !output;
    }
    case 'suggest': {
      return false;
    }
    case 'generic':
    case 'patch': {
      return hasState && Object.keys(input).length === 0 && !output;
    }
    // no default
  }
  return hasState && Object.keys(input).length === 0 && !output;
}

/**
 * Resolve a part by id from a surface's live messages. The sheet host calls
 * this on every render so an open sheet tracks the part as it streams.
 */
export function findPartById(messages: readonly StoredMessage[], partId: string): Part | null {
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.id === partId) {
        return part;
      }
    }
  }
  return null;
}

type PartLocation = {
  readonly part: Part;
  readonly record: MessageIndexRecord;
  readonly partIndex: number;
};

type MessageIndexRecord = {
  readonly message: StoredMessage;
  readonly parts: readonly Part[];
  readonly partSnapshot: readonly Part[];
  readonly partIds: readonly string[];
  messageIndex: number;
};

type LastPartHit = {
  readonly partId: string;
  readonly messageIndex: number;
  readonly partIndex: number;
  readonly part: Part;
};

export type PartByIdIndex = {
  resolve(messages: readonly StoredMessage[], partId: string): Part | null;
  clear(): void;
};

/**
 * Incremental per-host index over a transcript's live messages. Unchanged
 * messages keep their existing records across streaming publishes, and the
 * last resolved part is checked in place before syncing so an open sheet
 * follows tail updates without rescanning the whole transcript.
 */
export function createPartByIdIndex(): PartByIdIndex {
  const byId = new Map<string, PartLocation>();
  let records: MessageIndexRecord[] = [];
  let previousMessages: readonly StoredMessage[] | null = null;
  let lastHit: LastPartHit | null = null;

  const removeRecord = (record: MessageIndexRecord) => {
    for (const id of record.partIds) {
      if (byId.get(id)?.record === record) {
        byId.delete(id);
      }
    }
  };

  const createRecord = (message: StoredMessage, messageIndex: number): MessageIndexRecord => {
    const parts = message.parts;
    const partIds: string[] = [];
    const record: MessageIndexRecord = {
      message,
      parts,
      partSnapshot: [...parts],
      partIds,
      messageIndex,
    };
    for (const [partIndex, part] of parts.entries()) {
      partIds.push(part.id);
      byId.set(part.id, { part, record, partIndex });
    }
    return record;
  };

  const sync = (messages: readonly StoredMessage[]) => {
    const sameArray = messages === previousMessages;
    const oldRecords = records;
    const oldByMessage = new Map<StoredMessage, MessageIndexRecord>();
    for (const record of oldRecords) {
      oldByMessage.set(record.message, record);
    }

    const nextRecords: MessageIndexRecord[] = [];
    const kept = new Set<MessageIndexRecord>();
    for (const [messageIndex, message] of messages.entries()) {
      let record =
        oldRecords[messageIndex]?.message === message
          ? oldRecords[messageIndex]
          : oldByMessage.get(message);
      if (record && kept.has(record)) {
        record = undefined;
      }

      if (!record) {
        record = createRecord(message, messageIndex);
      } else {
        let needsScan = false;
        // New snapshots reuse unchanged message refs without touching their parts.
        // Same-reference syncs and tail updates can replace parts in place, so
        // those records are checked against their last part snapshot.
        if (sameArray || messageIndex === messages.length - 1) {
          const parts = message.parts;
          if (
            record.parts !== parts ||
            record.partSnapshot.length !== parts.length ||
            record.partSnapshot.some((part, partIndex) => part !== parts[partIndex])
          ) {
            needsScan = true;
          }
        }
        if (needsScan) {
          removeRecord(record);
          record = createRecord(message, messageIndex);
        } else {
          record.messageIndex = messageIndex;
        }
      }

      nextRecords.push(record);
      kept.add(record);
    }

    for (const record of oldRecords) {
      if (!kept.has(record)) {
        removeRecord(record);
      }
    }
    records = nextRecords;
    previousMessages = messages;
  };

  return {
    resolve(messages, partId) {
      const hit = lastHit;
      if (hit?.partId === partId) {
        const part = messages[hit.messageIndex]?.parts[hit.partIndex];
        if (part?.id === partId) {
          lastHit = {
            partId,
            messageIndex: hit.messageIndex,
            partIndex: hit.partIndex,
            part,
          };
          return part;
        }
      }

      sync(messages);
      const location = byId.get(partId);
      if (!location) {
        lastHit = null;
        return null;
      }
      lastHit = {
        partId,
        messageIndex: location.record.messageIndex,
        partIndex: location.partIndex,
        part: location.part,
      };
      return location.part;
    },
    clear() {
      byId.clear();
      records = [];
      previousMessages = null;
      lastHit = null;
    },
  };
}

/** Sheet header title plus the projection's translation provenance. */
export type PartDetailTitle = {
  /**
   * The already-localized label the header renders before `text` (`"read: "`
   * for a read tool), or null when the text stands alone. Never translated:
   * the projection's title is app copy or a raw tool id.
   */
  prefix: string | null;
  /**
   * The label the header translates. For a tool this is the row's non-empty
   * `display.subtitle`, so the row's cached translation is the header's and the
   * sheet opens already translated; an empty subtitle falls back to the tool
   * title rather than rendering a blank header.
   */
  text: string;
  translatable: boolean;
};

/**
 * Sheet header title for a part. Tools follow the same display projection the
 * fixed row uses so the title updates live with the part. Reasoning shows the
 * stream state; anything else is an unreachable fallback.
 *
 * `translatable` carries the projection's provenance: the text is the row's
 * projected label, so a row the projection marks non-translatable (an
 * already-localized fallback label or a raw tool id) must not be sent to the
 * gateway either. The empty-subtitle fallback is the tool title too, so it is
 * never translated.
 */
export function getPartDetailTitle(part: Part): PartDetailTitle {
  if (isReasoningPart(part)) {
    return {
      prefix: null,
      text: isPartStreaming(part)
        ? i18n.t('agentChat.partDetail.thinking')
        : i18n.t('agentChat.partDetail.thought'),
      translatable: false,
    };
  }
  if (isToolPart(part)) {
    const display = getToolDisplay(part, { includeBadge: false });
    // The sheet body shows the subtitle itself (the file chip names the sent
    // file), so the header keeps the bare label instead of repeating it.
    if (display.headerTitleOnly === true) {
      return { prefix: null, text: display.title, translatable: false };
    }
    // A bash/task call whose `description` is the empty string projects an
    // empty subtitle, and an empty header tells the user nothing about the
    // call; fall back to the tool title the row's prefix would have shown.
    // The same applies when the subtitle only repeats the title (an unknown
    // tool that reports its own id): `title: title` names nothing twice.
    const hasDistinctSubtitle = Boolean(display.subtitle) && display.subtitle !== display.title;
    if (!hasDistinctSubtitle) {
      return { prefix: null, text: display.title, translatable: false };
    }
    return {
      prefix: display.title,
      text: display.subtitle ?? display.title,
      translatable: display.translatable,
    };
  }
  return { prefix: null, text: i18n.t('common.details'), translatable: false };
}

/**
 * Auto-follow is only for a streaming reasoning part: the "Thinking" sheet
 * follows the growing text. Tool parts and finished parts keep the static
 * top-anchored sheet.
 */
export function shouldAutoFollowPartDetail(part: Part | null): boolean {
  return part !== null && isReasoningPart(part) && isPartStreaming(part);
}
