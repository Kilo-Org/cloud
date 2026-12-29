import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';

import {
  type OrgRequestLogFilters,
  type OrgRequestLogListInput,
} from '@/lib/hooks/use-org-billing-queries';

/** The input bounds `organizations.requestLogs.list` enforces on its filters. */
export const REQUEST_LOGS_MODEL_PREFIX_MAX_LENGTH = 200;
export const REQUEST_LOGS_PROJECT_ID_MAX_LENGTH = 256;

export type RequestLogFilterKey = keyof OrgRequestLogFilters;

type RequestLogAutoModel = NonNullable<OrgRequestLogListInput['autoModel']>;
type RequestLogTaskType = NonNullable<OrgRequestLogListInput['taskType']>;
type RequestLogSubtask = NonNullable<OrgRequestLogListInput['subtask']>;

type RequestLogFilterOption<T extends string> = Readonly<{
  value: T;
  labelKey: string;
}>;

/**
 * Every router tier the server accepts, mapped to its existing catalog label.
 * The record is checked against the inferred input union, so a router tier
 * added to the backend fails typecheck here until this map names it.
 */
const AUTO_MODEL_LABEL_KEYS = {
  [KILO_AUTO_MODEL_TIERS.efficient.id]: 'models.auto.efficient',
  [KILO_AUTO_MODEL_TIERS.frontier.id]: 'models.auto.frontier',
} as const satisfies Record<RequestLogAutoModel, string>;

const TASK_TYPE_LABEL_KEYS = {
  implementation: 'organization.requestLogs.filters.taskTypes.implementation',
  debugging: 'organization.requestLogs.filters.taskTypes.debugging',
  refactoring: 'organization.requestLogs.filters.taskTypes.refactoring',
  planning_design: 'organization.requestLogs.filters.taskTypes.planning_design',
  investigation: 'organization.requestLogs.filters.taskTypes.investigation',
  agentic_execution: 'organization.requestLogs.filters.taskTypes.agentic_execution',
} as const satisfies Record<RequestLogTaskType, string>;

const SUBTASK_LABEL_KEYS = {
  feature_development: 'organization.requestLogs.filters.subtasks.feature_development',
  code_generation: 'organization.requestLogs.filters.subtasks.code_generation',
  test_creation: 'organization.requestLogs.filters.subtasks.test_creation',
  bug_fixing: 'organization.requestLogs.filters.subtasks.bug_fixing',
  test_repair: 'organization.requestLogs.filters.subtasks.test_repair',
  root_cause_analysis: 'organization.requestLogs.filters.subtasks.root_cause_analysis',
  code_cleanup: 'organization.requestLogs.filters.subtasks.code_cleanup',
  architecture_improvement: 'organization.requestLogs.filters.subtasks.architecture_improvement',
  migration: 'organization.requestLogs.filters.subtasks.migration',
  architecture_design: 'organization.requestLogs.filters.subtasks.architecture_design',
  technical_planning: 'organization.requestLogs.filters.subtasks.technical_planning',
  system_design: 'organization.requestLogs.filters.subtasks.system_design',
  repo_exploration: 'organization.requestLogs.filters.subtasks.repo_exploration',
  codebase_understanding: 'organization.requestLogs.filters.subtasks.codebase_understanding',
  external_research: 'organization.requestLogs.filters.subtasks.external_research',
  tool_usage: 'organization.requestLogs.filters.subtasks.tool_usage',
  terminal_operations: 'organization.requestLogs.filters.subtasks.terminal_operations',
  multi_step_execution: 'organization.requestLogs.filters.subtasks.multi_step_execution',
} as const satisfies Record<RequestLogSubtask, string>;

function isLabelKey<T extends string>(labelKeys: Record<T, string>, value: string): value is T {
  return Object.hasOwn(labelKeys, value);
}

function optionsFromLabelKeys<T extends string>(
  labelKeys: Record<T, string>
): readonly RequestLogFilterOption<T>[] {
  return (Object.entries(labelKeys) as [T, string][]).map(([value, labelKey]) => ({
    value,
    labelKey,
  }));
}

export const REQUEST_LOG_AUTO_MODEL_OPTIONS = optionsFromLabelKeys(AUTO_MODEL_LABEL_KEYS);
export const REQUEST_LOG_TASK_TYPE_OPTIONS = optionsFromLabelKeys(TASK_TYPE_LABEL_KEYS);
export const REQUEST_LOG_SUBTASK_OPTIONS = optionsFromLabelKeys(SUBTASK_LABEL_KEYS);

const FILTER_LABEL_KEYS = {
  userId: 'agentChat.messageDetails.roleUser',
  modelPrefix: 'organization.requestLogs.filters.modelPrefix',
  projectId: 'organization.requestLogs.filters.projectId',
  autoModel: 'organization.requestLogs.filters.autoModel',
  taskType: 'organization.requestLogs.filters.taskType',
  subtask: 'organization.requestLogs.filters.subtask',
} as const satisfies Record<RequestLogFilterKey, string>;

export type RequestLogFilterValidation = {
  modelPrefix?: 'tooLong';
  projectId?: 'tooLong' | 'invalid';
};

/**
 * Replaces valid surrogate pairs before looking for lone UTF-16 surrogates,
 * because the native runtime does not expose `String.prototype.isWellFormed`.
 */
function isWellFormedText(value: string): boolean {
  return !/[\uD800-\uDFFF]/.test(value.replaceAll(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''));
}

/** The server's project-id rule: bounded, well-formed text with no null byte. */
export function isValidRequestLogProjectId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= REQUEST_LOGS_PROJECT_ID_MAX_LENGTH &&
    isWellFormedText(value) &&
    !value.includes('\0')
  );
}

export function validateRequestLogFilters(
  filters: OrgRequestLogFilters
): RequestLogFilterValidation {
  const errors: RequestLogFilterValidation = {};
  const modelPrefix = filters.modelPrefix?.trim() ?? '';
  if (modelPrefix.length > REQUEST_LOGS_MODEL_PREFIX_MAX_LENGTH) {
    errors.modelPrefix = 'tooLong';
  }
  const projectId = filters.projectId;
  if (projectId !== undefined && projectId !== '') {
    if (projectId.length > REQUEST_LOGS_PROJECT_ID_MAX_LENGTH) {
      errors.projectId = 'tooLong';
    } else if (!isValidRequestLogProjectId(projectId)) {
      errors.projectId = 'invalid';
    }
  }
  return errors;
}

/**
 * The tRPC filter fragment for a committed filter set. Empty and undefined
 * fields are omitted entirely, so an unfiltered request keeps its original
 * query key and the server receives no blank filters.
 */
export function toRequestLogQueryFilters(filters: OrgRequestLogFilters): OrgRequestLogFilters {
  const query: OrgRequestLogFilters = {};
  if (filters.userId !== undefined && filters.userId !== '') {
    query.userId = filters.userId;
  }
  const modelPrefix = filters.modelPrefix?.trim();
  if (modelPrefix !== undefined && modelPrefix !== '') {
    query.modelPrefix = modelPrefix;
  }
  if (filters.projectId !== undefined && filters.projectId !== '') {
    query.projectId = filters.projectId;
  }
  if (filters.autoModel !== undefined) {
    query.autoModel = filters.autoModel;
  }
  if (filters.taskType !== undefined) {
    query.taskType = filters.taskType;
  }
  if (filters.subtask !== undefined) {
    query.subtask = filters.subtask;
  }
  return query;
}

export function clearRequestLogFilters(): OrgRequestLogFilters {
  return {};
}

export type ActiveRequestLogFilter = Readonly<{
  key: RequestLogFilterKey;
  labelKey: string;
  value: string;
}>;

export function activeRequestLogFilters(
  filters: OrgRequestLogFilters
): readonly ActiveRequestLogFilter[] {
  const query = toRequestLogQueryFilters(filters);
  const active: ActiveRequestLogFilter[] = [];
  if (query.userId !== undefined) {
    active.push({
      key: 'userId',
      labelKey: FILTER_LABEL_KEYS.userId,
      value: query.userId,
    });
  }
  if (query.modelPrefix !== undefined) {
    active.push({
      key: 'modelPrefix',
      labelKey: FILTER_LABEL_KEYS.modelPrefix,
      value: query.modelPrefix,
    });
  }
  if (query.projectId !== undefined) {
    active.push({
      key: 'projectId',
      labelKey: FILTER_LABEL_KEYS.projectId,
      value: query.projectId,
    });
  }
  if (query.autoModel !== undefined) {
    active.push({
      key: 'autoModel',
      labelKey: FILTER_LABEL_KEYS.autoModel,
      value: query.autoModel,
    });
  }
  if (query.taskType !== undefined) {
    active.push({
      key: 'taskType',
      labelKey: FILTER_LABEL_KEYS.taskType,
      value: query.taskType,
    });
  }
  if (query.subtask !== undefined) {
    active.push({
      key: 'subtask',
      labelKey: FILTER_LABEL_KEYS.subtask,
      value: query.subtask,
    });
  }
  return active;
}

function optionLabelKey<T extends string>(
  labelKeys: Record<T, string>,
  value: string
): string | null {
  return isLabelKey(labelKeys, value) ? (labelKeys[value] ?? null) : null;
}

/** The catalog key for a discrete filter's value, or null for free-form values. */
export function requestLogFilterValueLabelKey(filter: ActiveRequestLogFilter): string | null {
  switch (filter.key) {
    case 'autoModel': {
      return optionLabelKey(AUTO_MODEL_LABEL_KEYS, filter.value);
    }
    case 'taskType': {
      return optionLabelKey(TASK_TYPE_LABEL_KEYS, filter.value);
    }
    case 'subtask': {
      return optionLabelKey(SUBTASK_LABEL_KEYS, filter.value);
    }
    case 'userId':
    case 'modelPrefix':
    case 'projectId': {
      return null;
    }
    default: {
      const exhaustive: never = filter.key;
      return exhaustive;
    }
  }
}

export function removeRequestLogFilter(
  filters: OrgRequestLogFilters,
  key: RequestLogFilterKey
): OrgRequestLogFilters {
  if (filters[key] === undefined) {
    return filters;
  }
  const next = { ...filters };
  switch (key) {
    case 'userId': {
      delete next.userId;
      break;
    }
    case 'modelPrefix': {
      delete next.modelPrefix;
      break;
    }
    case 'projectId': {
      delete next.projectId;
      break;
    }
    case 'autoModel': {
      delete next.autoModel;
      break;
    }
    case 'taskType': {
      delete next.taskType;
      break;
    }
    case 'subtask': {
      delete next.subtask;
      break;
    }
    default: {
      const exhaustive: never = key;
      return exhaustive;
    }
  }
  return next;
}

export type RequestLogMember = Readonly<{
  id?: string | null;
  name?: string | null;
  email?: string | null;
  status?: string | null;
}>;

/** Active member id -> display label; unresolved ids stay absent so callers fall back. */
export function requestLogMemberLabelMap(
  members: readonly RequestLogMember[] | undefined
): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  for (const member of members ?? []) {
    if (member.status === 'active') {
      const id = member.id?.trim();
      if (id !== undefined && id !== '') {
        const name = member.name?.trim();
        const email = member.email?.trim();
        let label = id;
        if (name !== undefined && name !== '') {
          label = name;
        } else if (email !== undefined && email !== '') {
          label = email;
        }
        labels.set(id, label);
      }
    }
  }
  return labels;
}

type RequestLogMemberOption = Readonly<{
  id: string;
  label: string;
}>;

/** Active members sorted by label, for the sheet's user filter rows. */
export function requestLogMemberOptions(
  members: readonly RequestLogMember[] | undefined
): readonly RequestLogMemberOption[] {
  return [...requestLogMemberLabelMap(members).entries()]
    .map(([id, label]) => ({ id, label }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}
