import { TOOL_LABEL_KEYS } from './tool-label-keys';

/**
 * The built-in tool presentations shared by the transcript card, the detail
 * sheet body, and the run row icon. A tool id resolves through its
 * `TOOL_LABEL_KEYS` entry, so every alias already shares that entry; every
 * other id — including prototype-inherited names — falls back to `'generic'`.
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

type ToolLabelKey = (typeof TOOL_LABEL_KEYS)[keyof typeof TOOL_LABEL_KEYS];

const PRESENTATION_KIND_BY_LABEL_KEY = {
  'agentChat.toolCard.toolRead': 'read',
  'agentChat.toolCard.toolEdit': 'edit',
  'agentChat.toolCard.toolWrite': 'write',
  'agentChat.toolCard.toolBash': 'bash',
  'agentChat.toolCard.toolGlob': 'glob',
  'agentChat.toolCard.toolGrep': 'grep',
  'agentChat.toolCard.toolWebSearch': 'websearch',
  'agentChat.toolCard.toolWebFetch': 'websearch',
  'agentChat.toolCard.toolCodeSearch': 'websearch',
  'agentChat.toolCard.toolList': 'list',
  'agentChat.toolCard.toolPatch': 'patch',
  'agentChat.toolCard.toolTodo': 'todo',
  'agentChat.toolCard.toolTask': 'task',
  'agentChat.toolCard.toolSuggest': 'suggest',
} as const satisfies Partial<Record<ToolLabelKey, ToolPresentationKind>>;

export function getToolPresentationKind(tool: string): ToolPresentationKind | undefined {
  if (!Object.hasOwn(TOOL_LABEL_KEYS, tool)) {
    return undefined;
  }
  const labelKey = TOOL_LABEL_KEYS[tool as keyof typeof TOOL_LABEL_KEYS];
  return Object.hasOwn(PRESENTATION_KIND_BY_LABEL_KEY, labelKey)
    ? PRESENTATION_KIND_BY_LABEL_KEY[labelKey as keyof typeof PRESENTATION_KIND_BY_LABEL_KEY]
    : undefined;
}

export function resolveToolPresentationKind(tool: string): BuiltInToolPresentationKind {
  return getToolPresentationKind(tool) ?? 'generic';
}
