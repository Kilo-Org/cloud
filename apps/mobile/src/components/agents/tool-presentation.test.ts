import { describe, expect, it } from 'vitest';

import {
  CANONICAL_TOOL_NAMES,
  type CanonicalToolName,
  getResultRowsKind,
  getToolPresentationKind,
  ownsResultRowsViewport,
  type ToolPresentationKind,
} from './tool-presentation';

const canonicalKinds: Record<CanonicalToolName, ToolPresentationKind> = {
  read: 'read',
  edit: 'edit',
  write: 'write',
  bash: 'bash',
  glob: 'glob',
  grep: 'grep',
  websearch: 'websearch',
  list: 'list',
  patch: 'patch',
  todoread: 'todo',
  task: 'task',
  suggest: 'suggest',
};

const aliasKinds: [string, ToolPresentationKind][] = [
  ['codesearch', 'websearch'],
  ['webfetch', 'websearch'],
  ['apply_patch', 'patch'],
  ['todowrite', 'todo'],
];

describe('getToolPresentationKind', () => {
  it('covers every canonical tool name once', () => {
    expect(Object.keys(canonicalKinds).sort()).toEqual([...CANONICAL_TOOL_NAMES].sort());
  });

  it.each(CANONICAL_TOOL_NAMES.map(tool => [tool, canonicalKinds[tool]] as const))(
    'resolves canonical tool %s to %s',
    (tool, kind) => {
      expect(getToolPresentationKind(tool)).toBe(kind);
    }
  );

  it.each(aliasKinds)('resolves alias %s to %s', (tool, kind) => {
    expect(getToolPresentationKind(tool)).toBe(kind);
  });

  it('returns undefined for unknown tools and inherited object members', () => {
    expect(getToolPresentationKind('unknown-tool')).toBeUndefined();
    expect(getToolPresentationKind('constructor')).toBeUndefined();
  });
});

describe('getResultRowsKind', () => {
  it.each(['glob', 'grep', 'list'] as const)('maps %s to its result-row kind', tool => {
    expect(getResultRowsKind(tool)).toBe(tool);
  });

  it.each(['read', 'patch', 'apply_patch', 'unknown-tool', 'constructor'])(
    'returns undefined for %s',
    tool => {
      expect(getResultRowsKind(tool)).toBeUndefined();
    }
  );
});

describe('ownsResultRowsViewport', () => {
  it('requires result rows, a result-row tool, and no patch model', () => {
    expect(ownsResultRowsViewport('glob', 1, false)).toBe(true);
    expect(ownsResultRowsViewport('glob', 0, false)).toBe(false);
    expect(ownsResultRowsViewport('glob', 1, true)).toBe(false);
    expect(ownsResultRowsViewport('read', 1, false)).toBe(false);
    expect(ownsResultRowsViewport('unknown-tool', 1, false)).toBe(false);
  });
});
