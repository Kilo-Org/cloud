import { type Part, type StoredMessage, type ToolPart } from '@kilocode/cloud-agent-sdk';
import { type ReactNode, useCallback, useState } from 'react';

import { useOpenPartDetail } from './open-part-detail-context';
import { OpenToolRunContext } from './open-tool-run-context';
import { isToolPart } from './part-types';
import { ToolRunSheet } from './tool-run-sheet';

type ToolRunSheetHostProps = {
  messages: readonly StoredMessage[];
  children: ReactNode;
};

export type ToolRunTarget = {
  id: string;
  messageId: string;
};

const EMPTY_PARTS: readonly ToolPart[] = [];

type MessageTargets = {
  ids: Set<string>;
  found: Map<string, Part>;
  remaining: number;
};

/**
 * Resolve the opened run's parts from the live transcript. Targets are keyed by
 * `{ id, messageId }` so only the messages that own the run are touched: scan
 * messages from the tail for matching `info.id`s with early exit, then scan only
 * those messages' parts once with early exit. Returns parts in target order and
 * omits unknown ids, vanished messages, and non-tool parts.
 */
export function resolveOpenToolRunParts(
  messages: readonly StoredMessage[],
  targets: readonly ToolRunTarget[]
): readonly ToolPart[] {
  const scanMessageParts = (message: StoredMessage, group: MessageTargets): number => {
    let resolved = 0;
    for (const part of message.parts) {
      if (group.ids.has(part.id) && !group.found.has(part.id)) {
        group.found.set(part.id, part);
        group.remaining -= 1;
        resolved += 1;
        if (group.remaining === 0) {
          break;
        }
      }
    }
    return resolved;
  };

  const targetsByMessage = new Map<string, MessageTargets>();
  let totalRemaining = 0;

  for (const target of targets) {
    let group = targetsByMessage.get(target.messageId);
    if (!group) {
      group = { ids: new Set(), found: new Map(), remaining: 0 };
      targetsByMessage.set(target.messageId, group);
    }
    if (!group.ids.has(target.id)) {
      group.ids.add(target.id);
      group.remaining += 1;
      totalRemaining += 1;
    }
  }

  if (totalRemaining === 0) {
    return EMPTY_PARTS;
  }

  for (let index = messages.length - 1; index >= 0 && totalRemaining > 0; index -= 1) {
    const message = messages[index];
    const group = message === undefined ? undefined : targetsByMessage.get(message.info.id);
    if (message !== undefined && group !== undefined && group.remaining > 0) {
      totalRemaining -= scanMessageParts(message, group);
    }
  }

  const parts: ToolPart[] = [];
  for (const target of targets) {
    const part = targetsByMessage.get(target.messageId)?.found.get(target.id);
    if (part !== undefined && isToolPart(part)) {
      parts.push(part);
    }
  }
  return parts;
}

/**
 * Per-transcript-surface host: provides the run opener to the condensed rows it
 * wraps and mounts the run sheet. Stores only the open run's targets and
 * re-resolves their parts from the live messages, so an open sheet tracks
 * statuses as they stream without reading unrelated messages' parts. A closed
 * host does no part work on the streaming publishes that rebuild `messages` on
 * every token flush. A row press closes the run sheet and forwards to the part
 * detail opener.
 */
export function ToolRunSheetHost({ messages, children }: Readonly<ToolRunSheetHostProps>) {
  const [openTargets, setOpenTargets] = useState<readonly ToolRunTarget[] | null>(null);
  const openPartDetail = useOpenPartDetail();
  const parts = openTargets === null ? EMPTY_PARTS : resolveOpenToolRunParts(messages, openTargets);

  const open = useCallback((runParts: readonly ToolPart[]) => {
    setOpenTargets(runParts.map(part => ({ id: part.id, messageId: part.messageID })));
  }, []);

  const close = useCallback(() => {
    setOpenTargets(null);
  }, []);

  const handleOpenPart = useCallback(
    (partId: string) => {
      setOpenTargets(null);
      openPartDetail?.(partId);
    },
    [openPartDetail]
  );

  return (
    <>
      <OpenToolRunContext.Provider value={open}>{children}</OpenToolRunContext.Provider>
      <ToolRunSheet
        visible={openTargets !== null}
        parts={parts}
        onClose={close}
        onOpenPart={handleOpenPart}
      />
    </>
  );
}
