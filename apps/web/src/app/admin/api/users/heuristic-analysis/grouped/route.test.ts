import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { insertUsageWithOverrides } from '@kilocode/web-shared/tests/helpers/microdollar-usage.helper';
import type { GroupedDataResponse } from '../types';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

async function getGrouped(userId: string): Promise<GroupedDataResponse> {
  const response = await GET(
    new NextRequest(
      `http://localhost:3000/admin/api/users/heuristic-analysis/grouped?userId=${encodeURIComponent(userId)}&groupBy=day,model&since=all`
    )
  );
  expect(response.status).toBe(200);
  return (await response.json()) as GroupedDataResponse;
}

describe('GET /admin/api/users/heuristic-analysis/grouped', () => {
  beforeEach(async () => {
    const admin = await insertTestUser({ is_admin: true });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
  });

  it('returns every group when under the cap', async () => {
    const user = await insertTestUser();
    for (const model of ['model-a', 'model-b']) {
      await insertUsageWithOverrides({ kilo_user_id: user.id, model });
    }

    const body = await getGrouped(user.id);

    expect(body.truncated).toBe(false);
    expect(body.data.map(group => group.groups.model)).toEqual(['model-a', 'model-b']);
  });

  it('caps the groups at 500 and reports truncation', async () => {
    const user = await insertTestUser();
    for (let i = 0; i < 501; i++) {
      await insertUsageWithOverrides({
        kilo_user_id: user.id,
        model: `model-${String(i).padStart(3, '0')}`,
      });
    }

    const body = await getGrouped(user.id);

    expect(body.truncated).toBe(true);
    expect(body.data).toHaveLength(500);
    expect(body.data.at(-1)?.groups.model).toBe('model-499');
  });
});
