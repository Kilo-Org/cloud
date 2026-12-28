import * as z from 'zod';
import {
  ORGANIZATION_ROLES,
  ORGANIZATION_ROLE_LABELS,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';

export const SUB_ORGANIZATION_PEOPLE_STATUSES = ['accepted', 'pending'] as const;
export const SUB_ORGANIZATION_PEOPLE_ASSIGNMENTS = ['assigned', 'unassigned'] as const;
export const SUB_ORGANIZATION_PEOPLE_SORT_BYS = [
  'identity',
  'parentRole',
  'membershipCount',
] as const;
export const SUB_ORGANIZATION_PEOPLE_SORT_DIRECTIONS = ['asc', 'desc'] as const;

export const SUB_ORGANIZATION_PEOPLE_FILTER_KEYS = [
  'search',
  'subOrganization',
  'role',
  'status',
  'assignment',
] as const;

export const SUB_ORGANIZATION_PEOPLE_DEFAULT_SORT_BY = 'identity' as const;
export const SUB_ORGANIZATION_PEOPLE_DEFAULT_SORT_DIRECTION = 'asc' as const;
export const SUB_ORGANIZATION_PEOPLE_DEFAULT_PAGE = 1;
export const SUB_ORGANIZATION_PEOPLE_PAGE_SIZE_MIN = 10;
export const SUB_ORGANIZATION_PEOPLE_PAGE_SIZE_MAX = 50;
export const SUB_ORGANIZATION_PEOPLE_DEFAULT_PAGE_SIZE = 25;

export type SubOrganizationPeopleStatus = (typeof SUB_ORGANIZATION_PEOPLE_STATUSES)[number];
export type SubOrganizationPeopleAssignment = (typeof SUB_ORGANIZATION_PEOPLE_ASSIGNMENTS)[number];
export type SubOrganizationPeopleSortBy = (typeof SUB_ORGANIZATION_PEOPLE_SORT_BYS)[number];
export type SubOrganizationPeopleSortDirection =
  (typeof SUB_ORGANIZATION_PEOPLE_SORT_DIRECTIONS)[number];
export type SubOrganizationPeopleFilterKey = (typeof SUB_ORGANIZATION_PEOPLE_FILTER_KEYS)[number];

export type SubOrganizationPeopleSortValue =
  `${SubOrganizationPeopleSortBy}:${SubOrganizationPeopleSortDirection}`;

export const SubOrganizationPeopleStatusSchema = z.enum(SUB_ORGANIZATION_PEOPLE_STATUSES);
export const SubOrganizationPeopleAssignmentSchema = z.enum(SUB_ORGANIZATION_PEOPLE_ASSIGNMENTS);
export const SubOrganizationPeopleSortBySchema = z.enum(SUB_ORGANIZATION_PEOPLE_SORT_BYS);
export const SubOrganizationPeopleSortDirectionSchema = z.enum(
  SUB_ORGANIZATION_PEOPLE_SORT_DIRECTIONS
);
export const SubOrganizationPeopleRoleSchema = z.enum(ORGANIZATION_ROLES);

export const SubOrganizationPeopleInputSchema = z.object({
  search: z.string().trim().max(200).default(''),
  subOrganizationId: z.uuid().optional(),
  role: SubOrganizationPeopleRoleSchema.optional(),
  status: SubOrganizationPeopleStatusSchema.optional(),
  assignment: SubOrganizationPeopleAssignmentSchema.optional(),
  sortBy: SubOrganizationPeopleSortBySchema.default(SUB_ORGANIZATION_PEOPLE_DEFAULT_SORT_BY),
  sortDirection: SubOrganizationPeopleSortDirectionSchema.default(
    SUB_ORGANIZATION_PEOPLE_DEFAULT_SORT_DIRECTION
  ),
  page: z.number().int().positive().default(SUB_ORGANIZATION_PEOPLE_DEFAULT_PAGE),
  pageSize: z
    .number()
    .int()
    .min(SUB_ORGANIZATION_PEOPLE_PAGE_SIZE_MIN)
    .max(SUB_ORGANIZATION_PEOPLE_PAGE_SIZE_MAX)
    .default(SUB_ORGANIZATION_PEOPLE_DEFAULT_PAGE_SIZE),
});

export type SubOrganizationPeopleFilters = z.input<typeof SubOrganizationPeopleInputSchema>;

export const SUB_ORGANIZATION_PEOPLE_STATUS_LABELS = {
  accepted: 'Accepted',
  pending: 'Pending invitation',
} as const satisfies Record<SubOrganizationPeopleStatus, string>;

export const SUB_ORGANIZATION_PEOPLE_ASSIGNMENT_LABELS = {
  assigned: 'Has sub-organization',
  unassigned: 'No sub-organization',
} as const satisfies Record<SubOrganizationPeopleAssignment, string>;

export const SUB_ORGANIZATION_PEOPLE_ROLE_OPTIONS: ReadonlyArray<{
  value: OrganizationRole;
  label: string;
}> = ORGANIZATION_ROLES.map(role => ({
  value: role,
  label: ORGANIZATION_ROLE_LABELS[role],
}));

export const SUB_ORGANIZATION_PEOPLE_STATUS_OPTIONS: ReadonlyArray<{
  value: SubOrganizationPeopleStatus;
  label: string;
}> = SUB_ORGANIZATION_PEOPLE_STATUSES.map(status => ({
  value: status,
  label: SUB_ORGANIZATION_PEOPLE_STATUS_LABELS[status],
}));

export const SUB_ORGANIZATION_PEOPLE_ASSIGNMENT_OPTIONS: ReadonlyArray<{
  value: SubOrganizationPeopleAssignment;
  label: string;
}> = SUB_ORGANIZATION_PEOPLE_ASSIGNMENTS.map(assignment => ({
  value: assignment,
  label: SUB_ORGANIZATION_PEOPLE_ASSIGNMENT_LABELS[assignment],
}));

export const SUB_ORGANIZATION_PEOPLE_SORT_OPTIONS = [
  { value: 'identity:asc', label: 'Identity, A-Z' },
  { value: 'identity:desc', label: 'Identity, Z-A' },
  { value: 'parentRole:asc', label: 'Parent role' },
  { value: 'parentRole:desc', label: 'Parent role, Z-A' },
  { value: 'membershipCount:desc', label: 'Most memberships' },
  { value: 'membershipCount:asc', label: 'Fewest memberships' },
] as const satisfies ReadonlyArray<{ value: SubOrganizationPeopleSortValue; label: string }>;

function parseEnum<T extends string>(schema: z.ZodType<T>, value: string | null): T | undefined {
  if (!value) return undefined;
  const result = schema.safeParse(value);
  return result.success ? result.data : undefined;
}

function optionLabel(
  options: ReadonlyArray<{ value: string; label: string }>,
  value: string
): string {
  return options.find(option => option.value === value)?.label ?? value.replaceAll('_', ' ');
}

export function subOrganizationPeopleFilterLabel(
  key: SubOrganizationPeopleFilterKey,
  value: string
): string {
  switch (key) {
    case 'role':
      return optionLabel(SUB_ORGANIZATION_PEOPLE_ROLE_OPTIONS, value);
    case 'status':
      return optionLabel(SUB_ORGANIZATION_PEOPLE_STATUS_OPTIONS, value);
    case 'assignment':
      return optionLabel(SUB_ORGANIZATION_PEOPLE_ASSIGNMENT_OPTIONS, value);
    default:
      return value.replaceAll('_', ' ');
  }
}

export function parseSubOrganizationPeopleSearchParams(
  searchParams: URLSearchParams
): SubOrganizationPeopleFilters {
  const page = Number(searchParams.get('page'));
  const subOrganizationId = parseEnum(z.uuid(), searchParams.get('subOrganization'));
  return {
    search: searchParams.get('search') || undefined,
    subOrganizationId,
    role: parseEnum(SubOrganizationPeopleRoleSchema, searchParams.get('role')),
    status: parseEnum(SubOrganizationPeopleStatusSchema, searchParams.get('status')),
    assignment: parseEnum(SubOrganizationPeopleAssignmentSchema, searchParams.get('assignment')),
    sortBy:
      parseEnum(SubOrganizationPeopleSortBySchema, searchParams.get('sort')) ??
      SUB_ORGANIZATION_PEOPLE_DEFAULT_SORT_BY,
    sortDirection:
      parseEnum(SubOrganizationPeopleSortDirectionSchema, searchParams.get('direction')) ??
      SUB_ORGANIZATION_PEOPLE_DEFAULT_SORT_DIRECTION,
    page: Number.isInteger(page) && page > 0 ? page : SUB_ORGANIZATION_PEOPLE_DEFAULT_PAGE,
  };
}
