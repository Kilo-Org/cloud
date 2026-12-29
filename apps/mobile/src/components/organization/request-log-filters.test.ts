import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { describe, expect, it } from 'vitest';

import { formatClockTime, formatNumber } from '@/lib/format';
import { type OrgRequestLogFilters } from '@/lib/hooks/use-org-billing-queries';

import {
  activeRequestLogFilters,
  clearRequestLogFilters,
  isValidRequestLogProjectId,
  removeRequestLogFilter,
  REQUEST_LOG_AUTO_MODEL_OPTIONS,
  REQUEST_LOG_SUBTASK_OPTIONS,
  REQUEST_LOG_TASK_TYPE_OPTIONS,
  REQUEST_LOGS_MODEL_PREFIX_MAX_LENGTH,
  REQUEST_LOGS_PROJECT_ID_MAX_LENGTH,
  requestLogFilterValueLabelKey,
  requestLogMemberLabelMap,
  requestLogMemberOptions,
  toRequestLogQueryFilters,
  validateRequestLogFilters,
} from './request-log-filters';
import { requestLogDateLocale } from './request-log-window';

const EFFICIENT = KILO_AUTO_MODEL_TIERS.efficient.id;
const FRONTIER = KILO_AUTO_MODEL_TIERS.frontier.id;

function filters(overrides: OrgRequestLogFilters = {}): OrgRequestLogFilters {
  return { ...overrides };
}

describe('requestLogDateLocale', () => {
  it('formats clocks with the same numbering system as counts and costs', () => {
    const date = new Date(2026, 0, 15, 10, 0);
    const leadingDigits = (value: string): string =>
      (value.match(/\p{Nd}/gu) ?? []).slice(0, 2).join('');
    for (const locale of ['en', 'ar', 'ar-EG', 'fa']) {
      expect(leadingDigits(formatClockTime(date, requestLogDateLocale(locale)))).toBe(
        formatNumber(10, locale)
      );
    }
  });
});

describe('toRequestLogQueryFilters', () => {
  it('omits every empty and undefined field', () => {
    expect(toRequestLogQueryFilters(filters())).toEqual({});
    expect(
      toRequestLogQueryFilters(filters({ userId: '', modelPrefix: '   ', projectId: '' }))
    ).toEqual({});
  });

  it('keeps every set filter and trims the model prefix', () => {
    expect(
      toRequestLogQueryFilters(
        filters({
          userId: 'user-1',
          modelPrefix: '  anthropic/  ',
          projectId: 'project-1',
          autoModel: EFFICIENT,
          taskType: 'implementation',
          subtask: 'feature_development',
        })
      )
    ).toEqual({
      userId: 'user-1',
      modelPrefix: 'anthropic/',
      projectId: 'project-1',
      autoModel: EFFICIENT,
      taskType: 'implementation',
      subtask: 'feature_development',
    });
  });
});

describe('project id validation', () => {
  it('accepts bounded well-formed text, including a surrogate pair', () => {
    expect(isValidRequestLogProjectId('project-1')).toBe(true);
    expect(isValidRequestLogProjectId('project-😀')).toBe(true);
    expect(isValidRequestLogProjectId('a'.repeat(REQUEST_LOGS_PROJECT_ID_MAX_LENGTH))).toBe(true);
  });

  it('rejects empty, oversized, null-byte and ill-formed values', () => {
    expect(isValidRequestLogProjectId('')).toBe(false);
    expect(isValidRequestLogProjectId('a'.repeat(REQUEST_LOGS_PROJECT_ID_MAX_LENGTH + 1))).toBe(
      false
    );
    expect(isValidRequestLogProjectId('project\0id')).toBe(false);
    expect(isValidRequestLogProjectId('project\uD800')).toBe(false);
    expect(isValidRequestLogProjectId('project\uDC00')).toBe(false);
  });
});

describe('validateRequestLogFilters', () => {
  it('accepts an empty filter set and the exact server bounds', () => {
    expect(validateRequestLogFilters(filters())).toEqual({});
    expect(
      validateRequestLogFilters(
        filters({
          modelPrefix: `  ${'a'.repeat(REQUEST_LOGS_MODEL_PREFIX_MAX_LENGTH)}  `,
          projectId: 'a'.repeat(REQUEST_LOGS_PROJECT_ID_MAX_LENGTH),
        })
      )
    ).toEqual({});
  });

  it('reports an overlong model prefix after trimming', () => {
    expect(
      validateRequestLogFilters(
        filters({ modelPrefix: 'a'.repeat(REQUEST_LOGS_MODEL_PREFIX_MAX_LENGTH + 1) })
      )
    ).toEqual({ modelPrefix: 'tooLong' });
  });

  it('reports an oversized project id separately from an ill-formed one', () => {
    expect(
      validateRequestLogFilters(
        filters({ projectId: 'a'.repeat(REQUEST_LOGS_PROJECT_ID_MAX_LENGTH + 1) })
      )
    ).toEqual({ projectId: 'tooLong' });
    expect(validateRequestLogFilters(filters({ projectId: 'project\0id' }))).toEqual({
      projectId: 'invalid',
    });
    expect(validateRequestLogFilters(filters({ projectId: 'project\uD800' }))).toEqual({
      projectId: 'invalid',
    });
    expect(validateRequestLogFilters(filters({ projectId: '' }))).toEqual({});
  });
});

describe('filter option maps', () => {
  it('covers both router tiers and orders task types and subtasks as the server does', () => {
    expect(REQUEST_LOG_AUTO_MODEL_OPTIONS).toEqual([
      { value: EFFICIENT, labelKey: 'models.auto.efficient' },
      { value: FRONTIER, labelKey: 'models.auto.frontier' },
    ]);
    expect(REQUEST_LOG_TASK_TYPE_OPTIONS.map(option => option.value)).toEqual([
      'implementation',
      'debugging',
      'refactoring',
      'planning_design',
      'investigation',
      'agentic_execution',
    ]);
    expect(REQUEST_LOG_SUBTASK_OPTIONS).toHaveLength(18);
    expect(REQUEST_LOG_SUBTASK_OPTIONS[0]).toEqual({
      value: 'feature_development',
      labelKey: 'organization.requestLogs.filters.subtasks.feature_development',
    });
    expect(REQUEST_LOG_SUBTASK_OPTIONS.at(-1)).toEqual({
      value: 'multi_step_execution',
      labelKey: 'organization.requestLogs.filters.subtasks.multi_step_execution',
    });
  });
});

describe('activeRequestLogFilters', () => {
  it('lists every active filter in form order with the trimmed model prefix', () => {
    const active = activeRequestLogFilters(
      filters({
        userId: 'user-1',
        modelPrefix: '  anthropic/ ',
        projectId: 'project-1',
        autoModel: EFFICIENT,
        taskType: 'debugging',
        subtask: 'bug_fixing',
      })
    );
    expect(active).toEqual([
      {
        key: 'userId',
        labelKey: 'agentChat.messageDetails.roleUser',
        value: 'user-1',
      },
      {
        key: 'modelPrefix',
        labelKey: 'organization.requestLogs.filters.modelPrefix',
        value: 'anthropic/',
      },
      {
        key: 'projectId',
        labelKey: 'organization.requestLogs.filters.projectId',
        value: 'project-1',
      },
      {
        key: 'autoModel',
        labelKey: 'organization.requestLogs.filters.autoModel',
        value: EFFICIENT,
      },
      {
        key: 'taskType',
        labelKey: 'organization.requestLogs.filters.taskType',
        value: 'debugging',
      },
      {
        key: 'subtask',
        labelKey: 'organization.requestLogs.filters.subtask',
        value: 'bug_fixing',
      },
    ]);
    expect(activeRequestLogFilters(filters())).toEqual([]);
  });

  it('maps discrete values to their catalog keys and free-form values to null', () => {
    const active = activeRequestLogFilters(
      filters({
        userId: 'user-1',
        modelPrefix: 'anthropic/',
        projectId: 'project-1',
        autoModel: EFFICIENT,
        taskType: 'planning_design',
        subtask: 'system_design',
      })
    );
    const labelKeys = active.map(filter => requestLogFilterValueLabelKey(filter));
    expect(labelKeys).toEqual([
      null,
      null,
      null,
      'models.auto.efficient',
      'organization.requestLogs.filters.taskTypes.planning_design',
      'organization.requestLogs.filters.subtasks.system_design',
    ]);
  });
});

describe('filter removal', () => {
  it('removes one key and returns the same object when the key is absent', () => {
    const current = filters({ userId: 'user-1', modelPrefix: 'anthropic/' });
    expect(removeRequestLogFilter(current, 'userId')).toEqual({ modelPrefix: 'anthropic/' });
    expect(removeRequestLogFilter(current, 'projectId')).toBe(current);
    expect(clearRequestLogFilters()).toEqual({});
  });
});

describe('member labels', () => {
  const members = [
    { id: 'user-3', name: '  ', email: 'grace@example.com', status: 'active' },
    { id: 'user-1', name: 'Ada Lovelace', email: 'ada@example.com', status: 'active' },
    { id: 'user-2', name: '', email: '', status: 'active' },
    { id: 'invite-1', email: 'pending@example.com', status: 'invited' },
  ] as const;

  it('resolves active labels by name, then email, then id', () => {
    const labels = requestLogMemberLabelMap(members);
    expect(labels.get('user-1')).toBe('Ada Lovelace');
    expect(labels.get('user-3')).toBe('grace@example.com');
    expect(labels.get('user-2')).toBe('user-2');
    expect(labels.has('invite-1')).toBe(false);
    expect(labels.has('missing')).toBe(false);
  });

  it('sorts active members by label with an id tie-breaker', () => {
    const options = requestLogMemberOptions(members);
    expect(options.map(option => option.id)).toEqual(['user-1', 'user-3', 'user-2']);
    expect(
      requestLogMemberOptions([
        { id: 'b', name: 'Same', status: 'active' },
        { id: 'a', name: 'Same', status: 'active' },
      ]).map(option => option.id)
    ).toEqual(['a', 'b']);
    expect(requestLogMemberOptions(undefined)).toEqual([]);
  });
});
