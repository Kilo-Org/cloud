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
