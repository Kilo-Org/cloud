import {
  BOT_REQUESTS_DEFAULT_DAYS,
  BOT_REQUESTS_MAX_DAYS,
  BOT_REQUESTS_MIN_DAYS,
  BotRequestsCursorSchema,
  BotRequestsDaysInputSchema,
  BotRequestsPaginationInputSchema,
} from './admin-bot-requests-schemas';
import { DEFAULT_PAGE_SIZE, PAGE_SIZE_OPTIONS } from '@kilocode/web-shared/types/pagination';

describe('admin bot requests schemas', () => {
  test('days input defaults to the canonical lookback window', () => {
    const parsed = BotRequestsDaysInputSchema.parse({});
    expect(BOT_REQUESTS_DEFAULT_DAYS).toBe(30);
    expect(parsed.days).toBe(BOT_REQUESTS_DEFAULT_DAYS);
  });

  test('days input enforces the canonical bounds', () => {
    expect(BOT_REQUESTS_MIN_DAYS).toBe(1);
    expect(BOT_REQUESTS_MAX_DAYS).toBe(365);
    expect(BotRequestsDaysInputSchema.safeParse({ days: 0 }).success).toBe(false);
    expect(BotRequestsDaysInputSchema.safeParse({ days: BOT_REQUESTS_MAX_DAYS + 1 }).success).toBe(
      false
    );
    expect(BotRequestsDaysInputSchema.safeParse({ days: BOT_REQUESTS_MIN_DAYS }).success).toBe(
      true
    );
  });

  test('pagination input accepts every shared page size and defaults from shared pagination', () => {
    const parsed = BotRequestsPaginationInputSchema.parse({});
    expect(parsed.limit).toBe(DEFAULT_PAGE_SIZE);
    for (const size of PAGE_SIZE_OPTIONS) {
      expect(BotRequestsPaginationInputSchema.parse({ limit: size }).limit).toBe(size);
    }
    expect(PAGE_SIZE_OPTIONS).not.toContain(DEFAULT_PAGE_SIZE + 1);
    expect(
      BotRequestsPaginationInputSchema.safeParse({ limit: DEFAULT_PAGE_SIZE + 1 }).success
    ).toBe(false);
  });

  test('cursor schema validates timestamps and ids', () => {
    const valid = BotRequestsCursorSchema.parse({
      createdAt: '2026-01-01T00:00:00.000Z',
      id: '00000000-0000-4000-8000-000000000001',
    });
    expect(valid.id).toBe('00000000-0000-4000-8000-000000000001');
    expect(
      BotRequestsCursorSchema.safeParse({
        createdAt: '2026-01-01T00:00:00.000+16:00',
        id: '00000000-0000-4000-8000-000000000001',
      }).success
    ).toBe(false);
  });
});
