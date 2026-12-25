/* eslint-disable max-lines -- sheet state and incremental transcript derivation regressions share one fixture */
import {
  type AssistantMessage,
  type KiloSessionId,
  type Part,
  type StoredMessage,
  type TextPart,
  type UserMessage,
} from '@kilocode/cloud-agent-sdk';
import { describe, expect, it } from 'vitest';

import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';

import {
  type ChildSessionSheetMountState,
  closeChildSessionSheet,
  createChildSessionTranscriptCache,
  getChildSessionSheetState,
  openChildSessionSheet,
  releaseChildSessionSheet,
} from './child-session-sheet-state';

const emptyMount: ChildSessionSheetMountState = { sheet: null, visible: false };
const childA = { sessionId: 'child-a' as KiloSessionId, title: 'Subagent A' };
const childB = { sessionId: 'child-b' as KiloSessionId, title: 'Subagent B' };

describe('getChildSessionSheetState', () => {
  it('shows loading while hydration has not completed', () => {
    expect(getChildSessionSheetState({ status: 'loading' }, 0)).toBe('loading');
  });

  it('shows an empty state after successful hydration with no messages', () => {
    expect(
      getChildSessionSheetState(
        {
          status: 'ready',
          cursor: null,
          hasOlder: false,
          isLoadingOlder: false,
          olderError: null,
          omittedItemCount: 0,
        },
        0
      )
    ).toBe('empty');
  });

  it('shows an empty state when the session error is null', () => {
    expect(
      getChildSessionSheetState(
        {
          status: 'ready',
          cursor: null,
          hasOlder: false,
          isLoadingOlder: false,
          olderError: null,
          omittedItemCount: 0,
        },
        0,
        null
      )
    ).toBe('empty');
  });

  it('shows an error after failed hydration with no messages', () => {
    expect(getChildSessionSheetState({ status: 'error', kind: null, message: 'Failed' }, 0)).toBe(
      'error'
    );
  });

  it('keeps live messages visible after first-page hydration fails', () => {
    expect(getChildSessionSheetState({ status: 'error', kind: null, message: 'Failed' }, 1)).toBe(
      'content'
    );
  });

  it('keeps live messages visible while first-page hydration retries', () => {
    expect(getChildSessionSheetState({ status: 'loading' }, 2)).toBe('content');
  });

  it('shows an error for a runtime error with no messages and hydration ready', () => {
    expect(
      getChildSessionSheetState(
        {
          status: 'ready',
          cursor: null,
          hasOlder: false,
          isLoadingOlder: false,
          olderError: null,
          omittedItemCount: 0,
        },
        0,
        'Requests ending with a model turn are not supported.'
      )
    ).toBe('error');
  });

  it('keeps rendering messages when a runtime error exists', () => {
    expect(
      getChildSessionSheetState(
        {
          status: 'ready',
          cursor: null,
          hasOlder: false,
          isLoadingOlder: false,
          olderError: null,
          omittedItemCount: 0,
        },
        1,
        'Requests ending with a model turn are not supported.'
      )
    ).toBe('content');
  });
});

type WorkCounts = { infoReads: number; partsReads: number };

const modelOption: SessionModelOption = {
  id: 'anthropic/claude-sonnet-4',
  name: 'Claude Sonnet 4',
  displayId: 'claude-sonnet-4',
  variants: [],
  isPreferred: false,
  showGatewayMetadata: false,
  provider: { id: 'anthropic', name: 'Anthropic' },
  modelRef: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
};

const renamedModelOption: SessionModelOption = { ...modelOption, name: 'Claude Renamed' };

function assistantInfo(id: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    id,
    sessionID: 'child-1',
    role: 'assistant',
    time: { created: 1 },
    parentID: 'm0',
    modelID: 'claude-sonnet-4',
    providerID: 'anthropic',
    mode: 'code',
    agent: 'build',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...overrides,
  };
}

function userInfo(id: string): UserMessage {
  return {
    id,
    sessionID: 'child-1',
    role: 'user',
    time: { created: 1 },
    agent: 'build',
    model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
  };
}

function textPart(messageId: string, text: string): TextPart {
  return {
    id: `text-${messageId}`,
    sessionID: 'child-1',
    messageID: messageId,
    type: 'text',
    text,
  };
}

function trackedMessageFromInfo(
  info: AssistantMessage | UserMessage,
  parts: Part[],
  counts: WorkCounts
): StoredMessage {
  return {
    get info() {
      counts.infoReads += 1;
      return info;
    },
    get parts() {
      counts.partsReads += 1;
      return parts;
    },
  };
}

function trackedMessage(id: string, parts: Part[], counts: WorkCounts): StoredMessage {
  return trackedMessageFromInfo(assistantInfo(id), parts, counts);
}

function emptyCounts(): WorkCounts {
  return { infoReads: 0, partsReads: 0 };
}

describe('createChildSessionTranscriptCache', () => {
  it('reuses row identity and skips all transcript work on an unchanged render', () => {
    const cache = createChildSessionTranscriptCache();
    const counts = emptyCounts();
    const message = trackedMessage('m1', [textPart('m1', 'first')], counts);

    const initial = cache.update('child-1', [message], [modelOption]);
    expect(initial.rowMessages).toEqual([message]);
    expect(initial.modelLabel).toBe('Claude Sonnet 4');

    counts.infoReads = 0;
    counts.partsReads = 0;
    const unchanged = cache.update('child-1', [message], [modelOption]);

    expect(unchanged.rowMessages).toBe(initial.rowMessages);
    expect(unchanged.modelLabel).toBe('Claude Sonnet 4');
    expect(counts).toEqual(emptyCounts());
  });

  it('re-filters only the changed tail row and reuses the previous model source', () => {
    const cache = createChildSessionTranscriptCache();
    const modelCounts = emptyCounts();
    const oldUserCounts = emptyCounts();
    const newUserCounts = emptyCounts();
    const modelMessage = trackedMessage('m1', [textPart('m1', 'answer')], modelCounts);
    const oldUser = trackedMessageFromInfo(
      userInfo('m2'),
      [textPart('m2', 'old tail')],
      oldUserCounts
    );
    const newUser = trackedMessageFromInfo(
      userInfo('m2'),
      [textPart('m2', 'new tail')],
      newUserCounts
    );

    const first = cache.update('child-1', [modelMessage, oldUser], [modelOption]);
    expect(first.modelLabel).toBe('Claude Sonnet 4');
    modelCounts.infoReads = 0;
    modelCounts.partsReads = 0;
    oldUserCounts.infoReads = 0;
    oldUserCounts.partsReads = 0;

    const updated = cache.update('child-1', [modelMessage, newUser], [modelOption]);

    expect(updated.rowMessages).toEqual([modelMessage, newUser]);
    expect(updated.rowMessages[0]).toBe(modelMessage);
    expect(updated.rowMessages === first.rowMessages).toBe(false);
    expect(updated.modelLabel).toBe('Claude Sonnet 4');
    expect(modelCounts).toEqual(emptyCounts());
    expect(oldUserCounts).toEqual(emptyCounts());
    expect(newUserCounts.partsReads).toBe(1);
  });

  it('appends a visible tail row without touching earlier rows or rescanning the model', () => {
    const cache = createChildSessionTranscriptCache();
    const firstCounts = emptyCounts();
    const secondCounts = emptyCounts();
    const appendedCounts = emptyCounts();
    const firstMessage = trackedMessage('m1', [textPart('m1', 'answer')], firstCounts);
    const secondMessage = trackedMessageFromInfo(
      userInfo('m2'),
      [textPart('m2', 'follow-up')],
      secondCounts
    );
    const appended = trackedMessageFromInfo(
      userInfo('m3'),
      [textPart('m3', 'new message')],
      appendedCounts
    );

    const initial = cache.update('child-1', [firstMessage, secondMessage], [modelOption]);
    firstCounts.infoReads = 0;
    firstCounts.partsReads = 0;
    secondCounts.infoReads = 0;
    secondCounts.partsReads = 0;

    const next = cache.update('child-1', [firstMessage, secondMessage, appended], [modelOption]);

    expect(next.rowMessages).toEqual([firstMessage, secondMessage, appended]);
    expect(next.rowMessages[0]).toBe(firstMessage);
    expect(next.rowMessages[1]).toBe(secondMessage);
    expect(next.modelLabel).toBe(initial.modelLabel);
    expect(firstCounts).toEqual(emptyCounts());
    expect(secondCounts).toEqual(emptyCounts());
    expect(appendedCounts.partsReads).toBe(1);
  });

  it('keeps the rowMessages reference when only a hidden message is appended or streamed', () => {
    const cache = createChildSessionTranscriptCache();
    const visibleCounts = emptyCounts();
    const hiddenCounts = emptyCounts();
    const nextHiddenCounts = emptyCounts();
    const visible = trackedMessage('m1', [textPart('m1', 'visible')], visibleCounts);
    const hidden = trackedMessageFromInfo(userInfo('m2'), [textPart('m2', '   ')], hiddenCounts);
    const nextHidden = trackedMessageFromInfo(
      userInfo('m2'),
      [textPart('m2', '   ')],
      nextHiddenCounts
    );

    const initial = cache.update('child-1', [visible], [modelOption]);
    visibleCounts.infoReads = 0;
    visibleCounts.partsReads = 0;
    const appended = cache.update('child-1', [visible, hidden], [modelOption]);
    expect(appended.rowMessages).toBe(initial.rowMessages);
    expect(appended.rowMessages).toEqual([visible]);

    const streamed = cache.update('child-1', [visible, nextHidden], [modelOption]);
    expect(streamed.rowMessages).toBe(initial.rowMessages);
    expect(visibleCounts.infoReads).toBe(0);
    expect(visibleCounts.partsReads).toBe(0);
  });

  it('prepends an older page while reusing the existing visible rows and model source', () => {
    const cache = createChildSessionTranscriptCache();
    const olderCounts = emptyCounts();
    const firstCounts = emptyCounts();
    const older = trackedMessageFromInfo(
      userInfo('m0'),
      [textPart('m0', 'older page')],
      olderCounts
    );
    const firstMessage = trackedMessage('m1', [textPart('m1', 'answer')], firstCounts);

    const initial = cache.update('child-1', [firstMessage], [modelOption]);
    firstCounts.infoReads = 0;
    firstCounts.partsReads = 0;

    const next = cache.update('child-1', [older, firstMessage], [modelOption]);

    expect(next.rowMessages).toEqual([older, firstMessage]);
    expect(next.rowMessages[1]).toBe(firstMessage);
    expect(next.modelLabel).toBe(initial.modelLabel);
    expect(firstCounts).toEqual(emptyCounts());
    expect(olderCounts.partsReads).toBe(1);
    expect(olderCounts.infoReads).toBe(0);
  });

  it('updates a mid-transcript edit and its model source without re-filtering untouched rows', () => {
    const cache = createChildSessionTranscriptCache();
    const beforeCounts = emptyCounts();
    const afterCounts = emptyCounts();
    const oldEditCounts = emptyCounts();
    const newEditCounts = emptyCounts();
    const before = trackedMessageFromInfo(userInfo('m0'), [textPart('m0', 'before')], beforeCounts);
    const edited = trackedMessage('m1', [textPart('m1', 'old')], oldEditCounts);
    const after = trackedMessageFromInfo(userInfo('m2'), [textPart('m2', 'after')], afterCounts);
    const editedNext = trackedMessageFromInfo(
      assistantInfo('m1', { providerID: 'openai', modelID: 'gpt-4o' }),
      [textPart('m1', 'new')],
      newEditCounts
    );

    cache.update('child-1', [before, edited, after], [modelOption]);
    beforeCounts.infoReads = 0;
    beforeCounts.partsReads = 0;
    afterCounts.infoReads = 0;
    afterCounts.partsReads = 0;
    oldEditCounts.infoReads = 0;
    oldEditCounts.partsReads = 0;

    const next = cache.update('child-1', [before, editedNext, after], [modelOption]);

    expect(next.rowMessages).toEqual([before, editedNext, after]);
    expect(next.rowMessages[0]).toBe(before);
    expect(next.rowMessages[2]).toBe(after);
    expect(next.modelLabel).toBe('gpt-4o');
    expect(beforeCounts).toEqual(emptyCounts());
    expect(afterCounts).toEqual(emptyCounts());
    expect(oldEditCounts).toEqual(emptyCounts());
    expect(newEditCounts.partsReads).toBeGreaterThan(0);
  });

  it('resets derived state on session switch', () => {
    const cache = createChildSessionTranscriptCache();
    const firstCounts = emptyCounts();
    const secondCounts = emptyCounts();
    const first = trackedMessage('m1', [textPart('m1', 'first session')], firstCounts);
    const second = trackedMessage('m2', [textPart('m2', 'second session')], secondCounts);

    const initial = cache.update('child-1', [first], [modelOption]);
    const switched = cache.update('child-2', [second], [modelOption]);

    expect(initial.modelLabel).toBe('Claude Sonnet 4');
    expect(switched.rowMessages).toEqual([second]);
    expect(switched.rowMessages === initial.rowMessages).toBe(false);
    expect(switched.modelLabel).toBe('Claude Sonnet 4');
    expect(secondCounts.partsReads).toBeGreaterThan(0);
  });

  it('recomputes the label on modelOptions change without rereading messages', () => {
    const cache = createChildSessionTranscriptCache();
    const counts = emptyCounts();
    const message = trackedMessage('m1', [textPart('m1', 'answer')], counts);

    const initial = cache.update('child-1', [message], [modelOption]);
    counts.infoReads = 0;
    counts.partsReads = 0;

    const renamed = cache.update('child-1', [message], [renamedModelOption]);

    expect(renamed.rowMessages).toBe(initial.rowMessages);
    expect(renamed.modelLabel).toBe('Claude Renamed');
    expect(counts).toEqual(emptyCounts());
  });

  it('keeps caches isolated per instance', () => {
    const firstCache = createChildSessionTranscriptCache();
    const secondCache = createChildSessionTranscriptCache();
    const message = trackedMessage('m1', [textPart('m1', 'first')], emptyCounts());

    const first = firstCache.update('child-1', [message], [modelOption]);
    const second = secondCache.update('child-1', [message], [modelOption]);

    expect(second.rowMessages).toEqual(first.rowMessages);
    expect(second.rowMessages === first.rowMessages).toBe(false);
  });
});

describe('openChildSessionSheet / closeChildSessionSheet', () => {
  it('open sets sheet and visible', () => {
    expect(openChildSessionSheet(emptyMount, childA)).toEqual({
      sheet: childA,
      visible: true,
    });
  });

  it('close keeps sheet mounted with visible false', () => {
    const open = openChildSessionSheet(emptyMount, childA);
    expect(closeChildSessionSheet(open)).toEqual({
      sheet: childA,
      visible: false,
    });
  });

  it('opening a different child replaces sheet and stays visible', () => {
    const openA = openChildSessionSheet(emptyMount, childA);
    expect(openChildSessionSheet(openA, childB)).toEqual({
      sheet: childB,
      visible: true,
    });
  });

  it('close when sheet is null is a no-op', () => {
    expect(closeChildSessionSheet(emptyMount)).toEqual({
      sheet: null,
      visible: false,
    });
  });
});

describe('releaseChildSessionSheet', () => {
  it('releases sheet identity after close', () => {
    const open = openChildSessionSheet(emptyMount, childA);
    const closed = closeChildSessionSheet(open);
    expect(releaseChildSessionSheet(closed)).toEqual({
      sheet: null,
      visible: false,
    });
  });

  it('is a no-op when sheet is already null', () => {
    expect(releaseChildSessionSheet(emptyMount)).toEqual({
      sheet: null,
      visible: false,
    });
  });

  it('never releases a visible sheet — a reopen before the scheduled release wins', () => {
    const closed = closeChildSessionSheet(openChildSessionSheet(emptyMount, childA));
    const reopened = openChildSessionSheet(closed, childB);
    expect(releaseChildSessionSheet(reopened)).toBe(reopened);
  });
});
