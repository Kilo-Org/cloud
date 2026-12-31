/**
 * The built-in tool presentations shared by the transcript card, the detail
 * sheet body, and the run row icon. Aliases collapse onto the presentation
 * they render; every other id — including prototype-inherited names — falls
 * back to `'generic'`.
 */
export type ToolPresentationKind =
  | 'read'
  | 'edit'
  | 'write'
  | 'bash'
  | 'glob'
  | 'grep'
  | 'websearch'
  | 'list'
  | 'patch'
  | 'todo'
  | 'task'
  | 'suggest';

type BuiltInToolPresentationKind = ToolPresentationKind | 'generic';

/** One representative tool name for each presentation kind. */
export const CANONICAL_TOOL_NAMES = [
  'read',
  'edit',
  'write',
  'bash',
  'glob',
  'grep',
  'websearch',
  'list',
  'patch',
  'todoread',
  'task',
  'suggest',
] as const;

export type CanonicalToolName = (typeof CANONICAL_TOOL_NAMES)[number];

const TOOL_PRESENTATION_KIND = {
  read: 'read',
  edit: 'edit',
  write: 'write',
  bash: 'bash',
  glob: 'glob',
  grep: 'grep',
  websearch: 'websearch',
  codesearch: 'websearch',
  webfetch: 'websearch',
  list: 'list',
  patch: 'patch',
  apply_patch: 'patch',
  todoread: 'todo',
  todowrite: 'todo',
  task: 'task',
  suggest: 'suggest',
} satisfies Record<string, ToolPresentationKind>;

export function getToolPresentationKind(tool: string): ToolPresentationKind | undefined {
  return Object.hasOwn(TOOL_PRESENTATION_KIND, tool)
    ? TOOL_PRESENTATION_KIND[tool as keyof typeof TOOL_PRESENTATION_KIND]
    : undefined;
}

export function resolveToolPresentationKind(tool: string): BuiltInToolPresentationKind {
  return getToolPresentationKind(tool) ?? 'generic';
}

export type ResultRowsKind = 'grep' | 'glob' | 'list';

/** Canonical result-row kind for tools that render as result rows. */
export function getResultRowsKind(tool: string): ResultRowsKind | undefined {
  const kind = getToolPresentationKind(tool);
  return kind === 'glob' || kind === 'grep' || kind === 'list' ? kind : undefined;
}

/** Whether a non-patch result-row part owns the detail viewport. */
export function ownsResultRowsViewport(tool: string, rows: number, hasPatch: boolean): boolean {
  return !hasPatch && rows > 0 && getResultRowsKind(tool) !== undefined;
}
