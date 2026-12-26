/**
 * The single mapping from built-in tool ids to the catalog key that names them.
 * Transcript rows, tool-card display, and permission subjects all read this so
 * a tool is named the same way wherever it is shown.
 */
export const TOOL_LABEL_KEYS = {
  read: 'agentChat.toolCard.toolRead',
  edit: 'agentChat.toolCard.toolEdit',
  write: 'agentChat.toolCard.toolWrite',
  bash: 'agentChat.toolCard.toolBash',
  glob: 'agentChat.toolCard.toolGlob',
  grep: 'agentChat.toolCard.toolGrep',
  list: 'agentChat.toolCard.toolList',
  patch: 'agentChat.toolCard.toolPatch',
  apply_patch: 'agentChat.toolCard.toolPatch',
  task: 'agentChat.toolCard.toolTask',
  webfetch: 'agentChat.toolCard.toolWebFetch',
  websearch: 'agentChat.toolCard.toolWebSearch',
  codesearch: 'agentChat.toolCard.toolCodeSearch',
  todoread: 'agentChat.toolCard.toolTodo',
  todowrite: 'agentChat.toolCard.toolTodo',
  skill: 'agentChat.toolCard.toolSkill',
  lsp: 'agentChat.toolCard.toolLsp',
  browser_open: 'agentChat.toolCard.toolBrowser',
  notebook_read: 'agentChat.toolCard.toolNotebook',
  notebook_edit: 'agentChat.toolCard.toolNotebook',
  notebook_execute: 'agentChat.toolCard.toolNotebook',
  board_read: 'agentChat.toolCard.toolBoard',
  board_post: 'agentChat.toolCard.toolBoard',
  question: 'agentChat.toolCard.toolQuestion',
  suggest: 'agentChat.toolCard.toolSuggest',
  recall: 'agentChat.toolCard.toolRecall',
  repo_clone: 'agentChat.toolCard.toolRepoClone',
  repo_overview: 'agentChat.toolCard.toolRepoOverview',
  semantic_search: 'agentChat.toolCard.toolSemanticSearch',
} as const satisfies Record<string, string>;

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

export type ToolLabelKey = keyof typeof TOOL_LABEL_KEYS;
