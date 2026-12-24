/* eslint-disable max-lines -- cache behavior tests belong beside the condensed-row projection suite. */
import {
  type Part,
  type ReasoningPart,
  type TextPart,
  type ToolPart,
} from '@kilocode/cloud-agent-sdk';
import { type TFunction } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type * as ToolCardDisplay from './tool-card-display';

import {
  buildToolRunCountLabel,
  buildToolRunLabel,
  buildToolRunRows,
  clearToolRunRowCache,
  groupMessageParts,
  isCondensableToolPart,
} from './session-tool-run';

const { getToolDisplayCalls } = vi.hoisted(() => ({
  getToolDisplayCalls: { count: 0 },
}));

vi.mock('./tool-card-display', async importOriginal => {
  const actual = await importOriginal<typeof ToolCardDisplay>();
  return {
    ...actual,
    getToolDisplay: (part: ToolPart) => {
      getToolDisplayCalls.count += 1;
      return actual.getToolDisplay(part);
    },
  };
});

// tool-card-display imports the Lucide icon components; the pure project cannot
// parse the Flow-sourced react-native runtime, so stub the module.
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

const t = i18n.t as TFunction;

beforeEach(() => {
  clearToolRunRowCache();
  getToolDisplayCalls.count = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

function makeToolPart(id: string, tool: string, input: Record<string, unknown> = {}): ToolPart {
  return {
    id,
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    callID: `call-${id}`,
    tool,
    state: {
      status: 'completed',
      input,
      output: '',
      title: tool,
      metadata: {},
      time: { start: 0, end: 1 },
    },
  };
}

function makeTextPart(id: string): TextPart {
  return {
    id,
    sessionID: 's1',
    messageID: 'm1',
    type: 'text',
    text: 'hello',
    time: { start: 0, end: 1 },
  };
}

function makeReasoningPart(id: string): ReasoningPart {
  return {
    id,
    sessionID: 's1',
    messageID: 'm1',
    type: 'reasoning',
    text: 'thinking',
    time: { start: 0, end: 1 },
  };
}

/** A parsed but invisible part (`PartRenderer` renders null for it). */
function makeStepStartPart(id: string): Part {
  return {
    id,
    sessionID: 's1',
    messageID: 'm1',
    type: 'step-start',
  };
}

describe('isCondensableToolPart', () => {
  it('accepts ordinary tools and rejects task, suggest, non-tools, and hidden parts', () => {
    expect(isCondensableToolPart(makeToolPart('a', 'read'))).toBe(true);
    expect(isCondensableToolPart(makeToolPart('b', 'task'))).toBe(false);
    expect(isCondensableToolPart(makeToolPart('c', 'suggest'))).toBe(false);
    expect(isCondensableToolPart(makeToolPart('e', 'plan_enter'))).toBe(false);
    expect(isCondensableToolPart(makeToolPart('f', 'plan_exit'))).toBe(false);
    expect(isCondensableToolPart(makeTextPart('d'))).toBe(false);
  });
});

describe('groupMessageParts', () => {
  it('condenses three consecutive tool parts into one run of three', () => {
    const parts = [
      makeToolPart('t1', 'read', { filePath: 'a.ts' }),
      makeToolPart('t2', 'bash', { command: 'ls' }),
      makeToolPart('t3', 'grep', { pattern: 'foo' }),
    ];

    const groups = groupMessageParts(parts, { condense: true });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.kind).toBe('tool-run');
    expect(groups[0]?.parts.map(part => part.id)).toEqual(['t1', 't2', 't3']);
  });

  it('keeps one row per part, in run order, with each part own label', () => {
    const rows = buildToolRunRows([
      makeToolPart('t1', 'read', { filePath: '/repo/app.ts' }),
      makeToolPart('t2', 'bash', { description: 'List files' }),
      makeToolPart('t3', 'edit', { filePath: '/repo/b.ts' }),
    ]);

    expect(rows.map(row => row.id)).toEqual(['t1', 't2', 't3']);
    expect(rows.map(row => row.label)).toEqual(['app.ts', 'List files', 'b.ts']);
    expect(rows.every(row => row.status === 'completed')).toBe(true);
  });

  it('carries the display projection translation provenance per row', () => {
    const rows = buildToolRunRows([
      makeToolPart('t1', 'read', { filePath: '/repo/app.ts' }),
      makeToolPart('t2', 'todoread'),
    ]);

    expect(rows.map(row => row.translatable)).toEqual([true, false]);
  });

  it('labels the condensed run with the item count and the last label', () => {
    const rows = buildToolRunRows([
      makeToolPart('t1', 'read', { filePath: '/repo/app.ts' }),
      makeToolPart('t2', 'bash', { description: 'List files' }),
      makeToolPart('t3', 'edit', { filePath: '/repo/b.ts' }),
    ]);

    expect(buildToolRunLabel(rows, t)).toBe('3 items; b.ts');
  });

  it('labels the condensed run with the summary the caller resolved', () => {
    const rows = buildToolRunRows([
      makeToolPart('t1', 'read', { filePath: '/repo/app.ts' }),
      makeToolPart('t2', 'bash', { description: 'List files' }),
      makeToolPart('t3', 'edit', { filePath: '/repo/b.ts' }),
    ]);

    expect(buildToolRunLabel(rows, t, 'Nouveau fichier')).toBe('3 items; Nouveau fichier');
  });

  it('labels the condensed run with the item count alone while the summary is not ready', () => {
    const rows = buildToolRunRows([
      makeToolPart('t1', 'read', { filePath: '/repo/app.ts' }),
      makeToolPart('t2', 'bash', { description: 'List files' }),
      makeToolPart('t3', 'edit', { filePath: '/repo/b.ts' }),
    ]);

    expect(buildToolRunCountLabel(rows, t)).toBe('3 items');
  });

  it('splits a run around a text part', () => {
    const groups = groupMessageParts(
      [
        makeToolPart('t1', 'read'),
        makeToolPart('t2', 'read'),
        makeTextPart('x'),
        makeToolPart('t3', 'read'),
      ],
      { condense: true }
    );

    expect(groups.map(group => group.kind)).toEqual(['tool-run', 'parts', 'parts']);
    expect(groups[0]?.parts.map(part => part.id)).toEqual(['t1', 't2']);
    expect(groups[1]?.parts.map(part => part.id)).toEqual(['x']);
    expect(groups[2]?.parts.map(part => part.id)).toEqual(['t3']);
  });

  it('splits a run around a reasoning part', () => {
    const groups = groupMessageParts(
      [
        makeToolPart('t1', 'read'),
        makeReasoningPart('r1'),
        makeToolPart('t2', 'read'),
        makeToolPart('t3', 'read'),
      ],
      { condense: true }
    );

    expect(groups.map(group => group.kind)).toEqual(['parts', 'parts', 'tool-run']);
    expect(groups[2]?.parts.map(part => part.id)).toEqual(['t2', 't3']);
  });

  it('splits a run around task and suggest parts without counting them', () => {
    const groups = groupMessageParts(
      [
        makeToolPart('t1', 'read'),
        makeToolPart('t2', 'read'),
        makeToolPart('task1', 'task'),
        makeToolPart('t3', 'read'),
        makeToolPart('suggest1', 'suggest'),
        makeToolPart('t4', 'read'),
      ],
      { condense: true }
    );

    expect(groups.map(group => group.kind)).toEqual([
      'tool-run',
      'parts',
      'parts',
      'parts',
      'parts',
    ]);
    expect(groups[0]?.parts.map(part => part.id)).toEqual(['t1', 't2']);
    const taskGroup = groups.find(
      group => group.kind === 'parts' && group.parts[0]?.id === 'task1'
    );
    const suggestGroup = groups.find(
      group => group.kind === 'parts' && group.parts[0]?.id === 'suggest1'
    );
    expect(taskGroup).toBeDefined();
    expect(suggestGroup).toBeDefined();
    expect(groups.filter(group => group.kind === 'tool-run')).toHaveLength(1);
  });

  it('keeps a lone tool part as a parts group of one', () => {
    const groups = groupMessageParts([makeToolPart('t1', 'read')], { condense: true });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.kind).toBe('parts');
    expect(groups[0]?.parts.map(part => part.id)).toEqual(['t1']);
  });

  it('leaves every part uncondensed when condense is off', () => {
    const groups = groupMessageParts(
      [makeToolPart('t1', 'read'), makeToolPart('t2', 'read'), makeToolPart('t3', 'read')],
      { condense: false }
    );

    expect(groups.map(group => group.kind)).toEqual(['parts', 'parts', 'parts']);
    expect(groups.map(group => group.parts[0]?.id)).toEqual(['t1', 't2', 't3']);
  });

  it('ignores an invisible step-start part', () => {
    const groups = groupMessageParts(
      [makeStepStartPart('s1'), makeToolPart('t1', 'read'), makeToolPart('t2', 'read')],
      { condense: true }
    );

    expect(groups).toHaveLength(1);
    expect(groups[0]?.kind).toBe('tool-run');
    expect(groups[0]?.parts.map(part => part.id)).toEqual(['t1', 't2']);
  });
});

describe('buildToolRunRows cache', () => {
  it('projects only newly added or replaced parts during streaming updates', () => {
    const settled = [
      makeToolPart('t1', 'read', { filePath: '/repo/app.ts' }),
      makeToolPart('t2', 'bash', { description: 'List files' }),
      makeToolPart('t3', 'edit', { filePath: '/repo/b.ts' }),
    ];

    const first = buildToolRunRows(settled, 'en');
    expect(getToolDisplayCalls.count).toBe(3);

    getToolDisplayCalls.count = 0;
    const unchanged = buildToolRunRows(settled, 'en');
    expect(getToolDisplayCalls.count).toBe(0);
    expect(unchanged).toEqual(first);
    expect(unchanged[0]).toBe(first[0]);

    getToolDisplayCalls.count = 0;
    const appended = makeToolPart('t4', 'write', { filePath: '/repo/c.ts' });
    const streamed = buildToolRunRows([...settled, appended], 'en');
    expect(getToolDisplayCalls.count).toBe(1);
    expect(streamed.map(row => row.id)).toEqual(['t1', 't2', 't3', 't4']);
    expect(streamed[0]).toBe(first[0]);
    expect(streamed[3]?.label).toBe('c.ts');

    getToolDisplayCalls.count = 0;
    const replaced = makeToolPart('t4', 'write', { filePath: '/repo/d.ts' });
    const updated = buildToolRunRows([...settled, replaced], 'en');
    expect(getToolDisplayCalls.count).toBe(1);
    expect(updated[3]?.label).toBe('d.ts');
  });

  it('keys the cache by part identity, not by part id', () => {
    const first = makeToolPart('t1', 'read', { filePath: '/repo/old.ts' });
    const second = makeToolPart('t1', 'read', { filePath: '/repo/new.ts' });

    const firstRows = buildToolRunRows([first], 'en');
    expect(firstRows[0]?.label).toBe('old.ts');

    getToolDisplayCalls.count = 0;
    const secondRows = buildToolRunRows([second], 'en');
    expect(getToolDisplayCalls.count).toBe(1);
    expect(secondRows[0]?.label).toBe('new.ts');

    getToolDisplayCalls.count = 0;
    const again = buildToolRunRows([first], 'en');
    expect(getToolDisplayCalls.count).toBe(0);
    expect(again[0]).toBe(firstRows[0]);
  });

  it('invalidates cached rows when the language changes', () => {
    const parts = [
      makeToolPart('t1', 'read', { filePath: '/repo/app.ts' }),
      makeToolPart('t2', 'bash', { description: 'List files' }),
    ];

    buildToolRunRows(parts, 'en');
    getToolDisplayCalls.count = 0;

    const localized = buildToolRunRows(parts, 'fr');
    expect(getToolDisplayCalls.count).toBe(2);
    expect(localized.map(row => row.id)).toEqual(['t1', 't2']);
    expect(localized[0]?.label).toBe('app.ts');
  });

  it('expires cached rows after the TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const parts = [makeToolPart('t1', 'read', { filePath: '/repo/app.ts' })];

    buildToolRunRows(parts, 'en');
    getToolDisplayCalls.count = 0;
    vi.setSystemTime(1_000 + 60_000);

    buildToolRunRows(parts, 'en');
    expect(getToolDisplayCalls.count).toBe(1);
  });

  it('evicts the oldest rows when the cache reaches its maximum size', () => {
    const oldest = makeToolPart('t0', 'read', { filePath: '/repo/0.ts' });
    const parts = [oldest];
    for (let i = 1; i < 300; i += 1) {
      parts.push(makeToolPart(`t${i}`, 'read', { filePath: `/repo/${i}.ts` }));
    }

    buildToolRunRows(parts, 'en');
    getToolDisplayCalls.count = 0;

    const rows = buildToolRunRows([oldest], 'en');
    expect(getToolDisplayCalls.count).toBe(1);
    expect(rows[0]?.label).toBe('0.ts');
  });

  it('drops cached rows on explicit invalidation', () => {
    const parts = [makeToolPart('t1', 'read', { filePath: '/repo/app.ts' })];

    buildToolRunRows(parts, 'en');
    getToolDisplayCalls.count = 0;
    clearToolRunRowCache();

    buildToolRunRows(parts, 'en');
    expect(getToolDisplayCalls.count).toBe(1);
  });
});
