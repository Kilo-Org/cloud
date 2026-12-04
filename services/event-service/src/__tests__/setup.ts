import { vi } from 'vitest';

export const selectAccountRows = vi.fn<
  () => Promise<
    { api_token_pepper: string | null; blocked_at: Date | null; blocked_reason: string | null }[]
  >
>(async () => [{ api_token_pepper: null, blocked_at: null, blocked_reason: null }]);

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(() => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: selectAccountRows,
        }),
      }),
    }),
  })),
}));
