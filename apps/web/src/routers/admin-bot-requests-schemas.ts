import * as z from 'zod';
import { DEFAULT_PAGE_SIZE, PAGE_SIZE_OPTIONS } from '@kilocode/web-shared/types/pagination';

export const BOT_REQUESTS_DEFAULT_DAYS = 30;
export const BOT_REQUESTS_MIN_DAYS = 1;
export const BOT_REQUESTS_MAX_DAYS = 365;

export const BotRequestsDaysInputSchema = z.object({
  days: z
    .number()
    .int()
    .min(BOT_REQUESTS_MIN_DAYS)
    .max(BOT_REQUESTS_MAX_DAYS)
    .default(BOT_REQUESTS_DEFAULT_DAYS),
});

export function isPostgresSupportedOffset(value: string): boolean {
  const match = /([+-])(\d{2}):?(\d{2})?$/.exec(value);
  if (!match) return true;
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? '0');
  return hours < 15 || (hours === 15 && minutes <= 59);
}

export const BotRequestsCursorSchema = z.object({
  createdAt: z
    .string()
    .datetime({ offset: true })
    .refine(isPostgresSupportedOffset, 'Cursor timestamp offset must be within ±15:59'),
  id: z.string().uuid(),
});

export type BotRequestsCursor = z.infer<typeof BotRequestsCursorSchema>;

export const BotRequestsPaginationInputSchema = z.object({
  cursor: BotRequestsCursorSchema.optional(),
  limit: z.union(PAGE_SIZE_OPTIONS.map(size => z.literal(size))).default(DEFAULT_PAGE_SIZE),
});
