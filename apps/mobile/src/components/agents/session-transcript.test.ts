/* eslint-disable max-lines -- Marker rules need one fixture per state; the file is a single builder harness. */
import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import { describe, expect, it, vi } from 'vitest';

import {
  clearCondenseTranscriptCache,
  collectTranscriptItemKeysByPart,
  CONDENSE_TRANSCRIPT_CACHE_TTL_MS,
  condenseTranscriptToolRuns,
  getSessionTranscriptItemKey,
  getSessionTranscriptItemMessageId,
  mergeSessionTranscript,
  TRANSCRIPT_TIME_MARKER_GAP_MS,
} from '@/components/agents/session-transcript';
import type * as SessionTranscriptMemo from '@/components/agents/session-transcript-memo';

const transcriptMemoCalls = vi.hoisted(() => ({
  visibleParts: 0,
  messageFragment: 0,
  toolRun: 0,
}));

vi.mock('@/components/agents/session-transcript-memo', async importOriginal => {
  const actual = await importOriginal<typeof SessionTranscriptMemo>();
  return {
    ...actual,
    memoizedVisibleParts: (...args: Parameters<typeof actual.memoizedVisibleParts>) => {
      transcriptMemoCalls.visibleParts += 1;
      return actual.memoizedVisibleParts(...args);
    },
    memoizedMessageFragment: (...args: Parameters<typeof actual.memoizedMessageFragment>) => {
      transcriptMemoCalls.messageFragment += 1;
      return actual.memoizedMessageFragment(...args);
    },
    memoizedToolRunItem: (...args: Parameters<typeof actual.memoizedToolRunItem>) => {
      transcriptMemoCalls.toolRun += 1;
      return actual.memoizedToolRunItem(...args);
    },
  };
});

// `session-transcript` now pulls `session-tool-run`, whose tool-card projection
// imports the lucide icon barrel. The pure project cannot parse the Flow-sourced
// react-native runtime, so stub the icon module with sentinels (same set the
// session-tool-run tests stub).
vi.mock('@/components/ui/icons', () => ({
  Cpu: 'Cpu',
  Eye: 'Eye',
  FileDiff: 'FileDiff',
  FilePlus: 'FilePlus',
  FileSearch: 'FileSearch',
  FolderOpen: 'FolderOpen',
  Globe: 'Globe',
  ListTodo: 'ListTodo',
  Pencil: 'Pencil',
  Plug: 'Plug',
  Search: 'Search',
  Sparkles: 'Sparkles',
  Terminal: 'Terminal',
}));

function message(id: string) {
  return {
    info: {
      id,
      sessionID: 'ses_12345678901234567890123456',
      role: 'user' as const,
      time: { created: 1 },
      agent: 'test',
      model: { providerID: 'test', modelID: 'test' },
    },
    parts: [],
  };
}

function attempt(id: string, triggerMessageId: string) {
  return {
    id,
    triggerMessageId,
    status: 'completed' as const,
    startedAt: 1,
    completedAt: 2,
    revision: 1,
    // A real cold-start attempt always records at least one substantive step;
    // without one a completed attempt is treated as a warm-reuse no-op and hidden.
    steps: [
      {
        id: `${id}:step`,
        key: 'cloning',
        kind: 'phase' as const,
        label: 'cloning',
        status: 'completed' as const,
        startedAt: 1,
        revision: 1,
      },
    ],
  };
}

function warmReuseAttempt(id: string, triggerMessageId: string) {
  return {
    id,
    triggerMessageId,
    status: 'completed' as const,
    startedAt: 1,
    completedAt: 2,
    revision: 1,
    // Only the always-on sandbox markers `ensureWrapper` emits for every delivery.
    steps: [
      {
        id: `${id}:provision`,
        key: 'sandbox_provision',
        kind: 'phase' as const,
        label: 'sandbox_provision',
        status: 'completed' as const,
        startedAt: 1,
        revision: 1,
      },
      {
        id: `${id}:boot`,
        key: 'sandbox_boot',
        kind: 'phase' as const,
        label: 'sandbox_boot',
        status: 'completed' as const,
        startedAt: 1,
        revision: 1,
      },
    ],
  };
}

function userMessageAt(id: string, created: number) {
  const base = message(id);
  base.info.time = { created };
  return base;
}

function userMessageWithText(id: string, text: string) {
  return {
    ...message(id),
    parts: [
      {
        id: `${id}:text`,
        sessionID: 'ses_12345678901234567890123456',
        messageID: id,
        type: 'text' as const,
        text,
      },
    ],
  };
}

/**
 * A client-materialised row for a submission the server has not confirmed:
 * `info.synthetic` on the message row plus the `synthetic` placeholder text
 * part, exactly as `insertOptimisticUserMessage` and
 * `synthesizeQueuedUserMessage` write them.
 */
function syntheticUserMessageWithText(id: string, text: string) {
  return {
    info: {
      ...message(id).info,
      synthetic: true,
    },
    parts: [
      {
        id: `${id}-text`,
        sessionID: 'ses_12345678901234567890123456',
        messageID: id,
        type: 'text' as const,
        text,
        synthetic: true,
      },
    ],
  };
}

function assistantMessageWithStreamedTextAt(id: string, created: number, text: string) {
  const base = assistantMessageWithTextAt(id, created);
  const [part] = base.parts;
  if (part !== undefined) {
    part.text = text;
  }
  return base;
}

function assistantMessageWithTextAt(id: string, created: number) {
  return {
    info: {
      id,
      sessionID: 'ses_12345678901234567890123456',
      role: 'assistant' as const,
      time: { created },
      parentID: 'm0',
      modelID: 'model',
      providerID: 'kilo',
      mode: 'code',
      agent: 'build',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [
      {
        id: `${id}:text`,
        sessionID: 'ses_12345678901234567890123456',
        messageID: id,
        type: 'text' as const,
        text: 'visible',
      },
    ],
  };
}

function assistantMessageWithStepStartOnly(id: string, created: number) {
  return {
    info: {
      id,
      sessionID: 'ses_12345678901234567890123456',
      role: 'assistant' as const,
      time: { created },
      parentID: 'm0',
      modelID: 'model',
      providerID: 'kilo',
      mode: 'code',
      agent: 'build',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [
      {
        id: `${id}:step-start`,
        sessionID: 'ses_12345678901234567890123456',
        messageID: id,
        type: 'step-start' as const,
      },
    ],
  };
}

function userMessageWithCreatedAt(id: string, created: number | undefined) {
  const base = message(id);
  if (created === undefined) {
    (base.info.time as { created?: number }).created = undefined;
  } else {
    base.info.time = { created };
  }
  return base;
}

function userMessageWithTextAt(id: string, created: number, text: string) {
  const base = userMessageWithText(id, text);
  base.info.time = { created };
  return base;
}

function toolPart(id: string, tool = 'read') {
  return {
    id,
    sessionID: 'ses_12345678901234567890123456',
    messageID: 'm0',
    type: 'tool' as const,
    callID: `call-${id}`,
    tool,
    state: {
      status: 'completed' as const,
      input: {},
      output: '',
      title: tool,
      metadata: {},
      time: { start: 0, end: 1 },
    },
  };
}

function assistantToolOnlyMessageAt(id: string, created: number, partIds: string[]) {
  return {
    info: {
      id,
      sessionID: 'ses_12345678901234567890123456',
      role: 'assistant' as const,
      time: { created },
      parentID: 'm0',
      modelID: 'model',
      providerID: 'kilo',
      mode: 'code',
      agent: 'build',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: partIds.map(partId => toolPart(partId)),
  };
}

function assistantMixedMessageAt(id: string, created: number, partIds: string[]) {
  const base = assistantToolOnlyMessageAt(id, created, partIds);
  return {
    info: base.info,
    parts: [
      ...base.parts,
      {
        id: `${id}:text`,
        sessionID: 'ses_12345678901234567890123456',
        messageID: id,
        type: 'text' as const,
        text: 'visible',
      },
    ],
  };
}

/** A mixed assistant message whose visible text precedes its tool parts. */
function assistantTextThenToolsMessageAt(id: string, created: number, partIds: string[]) {
  const base = assistantToolOnlyMessageAt(id, created, partIds);
  return {
    info: base.info,
    parts: [
      {
        id: `${id}:text`,
        sessionID: 'ses_12345678901234567890123456',
        messageID: id,
        type: 'text' as const,
        text: 'visible',
      },
      ...base.parts,
    ],
  };
}

/** A mixed assistant message whose visible text sits between its tool parts. */
function assistantToolTextToolMessageAt(id: string, created: number, partIds: string[]) {
  const base = assistantToolOnlyMessageAt(id, created, partIds);
  return {
    info: base.info,
    parts: [
      ...base.parts.slice(0, 1),
      {
        id: `${id}:text`,
        sessionID: 'ses_12345678901234567890123456',
        messageID: id,
        type: 'text' as const,
        text: 'visible',
      },
      ...base.parts.slice(1),
    ],
  };
}

function toolPartCount(items: ReturnType<typeof mergeSessionTranscript>): number {
  let total = 0;
  for (const item of items) {
    if (item.type === 'tool-run') {
      total += item.parts.length;
    } else if (item.type === 'message') {
      // A split message carries the parts it actually renders; a plain message
      // renders all of its parts. Count exactly what the item would show.
      const parts = item.parts ?? item.message.parts;
      total += parts.filter(part => part.type === 'tool').length;
    }
  }
  return total;
}

function keysOf(items: ReturnType<typeof mergeSessionTranscript>): string[] {
  return items.map(item => getSessionTranscriptItemKey(item));
}

/** Whether `original` still appears as one unbroken run at the end of `next`. */
function isContiguousSuffix(original: string[], next: string[]): boolean {
  if (original.length > next.length) {
    return false;
  }
  const offset = next.length - original.length;
  return original.every((key, index) => next[offset + index] === key);
}

function messageIdsOf(items: ReturnType<typeof mergeSessionTranscript>): (string | null)[] {
  return items.map(item => getSessionTranscriptItemMessageId(item));
}

function resetTranscriptMemoCalls(): void {
  transcriptMemoCalls.visibleParts = 0;
  transcriptMemoCalls.messageFragment = 0;
  transcriptMemoCalls.toolRun = 0;
}

describe('getSessionTranscriptItemMessageId', () => {
  it('maps a message row to its message id', () => {
    const transcript = mergeSessionTranscript([message('msg_001')], []);

    // The burst marker rides on the message item, so the row count is one per
    // message and the marker adds no row of its own.
    expect(keysOf(transcript)).toEqual(['msg_001']);
    expect(messageIdsOf(transcript)).toEqual(['msg_001']);
  });

  it('maps a preparation row to null — it renders no message row of its own', () => {
    const transcript = mergeSessionTranscript(
      [message('msg_001')],
      [attempt('attempt_001', 'msg_001')]
    );

    expect(messageIdsOf(transcript)).toEqual(['msg_001', null]);
  });

  it("maps a condensed tool run to its first part's message id", () => {
    const base = 1_000_000_000;
    const condensed = condenseTranscriptToolRuns(
      mergeSessionTranscript(
        [
          assistantToolOnlyMessageAt('msg_tool_a', base, ['ta1', 'ta2']),
          assistantToolOnlyMessageAt('msg_tool_b', base + 1000, ['tb1']),
        ],
        []
      )
    );

    expect(keysOf(condensed)).toEqual(['tool-run:ta1']);
    expect(messageIdsOf(condensed)).toEqual(['msg_tool_a']);
  });
});

describe('session transcript', () => {
  it('places preparation attempts after their trigger message', () => {
    const messages = [message('msg_001'), message('msg_002')];
    const attempts = [attempt('attempt_001', 'msg_001')];

    const transcript = mergeSessionTranscript(messages, attempts);

    expect(keysOf(transcript)).toEqual(['msg_001', 'preparation:attempt_001', 'msg_002']);
  });

  it('drops a completed orphaned preparation attempt below the loaded turn', () => {
    // The first page holds only the latest turn, but the server sends the newest
    // attempts: a completed attempt from an older turn must not stack under it.
    const transcript = mergeSessionTranscript(
      [message('msg_011')],
      [attempt('attempt_older', 'msg_001')]
    );

    expect(keysOf(transcript)).toEqual(['msg_011']);
  });

  it('keeps a running orphaned preparation attempt at the end', () => {
    const running = {
      ...attempt('attempt_running', 'msg_001'),
      status: 'running' as const,
      completedAt: undefined,
    };
    const transcript = mergeSessionTranscript([message('msg_011')], [running]);

    expect(keysOf(transcript)).toEqual(['msg_011', 'preparation:attempt_running']);
  });

  it('keeps a failed orphaned preparation attempt at the end', () => {
    const failed = {
      ...attempt('attempt_failed', 'msg_001'),
      status: 'failed' as const,
      safeError: 'invalid_configuration',
    };
    const transcript = mergeSessionTranscript([message('msg_011')], [failed]);

    expect(keysOf(transcript)).toEqual(['msg_011', 'preparation:attempt_failed']);
  });

  it('places a completed attempt after its trigger message once an older page loads it', () => {
    const transcript = mergeSessionTranscript(
      [message('msg_001'), message('msg_011')],
      [attempt('attempt_older', 'msg_001')]
    );

    expect(keysOf(transcript)).toEqual(['msg_001', 'preparation:attempt_older', 'msg_011']);
  });

  it('hides warm-reuse completed attempts that only ran synthetic sandbox markers', () => {
    const transcript = mergeSessionTranscript(
      [message('msg_001')],
      [warmReuseAttempt('attempt_warm', 'msg_001')]
    );

    expect(keysOf(transcript)).toEqual(['msg_001']);
  });

  it('keeps a running attempt even if it only has synthetic markers so far', () => {
    const running = {
      ...warmReuseAttempt('attempt_running', 'msg_001'),
      status: 'running' as const,
      completedAt: undefined,
    };
    const transcript = mergeSessionTranscript([message('msg_001')], [running]);

    expect(keysOf(transcript)).toEqual(['msg_001', 'preparation:attempt_running']);
  });

  it('opens a burst of ten visible messages inside one minute with exactly one marker, on the first message', () => {
    const messages = Array.from({ length: 10 }, (_, i) =>
      userMessageAt(`msg_burst_${i}`, 1_000_000_000 + i * 1000)
    );

    const transcript = mergeSessionTranscript(messages, []);

    expect(keysOf(transcript)).toEqual(messages.map(m => m.info.id));
    const marked = transcript.filter(
      item => item.type === 'message' && item.timeMarker !== undefined
    );
    expect(marked).toHaveLength(1);
    expect(marked[0]).toMatchObject({ message: { info: { id: 'msg_burst_0' } } });
  });

  it('marks a resumption when the gap reaches the threshold, and not one millisecond below it', () => {
    const base = 1_000_000_000;

    const atGap = mergeSessionTranscript(
      [
        userMessageAt('msg_gap_a', base),
        userMessageAt('msg_gap_b', base + TRANSCRIPT_TIME_MARKER_GAP_MS),
      ],
      []
    );
    expect(keysOf(atGap)).toEqual(['msg_gap_a', 'msg_gap_b']);
    expect(atGap.map(item => (item.type === 'message' ? item.timeMarker : undefined))).toEqual([
      { created: base, dayChanged: false },
      { created: base + TRANSCRIPT_TIME_MARKER_GAP_MS, dayChanged: false },
    ]);

    const belowGap = mergeSessionTranscript(
      [
        userMessageAt('msg_gap_c', base),
        userMessageAt('msg_gap_d', base + TRANSCRIPT_TIME_MARKER_GAP_MS - 1),
      ],
      []
    );
    expect(keysOf(belowGap)).toEqual(['msg_gap_c', 'msg_gap_d']);
    expect(belowGap[1]).toMatchObject({ type: 'message' });
    expect(belowGap[1]?.type === 'message' ? belowGap[1].timeMarker : undefined).toBeUndefined();
  });

  it('keeps the page-2 key sequence a contiguous suffix after an older message is prepended', () => {
    const minute = 60_000;
    const base = 100 * minute;
    // Page 2 as the reader first sees it: two user messages a minute apart.
    const page2 = [userMessageAt('m2', base), userMessageAt('m3', base + minute)];
    const before = keysOf(mergeSessionTranscript(page2, []));
    expect(before).toEqual(['m2', 'm3']);

    // Loading older messages prepends `m1` a minute before the page's first row.
    const merged = mergeSessionTranscript([userMessageAt('m1', base - minute), ...page2], []);
    const after = keysOf(merged);

    // FlashList anchors on row keys: the keys that were on screen must still be
    // present, unchanged and contiguous. The burst marker now rides on the
    // message item, so it moving from `m2` to `m1` changes no key.
    expect(isContiguousSuffix(before, after)).toBe(true);
    expect(after).toEqual(['m1', 'm2', 'm3']);
    expect(merged[0]).toMatchObject({ type: 'message', timeMarker: { created: base - minute } });
    expect(merged[1]).toMatchObject({ type: 'message' });
    expect(merged[1]?.type === 'message' ? merged[1].timeMarker : undefined).toBeUndefined();
  });

  it('keeps a condensed tool run key when an older tool-only page is prepended', () => {
    const base = 1_000_000_000;
    // Page 2 as the reader first sees it: a lone tool-only message condenses to
    // its message row, because a run of one falls back to the message.
    const page2 = [assistantToolOnlyMessageAt('m2', base, ['t2'])];
    const before = condenseTranscriptToolRuns(mergeSessionTranscript(page2, []));
    expect(keysOf(before)).toEqual(['m2']);

    // Loading older messages prepends an older tool-only message in the same
    // burst: its part joins t2 into one run. The carried map pins the run to the
    // key the row was already on screen under, so FlashList holds the viewport.
    const merged = mergeSessionTranscript(
      [assistantToolOnlyMessageAt('m1', base - 1000, ['t1']), ...page2],
      []
    );
    const after = keysOf(
      condenseTranscriptToolRuns(merged, collectTranscriptItemKeysByPart(before))
    );

    expect(after).toEqual(['m2']);
    expect(isContiguousSuffix(keysOf(before), after)).toBe(true);

    // With no carried map the output is byte-identical to before this change:
    // the run still names itself after its first part. The component is what
    // threads the map; the pure contract stays the same.
    expect(keysOf(condenseTranscriptToolRuns(merged))).toEqual(['tool-run:t1']);
  });

  it('marks a day change even when the gap is small, carrying dayChanged on the marker', () => {
    const beforeMidnight = new Date(2026, 0, 1, 23, 59, 30).getTime();
    const afterMidnight = new Date(2026, 0, 2, 0, 0, 10).getTime();

    const transcript = mergeSessionTranscript(
      [userMessageAt('msg_day_a', beforeMidnight), userMessageAt('msg_day_b', afterMidnight)],
      []
    );

    expect(keysOf(transcript)).toEqual(['msg_day_a', 'msg_day_b']);
    expect(transcript[0]).toMatchObject({ type: 'message', timeMarker: { dayChanged: false } });
    expect(transcript[1]).toMatchObject({ type: 'message', timeMarker: { dayChanged: true } });
  });

  it('carries dayChanged false on every marker except a true day change', () => {
    const beforeMidnight = new Date(2026, 0, 1, 23, 59, 30).getTime();
    const afterMidnight = new Date(2026, 0, 2, 0, 0, 10).getTime();
    const later = afterMidnight + 60_000;

    const transcript = mergeSessionTranscript(
      [
        userMessageAt('msg_dc_a', beforeMidnight),
        userMessageAt('msg_dc_b', afterMidnight),
        userMessageAt('msg_dc_c', later),
      ],
      []
    );

    const markers = transcript.flatMap(item =>
      item.type === 'message' && item.timeMarker ? [item.timeMarker] : []
    );
    expect(markers.map(marker => marker.dayChanged)).toEqual([false, true]);
  });

  it('drops an invisible message and its would-be marker, keeping the surviving marker count', () => {
    const base = 1_000_000_000;
    const withoutInvisible = mergeSessionTranscript(
      [
        userMessageAt('msg_vis_a', base),
        userMessageAt('msg_vis_b', base + TRANSCRIPT_TIME_MARKER_GAP_MS),
      ],
      []
    );
    const withInvisible = mergeSessionTranscript(
      [
        userMessageAt('msg_vis_a', base),
        assistantMessageWithStepStartOnly('msg_hidden', base + 10_000),
        userMessageAt('msg_vis_b', base + TRANSCRIPT_TIME_MARKER_GAP_MS),
      ],
      []
    );

    expect(keysOf(withInvisible)).toEqual(['msg_vis_a', 'msg_vis_b']);
    expect(keysOf(withInvisible)).toEqual(keysOf(withoutInvisible));
  });

  it('keeps a sanitized-empty user message when its delivery failed', () => {
    const failedMessage = userMessageWithText('msg_failed', '<script>hidden</script>');

    const transcript = mergeSessionTranscript([failedMessage], [], {
      deliveryStates: new Map([
        [failedMessage.info.id, { status: 'failed', error: 'nope', reason: 'exhausted' }],
      ]),
    });

    expect(keysOf(transcript)).toEqual(['msg_failed']);
  });

  it('keeps an invalid-timestamp message visible without a marker and without resetting the run', () => {
    const base = 1_000_000_000;
    const transcript = mergeSessionTranscript(
      [
        userMessageAt('msg_time_a', base),
        userMessageWithCreatedAt('msg_time_b', undefined),
        userMessageAt('msg_time_c', base + 2000),
      ],
      []
    );

    expect(keysOf(transcript)).toEqual(['msg_time_a', 'msg_time_b', 'msg_time_c']);

    const maxValueTranscript = mergeSessionTranscript(
      [
        userMessageAt('msg_max_a', base),
        userMessageWithCreatedAt('msg_max_b', Number.MAX_VALUE),
        userMessageAt('msg_max_c', base + 2000),
      ],
      []
    );
    expect(keysOf(maxValueTranscript)).toEqual(['msg_max_a', 'msg_max_b', 'msg_max_c']);
  });

  it('assigns each marker to the message that opens its burst and to no other', () => {
    const base = 1_000_000_000;
    const beforeMidnight = new Date(2026, 0, 1, 23, 59, 30).getTime();
    const afterMidnight = new Date(2026, 0, 2, 0, 0, 10).getTime();

    const transcript = mergeSessionTranscript(
      [
        userMessageAt('msg_open_a', base),
        userMessageAt('msg_burst_b', base + 1000),
        userMessageAt('msg_gap_c', base + 1000 + TRANSCRIPT_TIME_MARKER_GAP_MS),
        userMessageAt('msg_day_d', beforeMidnight),
        userMessageAt('msg_day_e', afterMidnight),
      ],
      []
    );

    // The burst opener, the resumption after the gap, and the first message of
    // the new day carry a marker; the message inside each burst does not.
    const markedIds = transcript.flatMap(item =>
      item.type === 'message' && item.timeMarker ? [item.message.info.id] : []
    );
    expect(markedIds).toEqual(['msg_open_a', 'msg_gap_c', 'msg_day_d', 'msg_day_e']);
    expect(keysOf(transcript)).toEqual([
      'msg_open_a',
      'msg_burst_b',
      'msg_gap_c',
      'msg_day_d',
      'msg_day_e',
    ]);
  });

  it('renders visible assistant messages and markers alongside user messages', () => {
    const transcript = mergeSessionTranscript(
      [
        userMessageAt('msg_user', 1_000_000_000),
        assistantMessageWithTextAt('msg_asst', 1_000_000_100),
      ],
      []
    );

    expect(keysOf(transcript)).toEqual(['msg_user', 'msg_asst']);
  });

  it('renders one unconfirmed submission as one message item', () => {
    // Production (ses_f58dc0cebfffJoPUmXs05c76pv): the client materialises one
    // row per prompt, keyed by the `messageId` the send carries, and the server
    // honors that id (the run's id `msg_0a72cbf8f000Ab0W20uOzcDzjS` is the
    // client format), so the submission renders once whether or not the
    // authoritative `message.updated` — here rejected wholesale
    // (`event_batch_rejected`) — ever lands.
    const optimistic = syntheticUserMessageWithText('msg_opt', 'Continue');

    const transcript = mergeSessionTranscript([optimistic], []);
    expect(transcript.filter(item => item.type === 'message')).toHaveLength(1);
    expect(keysOf(transcript)).toEqual(['msg_opt']);

    // The recorded failed run keeps that one row, so the typed failure footer
    // stays attached to the submission that failed.
    const failed = mergeSessionTranscript([optimistic], [], {
      deliveryStates: new Map([
        ['msg_opt', { status: 'failed', error: 'Unauthorized: Unauthorized', reason: 'exhausted' }],
      ]),
    });
    expect(keysOf(failed)).toEqual(['msg_opt']);
  });

  it('keeps two submissions that carry the same prompt as two rows', () => {
    // The reported session submitted twice within 1.5 s (22:25:57.431Z and
    // 22:25:59.068Z: two runs, two ids). Two rows with the same prompt are two
    // submissions the user made; merging them by prompt text would drop one.
    const first = syntheticUserMessageWithText('msg_first', 'Continue');
    const second = syntheticUserMessageWithText('msg_second', 'Continue');

    expect(
      mergeSessionTranscript([first, second], []).filter(i => i.type === 'message')
    ).toHaveLength(2);
  });

  it('keeps two confirmed rows with the same prompt as two submissions', () => {
    const first = userMessageWithTextAt('msg_first', 1_000_000_000, 'Continue');
    const second = userMessageWithTextAt('msg_second', 1_000_000_000 + 60_000, 'Continue');

    const transcript = mergeSessionTranscript([first, second], []);
    expect(transcript.filter(item => item.type === 'message')).toHaveLength(2);
  });

  it('drops an unconfirmed row with no renderable content instead of an empty stub', () => {
    // The optimistic row materialised for a prompt whose text never became
    // renderable: a confirmed row would wait for its parts to stream, but
    // nothing will fill a client-materialised one — it must not leave an
    // empty bubble.
    const stub = {
      info: { ...message('msg_stub').info, synthetic: true },
      parts: [],
    };
    const transcript = mergeSessionTranscript([stub], []);
    expect(transcript.filter(item => item.type === 'message')).toHaveLength(0);

    // With the run recorded failed the row stays for the typed footer.
    const failed = mergeSessionTranscript([stub], [], {
      deliveryStates: new Map([
        ['msg_stub', { status: 'failed', error: 'boom', reason: 'execution' }],
      ]),
    });
    expect(keysOf(failed)).toEqual(['msg_stub']);

    // A confirmed zero-part row keeps the transient rendering.
    const transient = mergeSessionTranscript([message('msg_transient')], []);
    expect(keysOf(transient)).toEqual(['msg_transient']);
  });

  it('drops a confirmed zero-part row when the transcript is final', () => {
    // A stored session opened read-only has no live writer, so no part can
    // arrive for this row. Rendering it painted an empty user bubble under a
    // time marker whose content never came (stored-session finding).
    const phantom = message('msg_phantom');
    const options = { dropUnrenderableUserRows: true };

    expect(mergeSessionTranscript([phantom], [], options)).toEqual([]);

    // A delivery failure still owns its typed footer.
    expect(
      keysOf(
        mergeSessionTranscript([phantom], [], {
          ...options,
          deliveryStates: new Map([
            ['msg_phantom', { status: 'failed', error: 'boom', reason: 'execution' }],
          ]),
        })
      )
    ).toEqual(['msg_phantom']);

    // A row that renders content is untouched.
    expect(
      keysOf(
        mergeSessionTranscript(
          [userMessageWithText('msg_real', 'Repair the billing run')],
          [],
          options
        )
      )
    ).toEqual(['msg_real']);
  });

  it('keeps a contentless assistant failure in a read-only stored session', () => {
    // Read-only drops the user rows that render nothing, but a response that
    // failed before producing parts still owns its failure footer and Retry.
    const base = 1_000_000_000;
    const options = { dropUnrenderableUserRows: true };
    const phantomUser = message('msg_phantom_user');
    const failedResponse = {
      ...assistantMessageWithStepStartOnly('msg_failed_response', base),
      // A response that failed before producing any part: the stored record
      // carries the error and nothing else.
      parts: [],
      info: {
        ...assistantMessageWithStepStartOnly('msg_failed_response', base).info,
        error: { name: 'APIError' as const, data: { message: 'boom', isRetryable: false } },
      },
    };

    expect(keysOf(mergeSessionTranscript([phantomUser, failedResponse], [], options))).toEqual([
      'msg_failed_response',
    ]);
  });

  it('keeps every unchanged item identity when only the last message changes', () => {
    const base = 1_000_000_000;
    const first = userMessageAt('msg_first', base);
    const second = assistantToolOnlyMessageAt('msg_second', base + 60_000, ['t2']);
    const attempts = [attempt('attempt_1', 'msg_first')];

    const before = mergeSessionTranscript([first, second], attempts);

    // Only the last message's object changes; the other message and the
    // preparation attempt keep their identity.
    const changed = assistantToolOnlyMessageAt('msg_second', base + 60_000, ['t2', 't3']);
    const after = mergeSessionTranscript([first, changed], attempts);

    expect(after[0]).toBe(before[0]);
    expect(after[0]).toMatchObject({ type: 'message', message: first });
    expect(after[1]).toBe(before[1]);
    expect(after[1]).toMatchObject({ type: 'preparation' });
    expect(after[2]).not.toBe(before[2]);
    expect(after[2]).toMatchObject({ type: 'message', message: changed });
    // Reusing the item carries its time marker object along with it.
    expect(after[0]?.type === 'message' ? after[0].timeMarker : undefined).toBe(
      before[0]?.type === 'message' ? before[0].timeMarker : undefined
    );
  });

  it('rebuilds a message item when a prepend moves its time marker', () => {
    const base = 1_000_000_000;
    const page = [userMessageAt('m2', base)];
    const before = mergeSessionTranscript(page, []);

    // A message inside the same burst as `m2` opens the marker; `m2` now sits
    // inside that burst and must lose its marker rather than keep the stale one.
    const after = mergeSessionTranscript([userMessageAt('m1', base - 1000), ...page], []);

    expect(before[0]).toMatchObject({ type: 'message', timeMarker: { created: base } });
    expect(after[1]).not.toBe(before[0]);
    expect(after[1]).toMatchObject({ type: 'message', message: page[0] });
    expect(after[1]?.type === 'message' ? after[1].timeMarker : undefined).toBeUndefined();
  });
});

describe('condenseTranscriptToolRuns', () => {
  it('merges two consecutive tool-only assistant messages into one run in order', () => {
    const base = 1_000_000_000;
    const messages = [
      assistantToolOnlyMessageAt('msg_tool_a', base, ['ta1', 'ta2']),
      assistantToolOnlyMessageAt('msg_tool_b', base + 1000, ['tb1']),
    ];

    const condensed = condenseTranscriptToolRuns(mergeSessionTranscript(messages, []));

    expect(keysOf(condensed)).toEqual(['tool-run:ta1']);
    const run = condensed.find(item => item.type === 'tool-run');
    expect(run?.parts.map(part => part.id)).toEqual(['ta1', 'ta2', 'tb1']);
  });

  it('keeps a run key when a lone tool row becomes a run while streaming', () => {
    const base = 1_000_000_000;
    // A lone tool-only message first renders as its message row (a run of one).
    const page1 = [assistantToolOnlyMessageAt('m1', base, ['t1'])];
    const before = condenseTranscriptToolRuns(mergeSessionTranscript(page1, []));
    expect(keysOf(before)).toEqual(['m1']);

    // A later assistant message's leading tool part streams in and joins the run.
    // The carried map pins the run to the key the row already had.
    const after = condenseTranscriptToolRuns(
      mergeSessionTranscript(
        [
          assistantToolOnlyMessageAt('m1', base, ['t1']),
          assistantToolOnlyMessageAt('m2', base + 1000, ['t2']),
        ],
        []
      ),
      collectTranscriptItemKeysByPart(before)
    );

    expect(keysOf(after)).toEqual(['m1']);
  });

  it('falls back to the first part id when a carried key is already taken', () => {
    const base = 1_000_000_000;
    // One run holds four parts and keys every one of them `tool-run:t1`.
    const before = condenseTranscriptToolRuns(
      mergeSessionTranscript([assistantToolOnlyMessageAt('m1', base, ['t1', 't2', 't3', 't4'])], [])
    );
    expect(keysOf(before)).toEqual(['tool-run:t1']);

    // The run now splits at a user message. The first half reuses the carried
    // key; the second half can no longer take it and falls back to its own
    // first part's id, so one carried key is never emitted twice.
    const after = condenseTranscriptToolRuns(
      mergeSessionTranscript(
        [
          assistantToolOnlyMessageAt('m1', base, ['t1', 't2']),
          userMessageWithTextAt('u', base + 500, 'between'),
          assistantToolOnlyMessageAt('m2', base + 1000, ['t3', 't4']),
        ],
        []
      ),
      collectTranscriptItemKeysByPart(before)
    );

    expect(keysOf(after)).toEqual(['tool-run:t1', 'u', 'tool-run:t3']);
  });

  it.each([true, false])(
    'reserves a later failed message key after a run adopted it (retryable: %s)',
    isRetryable => {
      const base = 1_000_000_000;
      const owner = assistantToolOnlyMessageAt('m2', base + 1000, ['t2']);
      const lone = condenseTranscriptToolRuns(mergeSessionTranscript([owner], []));
      const older = assistantToolOnlyMessageAt('m1', base, ['t1a', 't1b']);
      const joined = condenseTranscriptToolRuns(
        mergeSessionTranscript([older, owner], []),
        collectTranscriptItemKeysByPart(lone)
      );
      expect(keysOf(joined)).toEqual(['m2']);

      const failed = {
        ...owner,
        info: {
          ...owner.info,
          error: { name: 'APIError' as const, data: { message: 'boom', isRetryable } },
        },
      };
      const after = condenseTranscriptToolRuns(
        mergeSessionTranscript([older, failed], []),
        collectTranscriptItemKeysByPart(joined)
      );

      expect(keysOf(after)).toEqual(['tool-run:t1a', 'm2']);
      expect(after[1]).toMatchObject({ type: 'message', message: failed });
      expect(toolPartCount(after)).toBe(3);
    }
  );

  it('reserves a later plain fragment key after a run adopted it', () => {
    const base = 1_000_000_000;
    const owner = assistantToolOnlyMessageAt('m2', base + 1000, ['t2']);
    const lone = condenseTranscriptToolRuns(mergeSessionTranscript([owner], []));
    const older = assistantToolOnlyMessageAt('m1', base, ['t1a', 't1b']);
    const joined = condenseTranscriptToolRuns(
      mergeSessionTranscript([older, owner], []),
      collectTranscriptItemKeysByPart(lone)
    );
    const after = condenseTranscriptToolRuns(
      mergeSessionTranscript(
        [older, assistantTextThenToolsMessageAt('m2', base + 1000, ['t2'])],
        []
      ),
      collectTranscriptItemKeysByPart(joined)
    );

    expect(keysOf(after)).toEqual(['tool-run:t1a', 'm2']);
    expect(toolPartCount(after)).toBe(3);
  });

  it('reserves the default key of a later run when an adopted run splits again', () => {
    const base = 1_000_000_000;
    const owner = assistantToolOnlyMessageAt('m2', base + 1000, ['t2a', 't2b']);
    const before = condenseTranscriptToolRuns(mergeSessionTranscript([owner], []));
    const older = assistantToolOnlyMessageAt('m1', base, ['t1a', 't1b']);
    const joined = condenseTranscriptToolRuns(
      mergeSessionTranscript([older, owner], []),
      collectTranscriptItemKeysByPart(before)
    );
    expect(keysOf(joined)).toEqual(['tool-run:t2a']);
    const after = condenseTranscriptToolRuns(
      mergeSessionTranscript([older, userMessageWithTextAt('u', base + 500, 'between'), owner], []),
      collectTranscriptItemKeysByPart(joined)
    );

    expect(keysOf(after)).toEqual(['tool-run:t1a', 'u', 'tool-run:t2a']);
    expect(toolPartCount(after)).toBe(4);
  });

  it('splits the run around a user message', () => {
    const base = 1_000_000_000;
    const messages = [
      assistantToolOnlyMessageAt('msg_tool_a', base, ['ta1', 'ta2']),
      userMessageWithTextAt('msg_user', base + 500, 'between'),
      assistantToolOnlyMessageAt('msg_tool_b', base + 1000, ['tb1', 'tb2']),
    ];

    const condensed = condenseTranscriptToolRuns(mergeSessionTranscript(messages, []));

    expect(keysOf(condensed)).toEqual(['tool-run:ta1', 'msg_user', 'tool-run:tb1']);
  });

  it('splits the run at every message that carries a time marker, keeping the markers', () => {
    const base = 1_000_000_000;
    const messages = [
      assistantToolOnlyMessageAt('msg_tool_a', base, ['ta1', 'ta2']),
      assistantToolOnlyMessageAt('msg_tool_b', base + TRANSCRIPT_TIME_MARKER_GAP_MS, [
        'tb1',
        'tb2',
      ]),
    ];

    const condensed = condenseTranscriptToolRuns(mergeSessionTranscript(messages, []));

    // A marked message is a burst boundary exactly as the standalone marker item
    // was, and each marker rides on the run that opens its burst.
    expect(keysOf(condensed)).toEqual(['tool-run:ta1', 'tool-run:tb1']);
    expect(condensed.map(item => (item.type === 'tool-run' ? item.timeMarker : undefined))).toEqual(
      [
        { created: base, dayChanged: false },
        { created: base + TRANSCRIPT_TIME_MARKER_GAP_MS, dayChanged: false },
      ]
    );
  });

  it('carries a mixed message trailing tool run into the following message', () => {
    const base = 1_000_000_000;
    const messages = [
      assistantTextThenToolsMessageAt('msg_mixed', base, ['tm1']),
      assistantToolOnlyMessageAt('msg_tool_b', base + 1000, ['tb1']),
    ];

    const condensed = condenseTranscriptToolRuns(mergeSessionTranscript(messages, []));

    // The text fragment precedes the run: text, read, bash reads as text then a
    // single "<2> items" row instead of two expanded cards.
    expect(keysOf(condensed)).toEqual(['message-parts:msg_mixed:msg_mixed:text', 'tool-run:tm1']);
    const run = condensed.find(item => item.type === 'tool-run');
    expect(run?.parts.map(part => part.id)).toEqual(['tm1', 'tb1']);
    const fragment = condensed.find(item => item.type === 'message');
    expect(fragment?.type === 'message' ? fragment.parts?.map(part => part.id) : []).toEqual([
      'msg_mixed:text',
    ]);
  });

  it('prepends a mixed message leading tool run to the preceding run', () => {
    const base = 1_000_000_000;
    const messages = [
      assistantToolOnlyMessageAt('msg_tool_a', base, ['ta1', 'ta2']),
      // Tools then text: the mixed message's leading tools join the run.
      assistantMixedMessageAt('msg_mixed', base + 1000, ['tm1']),
    ];

    const condensed = condenseTranscriptToolRuns(mergeSessionTranscript(messages, []));

    expect(keysOf(condensed)).toEqual(['tool-run:ta1', 'message-parts:msg_mixed:msg_mixed:text']);
    const run = condensed.find(item => item.type === 'tool-run');
    expect(run?.parts.map(part => part.id)).toEqual(['ta1', 'ta2', 'tm1']);
  });

  it('splits a mixed assistant message around its text so tool runs stay independent', () => {
    const base = 1_000_000_000;
    const messages = [
      assistantToolOnlyMessageAt('msg_tool_a', base, ['ta1', 'ta2']),
      assistantMixedMessageAt('msg_mixed', base + 1000, ['tm1', 'tm2']),
      assistantToolOnlyMessageAt('msg_tool_b', base + 2000, ['tb1', 'tb2']),
    ];

    const condensed = condenseTranscriptToolRuns(mergeSessionTranscript(messages, []));

    expect(keysOf(condensed)).toEqual([
      'tool-run:ta1',
      'message-parts:msg_mixed:msg_mixed:text',
      'tool-run:tb1',
    ]);
    const runs = condensed.filter(item => item.type === 'tool-run');
    expect(runs.map(run => run.parts.map(part => part.id))).toEqual([
      ['ta1', 'ta2', 'tm1', 'tm2'],
      ['tb1', 'tb2'],
    ]);
    const mixed = condensed.find(item => item.type === 'message');
    expect(mixed?.message.info.id).toBe('msg_mixed');
    expect(mixed?.type === 'message' ? mixed.parts?.map(part => part.id) : []).toEqual([
      'msg_mixed:text',
    ]);
    expect(toolPartCount(condensed)).toBe(toolPartCount(mergeSessionTranscript(messages, [])));
  });

  it('keeps a lone mixed-message tool part expanded inside its message', () => {
    const base = 1_000_000_000;
    const messages = [assistantTextThenToolsMessageAt('msg_mixed', base, ['tm1'])];

    const condensed = condenseTranscriptToolRuns(mergeSessionTranscript(messages, []));

    // A run of one is not condensed, so the message item is unchanged.
    expect(keysOf(condensed)).toEqual(['msg_mixed']);
    const lone = condensed.find(item => item.type === 'message');
    expect(lone?.type === 'message' ? lone.parts : undefined).toBeUndefined();
  });

  it('emits the run-of-one fallback fragment with `parts` when the message holds more visible parts', () => {
    const base = 1_000_000_000;
    // The message's first visible part is a lone condensable tool call, then a
    // text part, then a run of two tools. The lone tool's run of one falls back
    // to the message's plain rendering and starts a fragment; the text part joins
    // it and the trailing run flushes it. The fragment holds two of the message's
    // four visible parts, so it must carry `parts` — the count travels with the
    // run entry, and the fallback reads it rather than re-filtering the message.
    const messages = [assistantToolTextToolMessageAt('msg_fallback', base, ['fa1', 'fb1', 'fb2'])];

    const condensed = condenseTranscriptToolRuns(mergeSessionTranscript(messages, []));

    expect(keysOf(condensed)).toEqual(['message-parts:msg_fallback:fa1', 'tool-run:fb1']);
    const fragment = condensed.find(item => item.type === 'message');
    expect(fragment?.type === 'message' ? fragment.parts?.map(part => part.id) : []).toEqual([
      'fa1',
      'msg_fallback:text',
    ]);
    const run = condensed.find(item => item.type === 'tool-run');
    expect(run?.parts.map(part => part.id)).toEqual(['fb1', 'fb2']);
  });

  it('emits the run-of-one fallback fragment without `parts` when it is the message’s only visible part', () => {
    const base = 1_000_000_000;
    // A hidden `plan_enter` part renders nothing, so the message's visible count
    // is one: the run of one is the whole message, and the fallback re-emits the
    // unchanged item with no `parts`, exactly as it rendered before condensing.
    const messages = [
      {
        ...assistantToolOnlyMessageAt('msg_hidden_lone', base, []),
        parts: [toolPart('hp1', 'plan_enter'), toolPart('hr1')],
      },
    ];

    const condensed = condenseTranscriptToolRuns(mergeSessionTranscript(messages, []));

    expect(keysOf(condensed)).toEqual(['msg_hidden_lone']);
    const lone = condensed.find(item => item.type === 'message');
    expect(lone?.type === 'message' ? lone.parts : undefined).toBeUndefined();
  });

  it('keeps the original message item for a run of one', () => {
    const base = 1_000_000_000;
    const messages = [assistantToolOnlyMessageAt('msg_lone', base, ['t1'])];

    const condensed = condenseTranscriptToolRuns(mergeSessionTranscript(messages, []));

    expect(keysOf(condensed)).toEqual(['msg_lone']);
    expect(condensed.some(item => item.type === 'tool-run')).toBe(false);
  });

  it('keeps the burst marker when a marked message opens a run of one', () => {
    const base = 1_000_000_000;
    // The first message of the page opens a burst, and its only visible part is
    // a lone tool call: the run collapses back to the message fragment, which
    // must still carry the marker or the reader loses the timestamp.
    const messages = [assistantToolOnlyMessageAt('msg_lone_marked', base, ['t1'])];

    const condensed = condenseTranscriptToolRuns(mergeSessionTranscript(messages, []));

    expect(keysOf(condensed)).toEqual(['msg_lone_marked']);
    const lone = condensed.find(item => item.type === 'message');
    expect(lone?.type === 'message' ? lone.timeMarker : undefined).toEqual({
      created: base,
      dayChanged: false,
    });
  });

  it('keeps the burst marker when a lone tool run follows a hidden message', () => {
    const base = 1_000_000_000;
    // A marked resumption whose only visible part is a lone tool call: the run
    // of one falls back to the message fragment and keeps its marker.
    const messages = [
      userMessageAt('msg_open', base),
      assistantToolOnlyMessageAt('msg_resume', base + TRANSCRIPT_TIME_MARKER_GAP_MS, ['t1']),
    ];

    const condensed = condenseTranscriptToolRuns(mergeSessionTranscript(messages, []));

    const resumed = condensed.find(
      item => item.type === 'message' && item.message.info.id === 'msg_resume'
    );
    expect(resumed?.type === 'message' ? resumed.timeMarker : undefined).toEqual({
      created: base + TRANSCRIPT_TIME_MARKER_GAP_MS,
      dayChanged: false,
    });
  });

  it('keeps a failed last tool call in the run so the row can show its status', () => {
    const base = 1_000_000_000;
    const failedPart = {
      ...toolPart('ta2'),
      state: {
        status: 'error' as const,
        input: {},
        error: 'boom',
        time: { start: 0, end: 1 },
      },
    };
    const failedMessage = {
      ...assistantToolOnlyMessageAt('msg_tool_failed', base + 1000, []),
      parts: [failedPart],
    };

    const condensed = condenseTranscriptToolRuns(
      mergeSessionTranscript(
        [assistantToolOnlyMessageAt('msg_tool_a', base, ['ta1']), failedMessage],
        []
      )
    );

    const run = condensed.find(item => item.type === 'tool-run');
    expect(run?.parts.map(part => part.id)).toEqual(['ta1', 'ta2']);
    expect(run?.parts.at(-1)?.state.status).toBe('error');
  });

  it('excludes hidden plan-mode tool parts from the run and its count', () => {
    const base = 1_000_000_000;
    // plan_enter renders nothing on the session page, so the run must count and
    // list only the visible parts — matching what the off path renders.
    const planThenRead = {
      ...assistantToolOnlyMessageAt('msg_plan_a', base, []),
      parts: [toolPart('tp1', 'plan_enter'), toolPart('ra1')],
    };
    const messages = [planThenRead, assistantToolOnlyMessageAt('msg_tool_b', base + 1000, ['tb1'])];

    const condensed = condenseTranscriptToolRuns(mergeSessionTranscript(messages, []));

    const run = condensed.find(item => item.type === 'tool-run');
    expect(run?.parts.map(part => part.id)).toEqual(['ra1', 'tb1']);
    expect(toolPartCount(condensed)).toBe(2);
  });

  it('keeps the message item when a run holds only one visible tool part behind hidden ones', () => {
    const base = 1_000_000_000;
    const planThenRead = {
      ...assistantToolOnlyMessageAt('msg_plan_lone', base, []),
      parts: [toolPart('tp1', 'plan_enter'), toolPart('r1')],
    };

    const condensed = condenseTranscriptToolRuns(mergeSessionTranscript([planThenRead], []));

    expect(keysOf(condensed)).toEqual(['msg_plan_lone']);
    expect(condensed.some(item => item.type === 'tool-run')).toBe(false);
  });

  it('preserves every tool part across the condensed run', () => {
    const base = 1_000_000_000;
    const messages = [
      assistantToolOnlyMessageAt('msg_tool_a', base, ['ta1', 'ta2']),
      assistantToolOnlyMessageAt('msg_tool_b', base + 1000, ['tb1']),
    ];
    const transcript = mergeSessionTranscript(messages, []);

    const condensed = condenseTranscriptToolRuns(transcript);

    expect(toolPartCount(condensed)).toBe(toolPartCount(transcript));
    expect(toolPartCount(condensed)).toBe(3);
  });

  it('ends the run at a failed tool-only assistant turn so its failure footer renders', () => {
    const base = 1_000_000_000;
    const failed = {
      ...assistantToolOnlyMessageAt('msg_failed', base + 1000, []),
      // A message-level failure: the turn renders a failure footer with Retry
      // instead of a condensed row, so it must split the run.
      info: {
        ...assistantToolOnlyMessageAt('msg_failed', base + 1000, []).info,
        error: {
          name: 'APIError' as const,
          data: { message: 'boom', isRetryable: true },
        },
      },
      parts: [toolPart('tf1')],
    };
    const messages = [
      assistantToolOnlyMessageAt('msg_tool_a', base, ['ta1', 'ta2']),
      failed,
      assistantToolOnlyMessageAt('msg_tool_c', base + 2000, ['tc1', 'tc2']),
    ];

    const transcript = mergeSessionTranscript(messages, []);
    const condensed = condenseTranscriptToolRuns(transcript);

    expect(keysOf(condensed)).toEqual(['tool-run:ta1', 'msg_failed', 'tool-run:tc1']);
    const failedItem = condensed.find(item => keysOf([item])[0] === 'msg_failed');
    expect(failedItem?.type).toBe('message');
    for (const item of condensed) {
      if (item.type === 'tool-run') {
        expect(item.parts.map(part => part.id)).not.toContain('tf1');
      }
    }
    expect(toolPartCount(condensed)).toBe(toolPartCount(transcript));
  });
});

describe('condenseTranscriptToolRuns caching', () => {
  const base = 1_000_000_000;

  function streamingScenario() {
    const prefixTools = assistantToolOnlyMessageAt('msg_prefix_tools', base, ['pt1', 'pt2']);
    const prefixPlain = assistantMessageWithTextAt('msg_prefix_plain', base + 500);
    const prefixUser = userMessageWithTextAt('msg_prefix_user', base + 1000, 'next');
    const split = assistantMixedMessageAt('msg_split', base + 2000, ['sp1', 'sp2']);
    const tail = assistantMessageWithTextAt('msg_tail', base + 3000);
    const changedTail = {
      ...tail,
      parts: tail.parts.map(part => ({ ...part, text: 'streamed delta' })),
    };
    const before = mergeSessionTranscript([prefixTools, prefixPlain, prefixUser, split, tail], []);
    const after = mergeSessionTranscript(
      [prefixTools, prefixPlain, prefixUser, split, changedTail],
      []
    );
    return { before, after };
  }

  function expectPrefixItemsReused(
    first: ReturnType<typeof condenseTranscriptToolRuns>,
    second: ReturnType<typeof condenseTranscriptToolRuns>
  ) {
    const prefixCount = first.length - 1;
    for (let index = 0; index < prefixCount; index += 1) {
      expect(second[index]).toBe(first[index]);
    }
    const firstSplit = first.find(
      item => item.type === 'message' && item.message.info.id === 'msg_split'
    );
    const secondSplit = second.find(
      item => item.type === 'message' && item.message.info.id === 'msg_split'
    );
    expect(firstSplit).toBeDefined();
    expect(secondSplit).toBe(firstSplit);
    if (firstSplit?.type === 'message' && secondSplit?.type === 'message') {
      expect(secondSplit.parts).toBe(firstSplit.parts);
    }
  }

  it('reuses unchanged condensed items and fragments while streaming the tail delta', () => {
    clearCondenseTranscriptCache();
    const { before, after } = streamingScenario();

    const first = condenseTranscriptToolRuns(before);
    resetTranscriptMemoCalls();
    const second = condenseTranscriptToolRuns(after);

    expectPrefixItemsReused(first, second);
    expect(second).not.toBe(first);
    // The cached prefix is not walked again: only the changed tail is built.
    expect(transcriptMemoCalls).toEqual({
      visibleParts: 1,
      messageFragment: 1,
      toolRun: 0,
    });
  });

  it('reuses unchanged condensed items when carried keys are passed across a tail delta', () => {
    clearCondenseTranscriptCache();
    const { before, after } = streamingScenario();

    const first = condenseTranscriptToolRuns(before);
    const carried = collectTranscriptItemKeysByPart(first);
    resetTranscriptMemoCalls();
    const second = condenseTranscriptToolRuns(after, carried);

    expectPrefixItemsReused(first, second);
    expect(keysOf(second)).toEqual(keysOf(first));
    expect(transcriptMemoCalls).toEqual({
      visibleParts: 1,
      messageFragment: 1,
      toolRun: 0,
    });
  });

  it('reuses cached prefix part keys when collecting keys for a streamed tail delta', () => {
    clearCondenseTranscriptCache();
    const { before, after } = streamingScenario();

    const first = condenseTranscriptToolRuns(before);
    const carried = collectTranscriptItemKeysByPart(first);
    const second = condenseTranscriptToolRuns(after, carried);
    const prefixPartIds = new Set([
      'pt1',
      'pt2',
      'sp1',
      'sp2',
      'msg_prefix_plain:text',
      'msg_prefix_user:text',
      'msg_split:text',
    ]);

    resetTranscriptMemoCalls();
    const collectWithSetSpy = () => {
      const setSpy = vi.spyOn(Map.prototype, 'set');
      try {
        const keys = collectTranscriptItemKeysByPart(second);
        const prefixInsertions = setSpy.mock.calls.filter(
          ([key]) => typeof key === 'string' && prefixPartIds.has(key)
        );
        return { keys, prefixInsertions };
      } finally {
        setSpy.mockRestore();
      }
    };
    const { keys: secondKeys, prefixInsertions } = collectWithSetSpy();

    // Only the changed tail is walked: no visible-part memo calls or Map.set
    // insertions for the cached prefix items.
    expect(transcriptMemoCalls.visibleParts).toBe(1);
    expect(prefixInsertions).toHaveLength(0);

    const expected = [
      ['msg_prefix_plain:text', 'msg_prefix_plain'],
      ['msg_prefix_user:text', 'msg_prefix_user'],
      ['msg_split:text', 'message-parts:msg_split:msg_split:text'],
      ['msg_tail:text', 'msg_tail'],
      ['pt1', 'tool-run:pt1'],
      ['pt2', 'tool-run:pt1'],
      ['sp1', 'tool-run:sp1'],
      ['sp2', 'tool-run:sp1'],
    ] as const;
    expect(secondKeys.size).toBe(expected.length);
    expect([...secondKeys].sort(([left], [right]) => left.localeCompare(right))).toEqual(expected);

    resetTranscriptMemoCalls();
    expect(collectTranscriptItemKeysByPart(second)).toBe(secondKeys);
    expect(transcriptMemoCalls.visibleParts).toBe(0);
  });

  it('tracks overlay deletions, size changes, and additions across carried-key deltas', () => {
    clearCondenseTranscriptCache();
    const prefixTools = assistantToolOnlyMessageAt('msg_prefix_tools', base, ['pt1', 'pt2']);
    const prefixPlain = assistantMessageWithTextAt('msg_prefix_plain', base + 500);
    const prefixUser = userMessageWithTextAt('msg_prefix_user', base + 1000, 'next');
    const split = assistantMixedMessageAt('msg_split', base + 2000, ['sp1', 'sp2']);
    const tail = assistantMessageWithTextAt('msg_tail', base + 3000);

    const first = condenseTranscriptToolRuns(
      mergeSessionTranscript([prefixTools, prefixPlain, prefixUser, split, tail], [])
    );
    const firstKeys = collectTranscriptItemKeysByPart(first);
    const sizeBefore = firstKeys.size;
    expect(firstKeys.has('msg_tail:text')).toBe(true);

    // Removing the suffix after the cached prefix deletes its part id through the
    // overlay and decrements its size.
    const withoutTail = condenseTranscriptToolRuns(
      mergeSessionTranscript([prefixTools, prefixPlain, prefixUser, split], []),
      firstKeys
    );
    const deletedKeys = collectTranscriptItemKeysByPart(withoutTail);
    expect(deletedKeys.has('msg_tail:text')).toBe(false);
    expect(deletedKeys.size).toBe(sizeBefore - 1);
    const deletedEntries = [...deletedKeys];
    expect(deletedEntries).toHaveLength(sizeBefore - 1);
    expect(deletedEntries.some(([partId]) => partId === 'msg_tail:text')).toBe(false);
    for (const [partId, key] of firstKeys) {
      if (partId !== 'msg_tail:text') {
        expect(deletedKeys.get(partId)).toBe(key);
      }
    }

    // A fresh tail part id that was not in the prefix increments the overlay size.
    const newTail = assistantMessageWithTextAt('msg_tail_2', base + 4000);
    const withNewTail = condenseTranscriptToolRuns(
      mergeSessionTranscript([prefixTools, prefixPlain, prefixUser, split, newTail], []),
      deletedKeys
    );
    const addedKeys = collectTranscriptItemKeysByPart(withNewTail);
    expect(addedKeys.get('msg_tail_2:text')).toBe('msg_tail_2');
    expect(addedKeys.size).toBe(sizeBefore);
    const addedEntries = [...addedKeys];
    expect(addedEntries).toHaveLength(sizeBefore);
    expect(addedEntries).toContainEqual(['msg_tail_2:text', 'msg_tail_2']);
    expect(addedEntries.some(([partId]) => partId === 'msg_tail:text')).toBe(false);
    for (const [partId, key] of deletedEntries) {
      expect(addedKeys.get(partId)).toBe(key);
    }
  });

  it('flattens the part-key overlay after the depth limit while streaming chained deltas', () => {
    clearCondenseTranscriptCache();
    const prefixTools = assistantToolOnlyMessageAt('msg_prefix_tools', base, ['pt1', 'pt2']);
    const prefixPlain = assistantMessageWithTextAt('msg_prefix_plain', base + 500);
    const prefixUser = userMessageWithTextAt('msg_prefix_user', base + 1000, 'next');
    const split = assistantMixedMessageAt('msg_split', base + 2000, ['sp1', 'sp2']);
    const initialTail = assistantMessageWithTextAt('msg_tail', base + 3000);
    const initial = condenseTranscriptToolRuns(
      mergeSessionTranscript([prefixTools, prefixPlain, prefixUser, split, initialTail], [])
    );
    let keys = collectTranscriptItemKeysByPart(initial);
    expect(keys).toBeInstanceOf(Map);

    for (let delta = 1; delta <= 9; delta += 1) {
      const tailId = delta === 9 ? 'msg_tail_flat' : 'msg_tail';
      const tail = assistantMessageWithStreamedTextAt(
        tailId,
        base + 3000,
        `streamed delta ${delta}`
      );
      const next = condenseTranscriptToolRuns(
        mergeSessionTranscript([prefixTools, prefixPlain, prefixUser, split, tail], []),
        keys
      );
      const nextKeys = collectTranscriptItemKeysByPart(next);

      expect(nextKeys.get(`${tailId}:text`)).toBe(tailId);
      expect(nextKeys.get('pt1')).toBe('tool-run:pt1');
      expect(nextKeys.size).toBe(8);
      if (delta <= 8) {
        expect(nextKeys).not.toBeInstanceOf(Map);
        expect(nextKeys.has('msg_tail_flat:text')).toBe(false);
      } else {
        // Entering the flatten path must apply the delta's deletions and additions
        // rather than only replaying the accumulated prefix.
        expect(nextKeys).toBeInstanceOf(Map);
        expect(nextKeys.has('msg_tail:text')).toBe(false);
      }
      keys = nextKeys;
    }
  });

  it('iterates overlay entries lazily without snapshot maps or public base iterators', () => {
    clearCondenseTranscriptCache();
    const prefixTools = assistantToolOnlyMessageAt('msg_prefix_tools', base, ['pt1', 'pt2']);
    const prefixPlain = assistantMessageWithTextAt('msg_prefix_plain', base + 500);
    const prefixUser = userMessageWithTextAt('msg_prefix_user', base + 1000, 'next');
    const split = assistantMixedMessageAt('msg_split', base + 2000, ['sp1', 'sp2']);

    const collectStreamedKeys = (
      delta: number,
      carried?: ReturnType<typeof collectTranscriptItemKeysByPart>
    ) => {
      const tail = assistantMessageWithStreamedTextAt(
        'msg_tail',
        base + 3000,
        `streamed delta ${delta}`
      );
      return collectTranscriptItemKeysByPart(
        condenseTranscriptToolRuns(
          mergeSessionTranscript([prefixTools, prefixPlain, prefixUser, split, tail], []),
          carried
        )
      );
    };
    const initialKeys = collectTranscriptItemKeysByPart(
      condenseTranscriptToolRuns(
        mergeSessionTranscript(
          [
            prefixTools,
            prefixPlain,
            prefixUser,
            split,
            assistantMessageWithTextAt('msg_tail', base + 3000),
          ],
          []
        )
      )
    );
    const baseOverlay = collectStreamedKeys(1, initialKeys);
    const topOverlay = collectStreamedKeys(2, baseOverlay);
    expect(baseOverlay).not.toBeInstanceOf(Map);
    expect(topOverlay).not.toBeInstanceOf(Map);
    expect(topOverlay.size).toBe(8);

    const observed = (() => {
      const baseEntriesSpy = vi.spyOn(baseOverlay, 'entries');
      const baseIteratorSpy = vi.spyOn(baseOverlay, Symbol.iterator);
      const baseKeysSpy = vi.spyOn(baseOverlay, 'keys');
      const baseValuesSpy = vi.spyOn(baseOverlay, 'values');
      const setSpy = vi.spyOn(Map.prototype, 'set');
      try {
        const entries = [...topOverlay.entries()];
        const entriesSetCalls = setSpy.mock.calls.length;
        setSpy.mockClear();
        const keys = [...topOverlay.keys()];
        const keysSetCalls = setSpy.mock.calls.length;
        setSpy.mockClear();
        const values = [...topOverlay.values()];
        const valuesSetCalls = setSpy.mock.calls.length;
        setSpy.mockClear();
        const iterated = [...topOverlay];
        const iteratedSetCalls = setSpy.mock.calls.length;
        setSpy.mockClear();
        const forEachEntries: [string, string][] = [];
        // oxlint-disable-next-line unicorn/no-array-for-each -- exercising ReadonlyMap.forEach, not an array
        topOverlay.forEach((value, key) => {
          forEachEntries.push([key, value]);
        });
        return {
          entries,
          entriesSetCalls,
          keys,
          keysSetCalls,
          values,
          valuesSetCalls,
          iterated,
          iteratedSetCalls,
          forEachEntries,
          forEachSetCalls: setSpy.mock.calls.length,
          baseEntriesCalls: baseEntriesSpy.mock.calls.length,
          baseIteratorCalls: baseIteratorSpy.mock.calls.length,
          baseKeysCalls: baseKeysSpy.mock.calls.length,
          baseValuesCalls: baseValuesSpy.mock.calls.length,
        };
      } finally {
        setSpy.mockRestore();
        baseValuesSpy.mockRestore();
        baseKeysSpy.mockRestore();
        baseIteratorSpy.mockRestore();
        baseEntriesSpy.mockRestore();
      }
    })();

    expect(observed.entriesSetCalls).toBe(0);
    expect(observed.keysSetCalls).toBe(0);
    expect(observed.valuesSetCalls).toBe(0);
    expect(observed.iteratedSetCalls).toBe(0);
    expect(observed.forEachSetCalls).toBe(0);
    expect(observed.baseEntriesCalls).toBe(0);
    expect(observed.baseIteratorCalls).toBe(0);
    expect(observed.baseKeysCalls).toBe(0);
    expect(observed.baseValuesCalls).toBe(0);
    expect(observed.entries).toEqual(observed.iterated);
    expect(observed.keys).toEqual(observed.entries.map(([partId]) => partId));
    expect(observed.values).toEqual(observed.entries.map(([, key]) => key));
    expect(observed.forEachEntries).toEqual(observed.entries);
    expect(observed.keys).toContain('pt1');

    const topEntriesSpy = vi.spyOn(topOverlay, 'entries');
    const topIteratorSpy = vi.spyOn(topOverlay, Symbol.iterator);
    const topForEachEntries: [string, string][] = [];
    let topEntriesCalls = 0;
    let topIteratorCalls = 0;
    try {
      // oxlint-disable-next-line unicorn/no-array-for-each -- exercising ReadonlyMap.forEach, not an array
      topOverlay.forEach((value, key) => {
        topForEachEntries.push([key, value]);
      });
      topEntriesCalls = topEntriesSpy.mock.calls.length;
      topIteratorCalls = topIteratorSpy.mock.calls.length;
    } finally {
      topIteratorSpy.mockRestore();
      topEntriesSpy.mockRestore();
    }
    expect(topEntriesCalls).toBe(0);
    expect(topIteratorCalls).toBe(0);
    expect(topForEachEntries).toEqual(observed.entries);

    const partiallyConsumed = topOverlay.entries();
    partiallyConsumed.next();
    expect([...topOverlay.entries()]).toEqual(observed.entries);
  });

  it('flattens a deep overlay from its internal entries without public iteration', () => {
    clearCondenseTranscriptCache();
    const prefixTools = assistantToolOnlyMessageAt('msg_prefix_tools', base, ['pt1', 'pt2']);
    const prefixPlain = assistantMessageWithTextAt('msg_prefix_plain', base + 500);
    const prefixUser = userMessageWithTextAt('msg_prefix_user', base + 1000, 'next');
    const split = assistantMixedMessageAt('msg_split', base + 2000, ['sp1', 'sp2']);

    const tailMessage = (id: string, delta: number) =>
      assistantMessageWithStreamedTextAt(id, base + 3000, `streamed delta ${delta}`);

    let keys = collectTranscriptItemKeysByPart(
      condenseTranscriptToolRuns(
        mergeSessionTranscript(
          [prefixTools, prefixPlain, prefixUser, split, tailMessage('msg_tail', 0)],
          []
        )
      )
    );
    for (let delta = 1; delta <= 8; delta += 1) {
      const next = condenseTranscriptToolRuns(
        mergeSessionTranscript(
          [prefixTools, prefixPlain, prefixUser, split, tailMessage('msg_tail', delta)],
          []
        ),
        keys
      );
      keys = collectTranscriptItemKeysByPart(next);
    }
    const deepOverlay = keys;
    expect(deepOverlay).not.toBeInstanceOf(Map);
    expect(deepOverlay.size).toBe(8);

    const flattenedSource = condenseTranscriptToolRuns(
      mergeSessionTranscript(
        [prefixTools, prefixPlain, prefixUser, split, tailMessage('msg_tail_flat', 9)],
        []
      ),
      deepOverlay
    );
    const observed = (() => {
      const publicIteratorSpy = vi.spyOn(deepOverlay, Symbol.iterator);
      const entriesSpy = vi.spyOn(deepOverlay, 'entries');
      const keysSpy = vi.spyOn(deepOverlay, 'keys');
      const valuesSpy = vi.spyOn(deepOverlay, 'values');
      const deleteSpy = vi.spyOn(Map.prototype, 'delete');
      try {
        const flatKeys = collectTranscriptItemKeysByPart(flattenedSource);
        return {
          flatKeys,
          deletedKeys: deleteSpy.mock.calls.map(([key]) => key),
          publicIteratorCalls: publicIteratorSpy.mock.calls.length,
          entriesCalls: entriesSpy.mock.calls.length,
          keysCalls: keysSpy.mock.calls.length,
          valuesCalls: valuesSpy.mock.calls.length,
        };
      } finally {
        deleteSpy.mockRestore();
        valuesSpy.mockRestore();
        keysSpy.mockRestore();
        entriesSpy.mockRestore();
        publicIteratorSpy.mockRestore();
      }
    })();

    expect(observed.publicIteratorCalls).toBe(0);
    expect(observed.entriesCalls).toBe(0);
    expect(observed.keysCalls).toBe(0);
    expect(observed.valuesCalls).toBe(0);
    expect(observed.deletedKeys).toEqual(['msg_tail:text']);
    expect(observed.flatKeys).toBeInstanceOf(Map);
    expect(observed.flatKeys.size).toBe(8);
    expect(observed.flatKeys.get('msg_tail_flat:text')).toBe('msg_tail_flat');
    expect(observed.flatKeys.has('msg_tail:text')).toBe(false);
    expect(observed.flatKeys.get('pt1')).toBe('tool-run:pt1');
  });

  it('reuses unchanged condensed items across a history prepend', () => {
    clearCondenseTranscriptCache();
    const page = [
      assistantMessageWithTextAt('page_plain', base),
      assistantMixedMessageAt('page_split', base + 1000, ['pp1', 'pp2']),
    ];
    const older = userMessageWithTextAt(
      'older_user',
      base - 2 * TRANSCRIPT_TIME_MARKER_GAP_MS,
      'older prompt'
    );

    const first = condenseTranscriptToolRuns(mergeSessionTranscript(page, []));
    const prepended = condenseTranscriptToolRuns(mergeSessionTranscript([older, ...page], []));

    expect(prepended).toHaveLength(first.length + 1);
    for (let index = 0; index < first.length; index += 1) {
      expect(prepended[index + 1]).toBe(first[index]);
    }

    // The prepend itself cannot match the cached prefix because index 0 changed;
    // the next tail delta reuses the prepended prefix from the cache instead.
    clearCondenseTranscriptCache();
    const tail = assistantMessageWithTextAt('page_tail', base + 2000);
    const changedTail = {
      ...tail,
      parts: tail.parts.map(part => ({ ...part, text: 'streamed delta' })),
    };
    const withTail = condenseTranscriptToolRuns(mergeSessionTranscript([older, ...page, tail], []));
    resetTranscriptMemoCalls();
    const withChangedTail = condenseTranscriptToolRuns(
      mergeSessionTranscript([older, ...page, changedTail], [])
    );

    for (let index = 0; index < withTail.length - 1; index += 1) {
      expect(withChangedTail[index]).toBe(withTail[index]);
    }
    expect(transcriptMemoCalls).toEqual({
      visibleParts: 1,
      messageFragment: 1,
      toolRun: 0,
    });
  });

  it('does not re-filter unchanged message part arrays on commits or tail deltas', () => {
    clearCondenseTranscriptCache();
    const plain = assistantMessageWithTextAt('memo_plain', base);
    const split = assistantMixedMessageAt('memo_split', base + 1000, ['ms1', 'ms2']);
    const tail = assistantMessageWithTextAt('memo_tail', base + 2000);
    const changedTail = {
      ...tail,
      parts: tail.parts.map(part => ({ ...part, text: 'changed' })),
    };
    const filterSpy = vi.spyOn(plain.parts, 'filter');
    const itemsBefore = mergeSessionTranscript([plain, split, tail], []);

    const first = condenseTranscriptToolRuns(itemsBefore);
    expect(filterSpy).toHaveBeenCalledTimes(1);

    filterSpy.mockClear();
    collectTranscriptItemKeysByPart(first);
    collectTranscriptItemKeysByPart(first);
    expect(filterSpy).not.toHaveBeenCalled();

    // Even with the prefix cache dropped, the per-message visible-part memo
    // keeps repeated builds over the same part array from re-filtering it.
    clearCondenseTranscriptCache();
    condenseTranscriptToolRuns(itemsBefore);
    expect(filterSpy).not.toHaveBeenCalled();

    condenseTranscriptToolRuns(mergeSessionTranscript([plain, split, changedTail], []));
    expect(filterSpy).not.toHaveBeenCalled();
    filterSpy.mockRestore();
  });

  it('reuses every plain fragment when one message splits into more than eight stretches', () => {
    clearCondenseTranscriptCache();
    const baseMessage = assistantMessageWithTextAt('msg_many_fragments', base);
    const parts: ((typeof baseMessage.parts)[number] | ReturnType<typeof toolPart>)[] = [];
    for (let index = 0; index < 9; index += 1) {
      parts.push({
        id: `mf_text_${index}`,
        sessionID: 'ses_12345678901234567890123456',
        messageID: 'msg_many_fragments',
        type: 'text' as const,
        text: `visible ${index}`,
      });
      if (index < 8) {
        parts.push(toolPart(`mf_tool_${index}a`), toolPart(`mf_tool_${index}b`));
      }
    }
    const manyFragments = { ...baseMessage, parts };
    const items = mergeSessionTranscript([manyFragments], []);

    const first = condenseTranscriptToolRuns(items);
    const firstFragments = first.filter(item => item.type === 'message');
    expect(firstFragments).toHaveLength(9);
    expect(first.filter(item => item.type === 'tool-run')).toHaveLength(8);

    clearCondenseTranscriptCache();
    const second = condenseTranscriptToolRuns(items);
    const secondFragments = second.filter(item => item.type === 'message');
    expect(secondFragments).toHaveLength(9);
    for (let index = 0; index < firstFragments.length; index += 1) {
      expect(secondFragments[index]).toBe(firstFragments[index]);
    }
  });

  it('skips carried-key lookups for the reused prefix when no suffix key collides', () => {
    clearCondenseTranscriptCache();
    const { before, after } = streamingScenario();

    const first = condenseTranscriptToolRuns(before);
    const carried = collectTranscriptItemKeysByPart(first);
    const prefixPartIds = new Set(['pt1', 'pt2', 'sp1', 'sp2']);
    const getSpy = vi.spyOn(Map.prototype, 'get');
    try {
      const second = condenseTranscriptToolRuns(after, carried);
      expect(keysOf(second)).toEqual(keysOf(first));
      const prefixLookups = getSpy.mock.calls.filter(
        ([key]) => typeof key === 'string' && prefixPartIds.has(key)
      );
      expect(prefixLookups).toHaveLength(0);
    } finally {
      getSpy.mockRestore();
    }
  });

  it('expires cached prefixes after the TTL and clears on explicit invalidation', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      clearCondenseTranscriptCache();
      const scenario = streamingScenario();
      const first = condenseTranscriptToolRuns(scenario.before);
      const carried = collectTranscriptItemKeysByPart(first);
      const prefixPartIds = new Set(['pt1', 'pt2', 'sp1', 'sp2']);
      const condenseCountingPrefixLookups = (
        carriedKeys: ReturnType<typeof collectTranscriptItemKeysByPart>
      ) => {
        const getSpy = vi.spyOn(Map.prototype, 'get');
        try {
          const result = condenseTranscriptToolRuns(scenario.after, carriedKeys);
          const lookups = getSpy.mock.calls.filter(
            ([key]) => typeof key === 'string' && prefixPartIds.has(key)
          ).length;
          return { result, lookups };
        } finally {
          getSpy.mockRestore();
        }
      };

      vi.setSystemTime(10_000 + CONDENSE_TRANSCRIPT_CACHE_TTL_MS + 1);
      const expired = condenseCountingPrefixLookups(carried);
      expect(keysOf(expired.result)).toEqual(keysOf(first));
      expect(expired.lookups).toBeGreaterThan(0);

      // Provenance matches the expired call's output, so if the explicit clear
      // were a no-op the fresh entry would still skip the prefix lookups.
      clearCondenseTranscriptCache();
      const carriedAfterExpiry = collectTranscriptItemKeysByPart(expired.result);
      const invalidated = condenseCountingPrefixLookups(carriedAfterExpiry);
      expect(keysOf(invalidated.result)).toEqual(keysOf(first));
      expect(invalidated.lookups).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

function assistantMessageForTurn(id: string, parentID: string, completedAt?: number) {
  const base = assistantMessageWithTextAt(id, 1);
  return {
    ...base,
    info: {
      ...base.info,
      parentID,
      time:
        completedAt === undefined
          ? base.info.time
          : { created: base.info.time.created, completed: completedAt },
    },
  };
}

function makeCommit(
  overrides: Partial<SessionCommit> & Pick<SessionCommit, 'commitHash'>
): SessionCommit {
  return {
    repository: 'acme/repo',
    commitMessage: 'feat: commit',
    userMessageId: 'user-1',
    messageId: 'asst-1',
    committedAt: '2026-01-01T00:00:00.000Z',
    pushStatus: 'pushed',
    ...overrides,
  };
}

function transcriptCommitHashes(items: ReturnType<typeof mergeSessionTranscript>): string[] {
  return items
    .filter(
      (item): item is Extract<(typeof items)[number], { type: 'commit' }> => item.type === 'commit'
    )
    .map(item => item.commit.commitHash);
}

describe('mergeSessionTranscript commits', () => {
  it('emits commit items only when options.commits is supplied', () => {
    const user = userMessageWithTextAt('user-1', 1, 'prompt');
    const assistant = assistantMessageForTurn('asst-1', 'user-1', 2);
    const commit = makeCommit({ commitHash: 'a'.repeat(40) });

    expect(transcriptCommitHashes(mergeSessionTranscript([user, assistant], []))).toEqual([]);
    expect(
      transcriptCommitHashes(mergeSessionTranscript([user, assistant], [], { commits: [] }))
    ).toEqual([]);

    const items = mergeSessionTranscript([user, assistant], [], { commits: [commit] });
    expect(transcriptCommitHashes(items)).toEqual([commit.commitHash]);
    const commitItem = items.find(item => item.type === 'commit');
    expect(commitItem?.type).toBe('commit');
    if (commitItem?.type !== 'commit') {
      throw new Error('Expected a commit item.');
    }
    expect(getSessionTranscriptItemKey(commitItem)).toBe(`commit:${commit.commitHash}`);
    expect(getSessionTranscriptItemMessageId(commitItem)).toBeNull();
    expect(items.at(-1)).toBe(commitItem);
  });

  it('deduplicates commits by hash and orders them by timestamp then hash', () => {
    const user = userMessageWithTextAt('user-1', 1, 'prompt');
    const assistant = assistantMessageForTurn('asst-1', 'user-1', 2);
    const hashA = 'a'.repeat(40);
    const hashB = 'b'.repeat(40);
    const commits = [
      makeCommit({ commitHash: hashB, committedAt: '2026-01-02T00:00:00.000Z' }),
      makeCommit({ commitHash: hashA, committedAt: '2026-01-01T00:00:00.000Z' }),
      makeCommit({ commitHash: hashA, committedAt: '2026-01-03T00:00:00.000Z' }),
    ];

    const items = mergeSessionTranscript([user, assistant], [], { commits });
    expect(transcriptCommitHashes(items)).toEqual([hashA, hashB]);
  });

  it('anchors a user-addressed commit to the last completed assistant of the turn', () => {
    const user = userMessageWithTextAt('user-1', 1, 'prompt');
    const first = assistantMessageForTurn('asst-1', 'user-1', 2);
    const second = assistantMessageForTurn('asst-2', 'user-1', 3);
    const commit = makeCommit({
      commitHash: 'c'.repeat(40),
      messageId: 'user-1',
      userMessageId: 'user-1',
    });

    const items = mergeSessionTranscript([user, first, second], [], { commits: [commit] });
    const order = items.map(item => {
      if (item.type === 'message') {
        return item.message.info.id;
      }
      return item.type === 'commit' ? `commit:${item.commit.commitHash}` : item.type;
    });
    expect(order).toEqual(['user-1', 'asst-1', 'asst-2', `commit:${commit.commitHash}`]);
  });

  it('does not anchor a user-addressed commit into an incomplete assistant turn', () => {
    const user = userMessageWithTextAt('user-1', 1, 'prompt');
    const incomplete = assistantMessageForTurn('asst-1', 'user-1');
    const commit = makeCommit({
      commitHash: 'd'.repeat(40),
      messageId: 'user-1',
      userMessageId: 'user-1',
    });

    expect(
      transcriptCommitHashes(mergeSessionTranscript([user, incomplete], [], { commits: [commit] }))
    ).toEqual([]);
  });

  it('keeps a commit only when its anchor names an assistant or matching user turn', () => {
    const user = userMessageWithTextAt('user-1', 1, 'prompt');
    const assistant = assistantMessageForTurn('asst-1', 'user-1', 2);
    const directAssistantCommit = makeCommit({
      commitHash: 'e'.repeat(40),
      messageId: 'asst-1',
      userMessageId: 'user-1',
    });
    const unmatchedCommit = makeCommit({
      commitHash: 'f'.repeat(40),
      messageId: 'other',
      userMessageId: 'user-1',
    });

    expect(
      transcriptCommitHashes(
        mergeSessionTranscript([user, assistant], [], {
          commits: [directAssistantCommit, unmatchedCommit],
        })
      )
    ).toEqual([directAssistantCommit.commitHash]);
  });
});
