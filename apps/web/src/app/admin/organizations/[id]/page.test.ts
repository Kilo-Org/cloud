import { beforeEach, describe, expect, it } from '@jest/globals';
import { isValidElement } from 'react';
import OrganizationDetailPage from './page';
import { requireAdminPage, AdminStepUpGate } from '@/lib/admin/require-admin-page';

const mockSelect = jest.fn();
const mockFrom = jest.fn();
const mockWhere = jest.fn();
const mockLimit = jest.fn();

jest.mock('@/app/admin/components/OrganizationAdmin/OrganizationAdminDashboard', () => ({
  OrganizationAdminDashboard: jest.fn(() => null),
}));
jest.mock('@/lib/admin/require-admin-page', () => ({
  requireAdminPage: jest.fn(),
  AdminStepUpGate: jest.fn(() => null),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: (...args: unknown[]) => mockSelect(...args) },
}));
jest.mock('@kilocode/db/schema', () => ({
  organizations: {
    id: 'organizations.id',
    plan: 'organizations.plan',
    deleted_at: 'organizations.deleted_at',
  },
}));
jest.mock('drizzle-orm', () => ({
  and: jest.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: jest.fn((left: unknown, right: unknown) => ({ op: 'eq', left, right })),
  isNull: jest.fn((value: unknown) => ({ op: 'isNull', value })),
}));
jest.mock('@kilocode/app-shared/organizations', () => ({
  canonicalOrganizationIdSchema: {
    safeParse: (value: string) => {
      const normalized =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
      return normalized
        ? { success: true as const, data: value.toLowerCase() }
        : { success: false as const };
    },
  },
}));

const VALID_ID = '00000000-0000-4000-8000-00000000000a';

function getDashboardProps(result: unknown) {
  expect(isValidElement(result)).toBe(true);
  return (result as { props: { organizationId: string; initialPlan?: string } }).props;
}

function configureDb(rows: Array<{ plan: string }>) {
  mockSelect.mockReturnValue({ from: mockFrom });
  mockFrom.mockReturnValue({ where: mockWhere });
  mockWhere.mockReturnValue({ limit: mockLimit });
  mockLimit.mockResolvedValue(rows);
}

describe('OrganizationDetailPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    configureDb([{ plan: 'enterprise' }]);
    jest
      .mocked(requireAdminPage)
      .mockResolvedValue({ user: { id: 'admin' }, stepUp: undefined } as never);
  });

  it('does not query the database when admin authentication is required', async () => {
    jest
      .mocked(requireAdminPage)
      .mockResolvedValue({ user: null, stepUp: { required: true } } as never);

    const result = await OrganizationDetailPage({ params: Promise.resolve({ id: VALID_ID }) });

    expect(result.type).toBe(AdminStepUpGate);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it('skips the plan lookup for invalid organization ids', async () => {
    const result = await OrganizationDetailPage({ params: Promise.resolve({ id: 'not-a-uuid' }) });

    expect(mockSelect).not.toHaveBeenCalled();
    expect(getDashboardProps(result)).toEqual({
      organizationId: 'not-a-uuid',
      initialPlan: undefined,
    });
  });

  it('canonicalizes the id for lookup while passing the raw id to the dashboard', async () => {
    const rawId = VALID_ID.toUpperCase();
    expect(rawId).not.toBe(VALID_ID);

    const result = await OrganizationDetailPage({
      params: Promise.resolve({ id: rawId }),
    });

    expect(mockSelect).toHaveBeenCalledWith({ plan: 'organizations.plan' });
    expect(mockWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        {
          op: 'eq',
          left: 'organizations.id',
          right: VALID_ID,
        },
        { op: 'isNull', value: 'organizations.deleted_at' },
      ],
    });
    expect(mockLimit).toHaveBeenCalledWith(1);
    expect(getDashboardProps(result)).toEqual({
      organizationId: rawId,
      initialPlan: 'enterprise',
    });
  });

  it('passes undefined initialPlan when the organization is missing or deleted', async () => {
    configureDb([]);

    const result = await OrganizationDetailPage({ params: Promise.resolve({ id: VALID_ID }) });

    expect(getDashboardProps(result)).toEqual({
      organizationId: VALID_ID,
      initialPlan: undefined,
    });
  });
});
