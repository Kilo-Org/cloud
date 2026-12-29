import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { type inferRouterInputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { type OrgRequestLogQueryFilters } from '@/lib/hooks/use-org-billing-queries';

type RequestLogsListInput = inferRouterInputs<MobileRouter>['organizations']['requestLogs']['list'];
type OrgRequestLogAutoModel = NonNullable<RequestLogsListInput['autoModel']>;
type OrgRequestLogTaskType = NonNullable<RequestLogsListInput['taskType']>;
type OrgRequestLogSubtask = NonNullable<RequestLogsListInput['subtask']>;

/** The server's own limits for the two free-text request-log filters. */
export const ORG_REQUEST_LOG_MODEL_PREFIX_MAX_LENGTH = 200;
export const ORG_REQUEST_LOG_PROJECT_ID_MAX_LENGTH = 256;

const ORG_REQUEST_LOG_USER_ID_MAX_LENGTH = 256;

export const AUTO_MODEL_OPTIONS = [
  { value: KILO_AUTO_MODEL_TIERS.efficient.id, labelKey: 'models.auto.efficient' },
  { value: KILO_AUTO_MODEL_TIERS.frontier.id, labelKey: 'models.auto.frontier' },
] as const satisfies readonly {
  value: OrgRequestLogAutoModel;
  labelKey: string;
}[];

export const TASK_TYPE_OPTIONS = [
  {
    value: 'implementation',
    labelKey: 'organization.requestLogs.filters.taskTypes.implementation',
  },
  { value: 'debugging', labelKey: 'organization.requestLogs.filters.taskTypes.debugging' },
  { value: 'refactoring', labelKey: 'organization.requestLogs.filters.taskTypes.refactoring' },
  {
    value: 'planning_design',
    labelKey: 'organization.requestLogs.filters.taskTypes.planning_design',
  },
  {
    value: 'investigation',
    labelKey: 'organization.requestLogs.filters.taskTypes.investigation',
  },
  {
    value: 'agentic_execution',
    labelKey: 'organization.requestLogs.filters.taskTypes.agentic_execution',
  },
] as const satisfies readonly {
  value: OrgRequestLogTaskType;
  labelKey: string;
}[];

export const SUBTASK_OPTIONS = [
  {
    value: 'feature_development',
    labelKey: 'organization.requestLogs.filters.subtasks.feature_development',
  },
  {
    value: 'code_generation',
    labelKey: 'organization.requestLogs.filters.subtasks.code_generation',
  },
  {
    value: 'test_creation',
    labelKey: 'organization.requestLogs.filters.subtasks.test_creation',
  },
  { value: 'bug_fixing', labelKey: 'organization.requestLogs.filters.subtasks.bug_fixing' },
  { value: 'test_repair', labelKey: 'organization.requestLogs.filters.subtasks.test_repair' },
  {
    value: 'root_cause_analysis',
    labelKey: 'organization.requestLogs.filters.subtasks.root_cause_analysis',
  },
  { value: 'code_cleanup', labelKey: 'organization.requestLogs.filters.subtasks.code_cleanup' },
  {
    value: 'architecture_improvement',
    labelKey: 'organization.requestLogs.filters.subtasks.architecture_improvement',
  },
  { value: 'migration', labelKey: 'organization.requestLogs.filters.subtasks.migration' },
  {
    value: 'architecture_design',
    labelKey: 'organization.requestLogs.filters.subtasks.architecture_design',
  },
  {
    value: 'technical_planning',
    labelKey: 'organization.requestLogs.filters.subtasks.technical_planning',
  },
  { value: 'system_design', labelKey: 'organization.requestLogs.filters.subtasks.system_design' },
  {
    value: 'repo_exploration',
    labelKey: 'organization.requestLogs.filters.subtasks.repo_exploration',
  },
  {
    value: 'codebase_understanding',
    labelKey: 'organization.requestLogs.filters.subtasks.codebase_understanding',
  },
  {
    value: 'external_research',
    labelKey: 'organization.requestLogs.filters.subtasks.external_research',
  },
  { value: 'tool_usage', labelKey: 'organization.requestLogs.filters.subtasks.tool_usage' },
  {
    value: 'terminal_operations',
    labelKey: 'organization.requestLogs.filters.subtasks.terminal_operations',
  },
  {
    value: 'multi_step_execution',
    labelKey: 'organization.requestLogs.filters.subtasks.multi_step_execution',
  },
] as const satisfies readonly {
  value: OrgRequestLogSubtask;
  labelKey: string;
}[];

export type OrgRequestLogFilters = Readonly<{
  userId: string | null;
  modelPrefix: string;
  projectId: string;
  autoModel: OrgRequestLogAutoModel | null;
  taskType: OrgRequestLogTaskType | null;
  subtask: OrgRequestLogSubtask | null;
}>;

export const EMPTY_ORG_REQUEST_LOG_FILTERS: OrgRequestLogFilters = {
  userId: null,
  modelPrefix: '',
  projectId: '',
  autoModel: null,
  taskType: null,
  subtask: null,
};

export type OrgRequestLogMember = Readonly<{
  id?: string | null;
  status: string;
  name?: string | null;
  email?: string | null;
}>;

type OrgRequestLogOption = Readonly<{
  value: string;
  label: string;
}>;

type ActiveOrgRequestLogFilterField =
  | 'userId'
  | 'modelPrefix'
  | 'projectId'
  | 'autoModel'
  | 'taskType'
  | 'subtask';

export type ActiveOrgRequestLogFilter = Readonly<{
  field: ActiveOrgRequestLogFilterField;
  value: string;
}>;

export const ORG_REQUEST_LOG_FILTER_FIELD_LABEL_KEYS = {
  userId: 'organization.members.roles.member',
  modelPrefix: 'organization.requestLogs.filters.fields.modelPrefix',
  projectId: 'organization.requestLogs.filters.fields.projectId',
  autoModel: 'organization.requestLogs.filters.fields.autoModel',
  taskType: 'organization.requestLogs.filters.fields.taskType',
  subtask: 'organization.requestLogs.filters.fields.subtask',
} as const satisfies Record<ActiveOrgRequestLogFilterField, string>;

/**
 * The catalog key for a selected option value, when the field is an enum.
 * Text and member fields resolve their labels elsewhere.
 */
export function orgRequestLogFilterOptionLabelKey(
  field: ActiveOrgRequestLogFilterField,
  value: string
): string | null {
  if (field === 'userId' || field === 'modelPrefix' || field === 'projectId') {
    return null;
  }
  switch (field) {
    case 'autoModel': {
      return AUTO_MODEL_OPTIONS.find(option => option.value === value)?.labelKey ?? null;
    }
    case 'taskType': {
      return TASK_TYPE_OPTIONS.find(option => option.value === value)?.labelKey ?? null;
    }
    case 'subtask': {
      return SUBTASK_OPTIONS.find(option => option.value === value)?.labelKey ?? null;
    }
    default: {
      return null;
    }
  }
}

/**
 * Normalizes every field to the backend request-log filter contract: the user
 * id is trimmed and bounded, the model prefix is trimmed to its server cap, and
 * a project id that is malformed UTF-16 or contains a NUL byte is rejected
 * instead of reaching the server, then capped at its own limit.
 */
export function sanitizeOrgRequestLogFilters(filters: OrgRequestLogFilters): OrgRequestLogFilters {
  const rawUserId = filters.userId?.trim() ?? '';
  const userId =
    rawUserId.length === 0 ? null : rawUserId.slice(0, ORG_REQUEST_LOG_USER_ID_MAX_LENGTH);
  const modelPrefix = filters.modelPrefix.trim().slice(0, ORG_REQUEST_LOG_MODEL_PREFIX_MAX_LENGTH);
  const projectId =
    filters.projectId.isWellFormed() && !filters.projectId.includes('\0')
      ? filters.projectId.slice(0, ORG_REQUEST_LOG_PROJECT_ID_MAX_LENGTH)
      : '';
  return {
    userId,
    modelPrefix,
    projectId,
    autoModel: filters.autoModel,
    taskType: filters.taskType,
    subtask: filters.subtask,
  };
}

/** The tRPC list input fragment, omitting every empty or unset filter. */
export function toOrgRequestLogQueryFilters(
  filters: OrgRequestLogFilters
): OrgRequestLogQueryFilters {
  const sanitized = sanitizeOrgRequestLogFilters(filters);
  return {
    ...(sanitized.userId !== null ? { userId: sanitized.userId } : {}),
    ...(sanitized.modelPrefix !== '' ? { modelPrefix: sanitized.modelPrefix } : {}),
    ...(sanitized.projectId !== '' ? { projectId: sanitized.projectId } : {}),
    ...(sanitized.autoModel !== null ? { autoModel: sanitized.autoModel } : {}),
    ...(sanitized.taskType !== null ? { taskType: sanitized.taskType } : {}),
    ...(sanitized.subtask !== null ? { subtask: sanitized.subtask } : {}),
  };
}

/** Every active filter in stable field order, for chips and the button count. */
export function activeOrgRequestLogFilters(
  filters: OrgRequestLogFilters
): ActiveOrgRequestLogFilter[] {
  const sanitized = sanitizeOrgRequestLogFilters(filters);
  const active: ActiveOrgRequestLogFilter[] = [];
  if (sanitized.userId !== null) {
    active.push({ field: 'userId', value: sanitized.userId });
  }
  if (sanitized.modelPrefix !== '') {
    active.push({ field: 'modelPrefix', value: sanitized.modelPrefix });
  }
  if (sanitized.projectId !== '') {
    active.push({ field: 'projectId', value: sanitized.projectId });
  }
  if (sanitized.autoModel !== null) {
    active.push({ field: 'autoModel', value: sanitized.autoModel });
  }
  if (sanitized.taskType !== null) {
    active.push({ field: 'taskType', value: sanitized.taskType });
  }
  if (sanitized.subtask !== null) {
    active.push({ field: 'subtask', value: sanitized.subtask });
  }
  return active;
}

/** Clears one field, returning the same object when it was already unset. */
export function removeOrgRequestLogFilter(
  filters: OrgRequestLogFilters,
  field: ActiveOrgRequestLogFilterField
): OrgRequestLogFilters {
  switch (field) {
    case 'userId': {
      return filters.userId === null ? filters : { ...filters, userId: null };
    }
    case 'modelPrefix': {
      return filters.modelPrefix === '' ? filters : { ...filters, modelPrefix: '' };
    }
    case 'projectId': {
      return filters.projectId === '' ? filters : { ...filters, projectId: '' };
    }
    case 'autoModel': {
      return filters.autoModel === null ? filters : { ...filters, autoModel: null };
    }
    case 'taskType': {
      return filters.taskType === null ? filters : { ...filters, taskType: null };
    }
    case 'subtask': {
      return filters.subtask === null ? filters : { ...filters, subtask: null };
    }
    default: {
      return filters;
    }
  }
}

/**
 * Active members sorted by name, then email, then id. An already-selected user
 * id that is not in the active list stays selectable with its id as its label,
 * matching the web user filter.
 */
function memberLabel(member: OrgRequestLogMember, id: string): string {
  if (member.name) {
    return member.name;
  }
  if (member.email) {
    return member.email;
  }
  return id;
}

export function buildOrgRequestLogMemberOptions(
  members: readonly OrgRequestLogMember[] | undefined,
  selectedUserId: string | null
): readonly OrgRequestLogOption[] {
  const options: OrgRequestLogOption[] = [];
  for (const member of members ?? []) {
    if (member.status === 'active' && member.id != null && member.id !== '') {
      options.push({ value: member.id, label: memberLabel(member, member.id) });
    }
  }
  options.sort((left, right) => left.label.localeCompare(right.label));
  if (
    selectedUserId !== null &&
    selectedUserId !== '' &&
    !options.some(option => option.value === selectedUserId)
  ) {
    options.push({ value: selectedUserId, label: selectedUserId });
  }
  return options;
}
