import { ORGANIZATION_ROLES, ORGANIZATION_ROLE_LABELS } from '@kilocode/app-shared/organizations';

import {
  parseSubOrganizationPeopleSearchParams,
  SUB_ORGANIZATION_PEOPLE_ASSIGNMENT_OPTIONS,
  SUB_ORGANIZATION_PEOPLE_ASSIGNMENTS,
  SUB_ORGANIZATION_PEOPLE_DEFAULT_SORT_BY,
  SUB_ORGANIZATION_PEOPLE_DEFAULT_SORT_DIRECTION,
  SUB_ORGANIZATION_PEOPLE_ROLE_OPTIONS,
  SUB_ORGANIZATION_PEOPLE_SORT_BYS,
  SUB_ORGANIZATION_PEOPLE_SORT_DIRECTIONS,
  SUB_ORGANIZATION_PEOPLE_SORT_OPTIONS,
  SUB_ORGANIZATION_PEOPLE_STATUS_OPTIONS,
  SUB_ORGANIZATION_PEOPLE_STATUSES,
  SubOrganizationPeopleInputSchema,
} from './people-filters';

describe('parseSubOrganizationPeopleSearchParams', () => {
  it('defaults empty search params to the canonical default sort, direction, and page', () => {
    const parsed = parseSubOrganizationPeopleSearchParams(new URLSearchParams());

    expect(SUB_ORGANIZATION_PEOPLE_DEFAULT_SORT_BY).toBe('identity');
    expect(SUB_ORGANIZATION_PEOPLE_DEFAULT_SORT_DIRECTION).toBe('asc');
    expect(parsed).toEqual({
      search: undefined,
      subOrganizationId: undefined,
      role: undefined,
      status: undefined,
      assignment: undefined,
      sortBy: 'identity',
      sortDirection: 'asc',
      page: 1,
    });
  });

  it('parses accepted URL query parameters including parentRole:desc', () => {
    const parsed = parseSubOrganizationPeopleSearchParams(
      new URLSearchParams({
        search: 'ada',
        subOrganization: '00000000-0000-4000-8000-000000000001',
        role: 'billing_manager',
        status: 'pending',
        assignment: 'unassigned',
        sort: 'parentRole',
        direction: 'desc',
        page: '3',
      })
    );

    expect(parsed).toEqual({
      search: 'ada',
      subOrganizationId: '00000000-0000-4000-8000-000000000001',
      role: 'billing_manager',
      status: 'pending',
      assignment: 'unassigned',
      sortBy: 'parentRole',
      sortDirection: 'desc',
      page: 3,
    });
  });

  it.each([
    ['role', 'superadmin'],
    ['status', 'expired'],
    ['assignment', 'assigned-elsewhere'],
    ['sort', 'email'],
    ['direction', 'sideways'],
  ])('ignores an invalid %s URL value', (key, value) => {
    const parsed = parseSubOrganizationPeopleSearchParams(new URLSearchParams({ [key]: value }));

    expect(parsed.role).toBeUndefined();
    expect(parsed.status).toBeUndefined();
    expect(parsed.assignment).toBeUndefined();
    expect(parsed.sortBy).toBe(SUB_ORGANIZATION_PEOPLE_DEFAULT_SORT_BY);
    expect(parsed.sortDirection).toBe(SUB_ORGANIZATION_PEOPLE_DEFAULT_SORT_DIRECTION);
  });

  it.each(['0', '-1', '1.5', 'not-a-number', ''])(
    'normalizes invalid page %s to the first page',
    page => {
      const parsed = parseSubOrganizationPeopleSearchParams(new URLSearchParams({ page }));

      expect(parsed.page).toBe(1);
    }
  );

  it.each(['00000000-0000-4000-8000-000000000001', 'ffffffff-ffff-4fff-bfff-ffffffffffff'])(
    'accepts canonical UUID subOrganization %s',
    subOrganization => {
      const parsed = parseSubOrganizationPeopleSearchParams(
        new URLSearchParams({ subOrganization })
      );

      expect(parsed.subOrganizationId).toBe(subOrganization);
    }
  );

  it.each([
    '001',
    'not-a-uuid',
    '00000000-0000-4000-8000-00000000000z',
    '00000000-0000-0000-0000-0000000000-1',
    '00000000000040008000000000000001',
  ])('drops non-canonical subOrganization UUID %s', subOrganization => {
    const parsed = parseSubOrganizationPeopleSearchParams(new URLSearchParams({ subOrganization }));

    expect(parsed.subOrganizationId).toBeUndefined();
  });
});

describe('sub-organization people filter options', () => {
  it('derives role options from the canonical organization roles', () => {
    expect(SUB_ORGANIZATION_PEOPLE_ROLE_OPTIONS).toEqual(
      ORGANIZATION_ROLES.map(role => ({
        value: role,
        label: ORGANIZATION_ROLE_LABELS[role],
      }))
    );
  });

  it('covers every status and assignment accepted by the input schema', () => {
    expect(SUB_ORGANIZATION_PEOPLE_STATUS_OPTIONS.map(option => option.value)).toEqual(
      SUB_ORGANIZATION_PEOPLE_STATUSES
    );
    expect(SUB_ORGANIZATION_PEOPLE_ASSIGNMENT_OPTIONS.map(option => option.value)).toEqual(
      SUB_ORGANIZATION_PEOPLE_ASSIGNMENTS
    );
  });

  it('offers a sort option for every sortBy and sortDirection combination', () => {
    const expected = SUB_ORGANIZATION_PEOPLE_SORT_BYS.flatMap(sortBy =>
      SUB_ORGANIZATION_PEOPLE_SORT_DIRECTIONS.map(direction => `${sortBy}:${direction}`)
    );

    expect(SUB_ORGANIZATION_PEOPLE_SORT_OPTIONS.map(option => option.value).sort()).toEqual(
      expected.sort()
    );
    expect(SUB_ORGANIZATION_PEOPLE_SORT_OPTIONS.map(option => option.value)).toContain(
      'parentRole:desc'
    );
  });

  it('accepts each offered sort option through the input schema', () => {
    for (const option of SUB_ORGANIZATION_PEOPLE_SORT_OPTIONS) {
      const [sortBy, sortDirection] = option.value.split(':');
      const parsed = SubOrganizationPeopleInputSchema.parse({ sortBy, sortDirection });
      expect(`${parsed.sortBy}:${parsed.sortDirection}`).toBe(option.value);
    }
  });
});
