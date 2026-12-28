import { describe, expect, it } from 'vitest';

import {
  CANONICAL_TOOL_NAMES,
  type CanonicalToolName,
  getToolPresentationKind,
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
  skill: 'skill',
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
