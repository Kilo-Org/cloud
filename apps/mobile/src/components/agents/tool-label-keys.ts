/**
 * The single catalog of built-in tool ids and aliases. Every built-in tool is
 * declared once here; label keys, canonical tool names, presentation kinds,
 * and display labels are derived from this table so a tool cannot drift
 * between the transcript, tool cards, permission prompts, and row icons.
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

export const BUILT_IN_TOOL_CATALOG = {
  read: { labelKey: 'agentChat.toolCard.toolRead', presentation: 'read', canonical: true },
  edit: { labelKey: 'agentChat.toolCard.toolEdit', presentation: 'edit', canonical: true },
  write: { labelKey: 'agentChat.toolCard.toolWrite', presentation: 'write', canonical: true },
  bash: { labelKey: 'agentChat.toolCard.toolBash', presentation: 'bash', canonical: true },
  glob: { labelKey: 'agentChat.toolCard.toolGlob', presentation: 'glob', canonical: true },
  grep: { labelKey: 'agentChat.toolCard.toolGrep', presentation: 'grep', canonical: true },
  websearch: {
    labelKey: 'agentChat.toolCard.toolWebSearch',
    presentation: 'websearch',
    canonical: true,
  },
  list: { labelKey: 'agentChat.toolCard.toolList', presentation: 'list', canonical: true },
  patch: { labelKey: 'agentChat.toolCard.toolPatch', presentation: 'patch', canonical: true },
  todoread: { labelKey: 'agentChat.toolCard.toolTodo', presentation: 'todo', canonical: true },
  task: { labelKey: 'agentChat.toolCard.toolTask', presentation: 'task', canonical: true },
  suggest: {
    labelKey: 'agentChat.toolCard.toolSuggest',
    presentation: 'suggest',
    canonical: true,
  },
  apply_patch: { labelKey: 'agentChat.toolCard.toolPatch', presentation: 'patch' },
  webfetch: { labelKey: 'agentChat.toolCard.toolWebFetch', presentation: 'websearch' },
  codesearch: { labelKey: 'agentChat.toolCard.toolCodeSearch', presentation: 'websearch' },
  todowrite: { labelKey: 'agentChat.toolCard.toolTodo', presentation: 'todo' },
  skill: { labelKey: 'agentChat.toolCard.toolSkill' },
  lsp: { labelKey: 'agentChat.toolCard.toolLsp' },
  browser_open: { labelKey: 'agentChat.toolCard.toolBrowser' },
  notebook_read: { labelKey: 'agentChat.toolCard.toolNotebook' },
  notebook_edit: { labelKey: 'agentChat.toolCard.toolNotebook' },
  notebook_execute: { labelKey: 'agentChat.toolCard.toolNotebook' },
  board_read: { labelKey: 'agentChat.toolCard.toolBoard' },
  board_post: { labelKey: 'agentChat.toolCard.toolBoard' },
  question: { labelKey: 'agentChat.toolCard.toolQuestion' },
  recall: { labelKey: 'agentChat.toolCard.toolRecall' },
  repo_clone: { labelKey: 'agentChat.toolCard.toolRepoClone' },
  repo_overview: { labelKey: 'agentChat.toolCard.toolRepoOverview' },
  semantic_search: { labelKey: 'agentChat.toolCard.toolSemanticSearch' },
} as const satisfies Record<
  string,
  { labelKey: string; presentation?: ToolPresentationKind; canonical?: true }
>;

type BuiltInToolCatalog = typeof BUILT_IN_TOOL_CATALOG;

export type BuiltInToolId = keyof BuiltInToolCatalog;

type LabelKeyOf<T> = T extends { labelKey: infer K } ? K : never;

export const TOOL_LABEL_KEYS = Object.fromEntries(
  Object.entries(BUILT_IN_TOOL_CATALOG).map(([id, entry]) => [id, entry.labelKey])
) as { [K in BuiltInToolId]: LabelKeyOf<BuiltInToolCatalog[K]> };

export type ToolLabelKey = (typeof TOOL_LABEL_KEYS)[BuiltInToolId];

/** The label key for a built-in tool, guarded against prototype members. */
export function getToolLabelKey(tool: string): ToolLabelKey | undefined {
  return Object.hasOwn(TOOL_LABEL_KEYS, tool) ? TOOL_LABEL_KEYS[tool as BuiltInToolId] : undefined;
}

/**
 * Permission subjects that are not tools — external directory access, the loop
 * guard, the agent manager, and a sandbox escalation. Permission prompts read
 * these alongside `TOOL_LABEL_KEYS`.
 *
 * The card sentence reads "Allow {{permission}}?", so a value is a noun or
 * gerund phrase that fits that sentence, never an English-cased id.
 */
export const PERMISSION_SUBJECT_KEYS = {
  external_directory: 'agentChat.permissionCard.subjectExternalDirectory',
  doom_loop: 'agentChat.permissionCard.subjectDoomLoop',
  agent_manager: 'agentChat.permissionCard.subjectAgentManager',
  sandbox_escalation: 'agentChat.permissionCard.subjectSandboxEscalation',
} as const satisfies Record<string, string>;
