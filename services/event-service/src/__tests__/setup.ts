import { vi, type Mock } from 'vitest';

type SelectAccountRows = () => Promise<
  {
    api_token_pepper: string | null;
    blocked_at: Date | null;
    blocked_reason: string | null;
    device_session_active?: boolean;
  }[]
>;
const accountRowsKey = Symbol.for('event-service.test.selectAccountRows');
type TestGlobal = typeof globalThis & { [accountRowsKey]?: Mock<SelectAccountRows> };

// Retained Worker modules and later Vitest files must configure the same lookup mock.
export const selectAccountRows = ((globalThis as TestGlobal)[accountRowsKey] ??=
  vi.fn<SelectAccountRows>(async () => [
    { api_token_pepper: null, blocked_at: null, blocked_reason: null, device_session_active: true },
  ]));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(() => ({
    select: () => ({
      from: () => ({
        where: () => ({ limit: selectAccountRows }),
      }),
    }),
  })),
}));
