import { describe, expect, it } from 'vitest';

import { getToolPresentationKind, type ToolPresentationKind } from './tool-presentation';

const canonicalKinds = {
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
} as const satisfies Record<string, ToolPresentationKind>;

const aliasKinds: [string, ToolPresentationKind][] = [
  ['codesearch', 'websearch'],
  ['webfetch', 'websearch'],
  ['apply_patch', 'patch'],
  ['todowrite', 'todo'],
];

describe('getToolPresentationKind', () => {
  it.each(Object.entries(canonicalKinds))('resolves canonical tool %s to %s', (tool, kind) => {
    expect(getToolPresentationKind(tool)).toBe(kind);
  });

  it.each(aliasKinds)('resolves alias %s to %s', (tool, kind) => {
    expect(getToolPresentationKind(tool)).toBe(kind);
  });

  it('returns undefined for unknown tools and inherited object members', () => {
    expect(getToolPresentationKind('unknown-tool')).toBeUndefined();
    expect(getToolPresentationKind('constructor')).toBeUndefined();
  });
});
