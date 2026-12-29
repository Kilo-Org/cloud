import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { describe, expect, it } from 'vitest';

import {
  activeOrgRequestLogFilters,
  AUTO_MODEL_OPTIONS,
  buildOrgRequestLogMemberOptions,
  EMPTY_ORG_REQUEST_LOG_FILTERS,
  ORG_REQUEST_LOG_MODEL_PREFIX_MAX_LENGTH,
  ORG_REQUEST_LOG_PROJECT_ID_MAX_LENGTH,
  type OrgRequestLogFilters,
  removeOrgRequestLogFilter,
  sanitizeOrgRequestLogFilters,
  SUBTASK_OPTIONS,
  TASK_TYPE_OPTIONS,
  toOrgRequestLogQueryFilters,
} from './request-log-filters';

describe('organization request-log filters', () => {
  it('omits every empty filter from the query input', () => {
    expect(toOrgRequestLogQueryFilters(EMPTY_ORG_REQUEST_LOG_FILTERS)).toEqual({});
  });

  it('keeps all six populated filters in the query input', () => {
    const filters: OrgRequestLogFilters = {
      userId: ' user-1 ',
      modelPrefix: ' anthropic/ ',
      projectId: ' project-1 ',
      autoModel: AUTO_MODEL_OPTIONS[0].value,
      taskType: 'implementation',
      subtask: 'feature_development',
    };
    expect(toOrgRequestLogQueryFilters(filters)).toEqual({
      userId: 'user-1',
      modelPrefix: 'anthropic/',
      projectId: ' project-1 ',
      autoModel: KILO_AUTO_MODEL_TIERS.efficient.id,
      taskType: 'implementation',
      subtask: 'feature_development',
    });
  });

  it('trims the model prefix and caps both free-text filters at the server limits', () => {
    const sanitized = sanitizeOrgRequestLogFilters({
      ...EMPTY_ORG_REQUEST_LOG_FILTERS,
      modelPrefix: `  ${'m'.repeat(ORG_REQUEST_LOG_MODEL_PREFIX_MAX_LENGTH + 10)}  `,
      projectId: 'p'.repeat(ORG_REQUEST_LOG_PROJECT_ID_MAX_LENGTH + 10),
    });
    expect(sanitized.modelPrefix).toHaveLength(ORG_REQUEST_LOG_MODEL_PREFIX_MAX_LENGTH);
    expect(sanitized.modelPrefix.startsWith(' ')).toBe(false);
    expect(sanitized.projectId).toHaveLength(ORG_REQUEST_LOG_PROJECT_ID_MAX_LENGTH);
  });

  it('rejects malformed UTF-16 and NUL-containing project ids', () => {
    expect(
      sanitizeOrgRequestLogFilters({ ...EMPTY_ORG_REQUEST_LOG_FILTERS, projectId: 'bad\uD800id' })
        .projectId
    ).toBe('');
    expect(
      sanitizeOrgRequestLogFilters({ ...EMPTY_ORG_REQUEST_LOG_FILTERS, projectId: 'bad\0id' })
        .projectId
    ).toBe('');
    expect(
      toOrgRequestLogQueryFilters({
        ...EMPTY_ORG_REQUEST_LOG_FILTERS,
        projectId: 'bad\uD800id',
      })
    ).toEqual({});
    expect(
      toOrgRequestLogQueryFilters({ ...EMPTY_ORG_REQUEST_LOG_FILTERS, projectId: 'bad\0id' })
    ).toEqual({});
  });

  it('lists active filters in stable order and removes one field at a time', () => {
    const filters: OrgRequestLogFilters = {
      userId: 'user-1',
      modelPrefix: 'anthropic/',
      projectId: 'project-1',
      autoModel: KILO_AUTO_MODEL_TIERS.frontier.id,
      taskType: 'debugging',
      subtask: 'bug_fixing',
    };
    expect(activeOrgRequestLogFilters(filters).map(filter => filter.field)).toEqual([
      'userId',
      'modelPrefix',
      'projectId',
      'autoModel',
      'taskType',
      'subtask',
    ]);
    const withoutProject = removeOrgRequestLogFilter(filters, 'projectId');
    expect(withoutProject.projectId).toBe('');
    expect(withoutProject.modelPrefix).toBe('anthropic/');
    expect(removeOrgRequestLogFilter(withoutProject, 'projectId')).toBe(withoutProject);
  });

  it('checks every enum option against the backend contract', () => {
    expect(TASK_TYPE_OPTIONS.map(option => option.value)).toEqual([
      'implementation',
      'debugging',
      'refactoring',
      'planning_design',
      'investigation',
      'agentic_execution',
    ]);
    expect(AUTO_MODEL_OPTIONS.map(option => option.value)).toEqual([
      KILO_AUTO_MODEL_TIERS.efficient.id,
      KILO_AUTO_MODEL_TIERS.frontier.id,
    ]);
    expect(SUBTASK_OPTIONS).toHaveLength(18);
    expect(SUBTASK_OPTIONS[0].value).toBe('feature_development');
    expect(SUBTASK_OPTIONS.at(-1)?.value).toBe('multi_step_execution');
  });

  it('sorts active members by name, email or id and keeps a missing selection as fallback', () => {
    const members = [
      { id: 'member-b', status: 'active', name: 'Beta', email: 'beta@example.com' },
      { id: 'member-a', status: 'active', name: '', email: 'alpha@example.com' },
      { id: 'member-c', status: 'invited', name: 'Gamma', email: 'gamma@example.com' },
      { id: 'member-d', status: 'active', name: '', email: '' },
    ];
    const options = buildOrgRequestLogMemberOptions(members, 'member-missing');
    const labels = options.map(option => option.label);
    expect(options.map(option => option.value)).not.toContain('member-c');
    expect(labels).toContain('alpha@example.com');
    expect(labels).toContain('member-d');
    expect(labels).toEqual([...labels].sort((left, right) => left.localeCompare(right)));
    expect(options.at(-1)).toEqual({ value: 'member-missing', label: 'member-missing' });
    expect(
      buildOrgRequestLogMemberOptions(members, 'member-a').filter(
        option => option.value === 'member-a'
      )
    ).toHaveLength(1);
  });
});
