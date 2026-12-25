import * as z from 'zod';

export const PAGE_SIZE_OPTIONS = [10, 25, 50, 100] as const;
export type PageSize = (typeof PAGE_SIZE_OPTIONS)[number];

export const DEFAULT_PAGE_SIZE: PageSize = 25;
export const MAX_PAGE_SIZE = Math.max(...PAGE_SIZE_OPTIONS);
export const MAX_PAGE_NUMBER = 10_000;

export function isPageSize(value: unknown): value is PageSize {
  return PAGE_SIZE_OPTIONS.some(option => option === value);
}

export function parsePageNumber(value: string | null | undefined): number {
  if (value === null || value === undefined) return 1;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_PAGE_NUMBER) return 1;
  return parsed;
}

export function parsePageSize(value: string | null | undefined): PageSize {
  if (value === null || value === undefined) return DEFAULT_PAGE_SIZE;
  const parsed = Number(value);
  return isPageSize(parsed) ? parsed : DEFAULT_PAGE_SIZE;
}

export const PaginationMetadataSchema = z.object({
  page: z.number(),
  limit: z.number(),
  total: z.number(),
  totalPages: z.number(),
});

export type PaginationMetadata = z.infer<typeof PaginationMetadataSchema>;

export const getPaginationHelpers = (pagination: PaginationMetadata) => ({
  hasNext: pagination.page < pagination.totalPages,
  hasPrev: pagination.page > 1,
});
