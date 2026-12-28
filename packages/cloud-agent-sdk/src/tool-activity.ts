/**
 * Client-safe tool-to-activity classification shared by web and mobile.
 * Each client maps these stable keys to its own presentation copy so tool
 * coverage cannot drift between surfaces.
 */
export const TOOL_ACTIVITY_KEYS = [
  'exploring',
  'searching-codebase',
  'making-edits',
  'running-commands',
  'searching-web',
  'planning-next-steps',
  'delegating-work',
  'asking-question',
  'loading-skill',
  'considering-next-steps',
] as const;

export type ToolActivityKey = (typeof TOOL_ACTIVITY_KEYS)[number];

const TOOL_ACTIVITY_BY_TOOL = new Map<string, ToolActivityKey>([
  ['read', 'exploring'],
  ['grep', 'searching-codebase'],
  ['glob', 'searching-codebase'],
  ['list', 'searching-codebase'],
  ['edit', 'making-edits'],
  ['write', 'making-edits'],
  ['bash', 'running-commands'],
  ['websearch', 'searching-web'],
  ['webfetch', 'searching-web'],
  ['codesearch', 'searching-web'],
  ['todowrite', 'planning-next-steps'],
  ['todoread', 'planning-next-steps'],
  ['task', 'delegating-work'],
  ['question', 'asking-question'],
  ['skill', 'loading-skill'],
]);

/** Classify a tool name, including unknown and inherited Object property names. */
export function classifyToolActivity(tool: string): ToolActivityKey {
  return TOOL_ACTIVITY_BY_TOOL.get(tool) ?? 'considering-next-steps';
}
