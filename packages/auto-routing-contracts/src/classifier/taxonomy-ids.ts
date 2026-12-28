/**
 * Lightweight task, subtype, and axis identifiers for the classifier taxonomy.
 *
 * The prose criteria live in `./taxonomy` (exported from the `/classifier`
 * subpath). Keeping only the identifiers here lets the root contracts
 * entrypoint derive its lists and schemas without pulling the prose dataset
 * into browser bundles. `taxonomy.test.ts` verifies these identifiers stay in
 * sync with the prose taxonomy.
 */
export const CLASSIFIER_SUBTYPES_BY_TASK_TYPE = {
  implementation: ['feature_development', 'code_generation', 'test_creation'],
  debugging: ['bug_fixing', 'test_repair', 'root_cause_analysis'],
  refactoring: ['code_cleanup', 'architecture_improvement', 'migration'],
  planning_design: ['architecture_design', 'technical_planning', 'system_design'],
  investigation: ['repo_exploration', 'codebase_understanding', 'external_research'],
  agentic_execution: ['tool_usage', 'terminal_operations', 'multi_step_execution'],
} as const;

export const CONTEXT_COMPLEXITY_IDS = ['small', 'medium', 'large'] as const;
export const REASONING_COMPLEXITY_IDS = ['low', 'medium', 'high'] as const;
export const RISK_LEVEL_IDS = ['low', 'medium', 'high'] as const;
export const EXECUTION_MODE_IDS = [
  'answer_only',
  'code_change',
  'command_execution',
  'multi_step_project',
] as const;
