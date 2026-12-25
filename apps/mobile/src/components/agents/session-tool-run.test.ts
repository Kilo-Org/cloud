/* eslint-disable max-lines -- grouping, label, and per-part cache contracts share one pure-suite harness. */
import {
  type Part,
  type ReasoningPart,
  type TextPart,
  type ToolPart,
} from '@kilocode/cloud-agent-sdk';
import { type TFunction } from 'i18next';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only GC check, runs in node, never bundled into the app
import { runInNewContext } from 'node:vm';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only GC check, runs in node, never bundled into the app
import { setFlagsFromString } from 'node:v8';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type * as ToolCardDisplay from './tool-card-display';

import {
  buildToolRunCountLabel,
  buildToolRunLabel,
  buildToolRunRows,
  groupMessageParts,
  invalidateToolRunRowCache,
  isCondensableToolPart,
  TOOL_RUN_ROW_CACHE_MAX_ENTRIES,
  TOOL_RUN_ROW_CACHE_TTL_MS,
} from './session-tool-run';

const { getToolDisplaySpy } = vi.hoisted(() => ({ getToolDisplaySpy: vi.fn() }));
vi.mock('./tool-card-display', async importOriginal => {
  const actual = await importOriginal<typeof ToolCardDisplay>();
  return {
    ...actual,
    getToolDisplay: (part: ToolPart) => {
      getToolDisplaySpy(part);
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
  getToolDisplaySpy.mockClear();
  invalidateToolRunRowCache();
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

function nextTask(): Promise<void> {
  return new Promise<void>(resolve => {
    setImmediate(resolve);
  });
}

async function collectGarbage(): Promise<void> {
  setFlagsFromString('--expose_gc');
  const gc = runInNewContext('gc') as () => void;
  await nextTask();
  gc();
  await nextTask();
  gc();
  await nextTask();
  gc();
}

function projectPartAndReleaseReference(id: string): WeakRef<ToolPart> {
  const part = makeToolPart(id, 'read', { filePath: `/repo/${id}.ts` });
  const ref = new WeakRef(part);
  buildToolRunRows([part]);
  return ref;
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
  it('reuses cached rows for unchanged parts across streaming updates', () => {
    const first = makeToolPart('t1', 'read', { filePath: '/repo/app.ts' });
    const second = makeToolPart('t2', 'bash', { description: 'List files' });
    const initial = buildToolRunRows([first]);
    expect(getToolDisplaySpy).toHaveBeenCalledTimes(1);
    expect(initial.map(row => row.label)).toEqual(['app.ts']);
    const streamed = buildToolRunRows([first, second]);
    expect(getToolDisplaySpy).toHaveBeenCalledTimes(2);
    expect(streamed.map(row => row.label)).toEqual(['app.ts', 'List files']);
    expect(streamed[0]).toEqual(initial[0]);
    const replacement = makeToolPart('t2', 'bash', { description: 'List changed' });
    const updated = buildToolRunRows([first, replacement]);
    expect(getToolDisplaySpy).toHaveBeenCalledTimes(3);
    expect(updated[0]).toEqual(initial[0]);
    expect(updated[1]?.label).toBe('List changed');
  });

  it('invalidates cached rows when the active language changes', async () => {
    const part = makeToolPart('t1', 'todoread');
    const before = buildToolRunRows([part]);
    expect(before[0]?.label).toBe('Read plan');
    expect(getToolDisplaySpy).toHaveBeenCalledTimes(1);
    buildToolRunRows([part]);
    expect(getToolDisplaySpy).toHaveBeenCalledTimes(1);
    await i18n.changeLanguage('fr');
    try {
      const after = buildToolRunRows([part]);
      expect(getToolDisplaySpy).toHaveBeenCalledTimes(2);
      expect(after[0]?.label).not.toBe(before[0]?.label);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('invalidates cached rows through invalidateToolRunRowCache', () => {
    const part = makeToolPart('t1', 'read', { filePath: '/repo/app.ts' });
    buildToolRunRows([part]);
    buildToolRunRows([part]);
    expect(getToolDisplaySpy).toHaveBeenCalledTimes(1);
    invalidateToolRunRowCache();
    buildToolRunRows([part]);
    expect(getToolDisplaySpy).toHaveBeenCalledTimes(2);
  });

  it('expires cached rows after the TTL', () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const part = makeToolPart('t1', 'read', { filePath: '/repo/app.ts' });
      buildToolRunRows([part]);
      expect(getToolDisplaySpy).toHaveBeenCalledTimes(1);
      now += TOOL_RUN_ROW_CACHE_TTL_MS - 1;
      buildToolRunRows([part]);
      expect(getToolDisplaySpy).toHaveBeenCalledTimes(1);
      now += 1;
      buildToolRunRows([part]);
      expect(getToolDisplaySpy).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('bounds cached rows with LRU eviction at the maximum size', () => {
    const first = makeToolPart('t0', 'read', { filePath: '/repo/f0.ts' });
    const parts = [
      first,
      ...Array.from({ length: TOOL_RUN_ROW_CACHE_MAX_ENTRIES - 1 }, (_, index) =>
        makeToolPart(`t${index + 1}`, 'read', { filePath: `/repo/f${index + 1}.ts` })
      ),
    ];
    const second = parts[1];
    if (second === undefined) {
      throw new Error('expected a second part');
    }
    buildToolRunRows(parts);
    expect(getToolDisplaySpy).toHaveBeenCalledTimes(TOOL_RUN_ROW_CACHE_MAX_ENTRIES);
    // Refresh the first part so the second becomes the oldest entry.
    buildToolRunRows([first]);
    expect(getToolDisplaySpy).toHaveBeenCalledTimes(TOOL_RUN_ROW_CACHE_MAX_ENTRIES);
    const extra = makeToolPart('extra', 'read', { filePath: '/repo/extra.ts' });
    buildToolRunRows([extra]);
    expect(getToolDisplaySpy).toHaveBeenCalledTimes(TOOL_RUN_ROW_CACHE_MAX_ENTRIES + 1);
    buildToolRunRows([first]);
    expect(getToolDisplaySpy).toHaveBeenCalledTimes(TOOL_RUN_ROW_CACHE_MAX_ENTRIES + 1);
    buildToolRunRows([second]);
    expect(getToolDisplaySpy).toHaveBeenCalledTimes(TOOL_RUN_ROW_CACHE_MAX_ENTRIES + 2);
  });

  it('caches rows per part object rather than by content', () => {
    const first = makeToolPart('t1', 'read', { filePath: '/repo/app.ts' });
    const replacement = makeToolPart('t1', 'read', { filePath: '/repo/app.ts' });
    buildToolRunRows([first]);
    expect(getToolDisplaySpy).toHaveBeenCalledTimes(1);
    buildToolRunRows([replacement]);
    expect(getToolDisplaySpy).toHaveBeenCalledTimes(2);
  });

  it('does not strongly retain part objects after they are released', async () => {
    const refs = Array.from({ length: 8 }, (_, index) =>
      projectPartAndReleaseReference(`released-${index}`)
    );
    // The display spy records call arguments, which would otherwise keep the
    // parts reachable and hide a strong cache key.
    getToolDisplaySpy.mockClear();
    await collectGarbage();
    expect(refs.filter(ref => ref.deref() !== undefined)).toEqual([]);
  });
});
