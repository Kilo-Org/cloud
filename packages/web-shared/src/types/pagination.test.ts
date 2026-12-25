import { describe, expect, it } from '@jest/globals';
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_NUMBER,
  MAX_PAGE_SIZE,
  PAGE_SIZE_OPTIONS,
  PaginationMetadataSchema,
  isPageSize,
  parsePageNumber,
  parsePageSize,
} from './pagination';

describe('pagination constants and validation', () => {
  it('derives the maximum page size from the selector options', () => {
    expect(MAX_PAGE_SIZE).toBe(Math.max(...PAGE_SIZE_OPTIONS));
    expect(MAX_PAGE_SIZE).toBe(100);
    expect(DEFAULT_PAGE_SIZE).toBe(25);
  });

  it.each([10, 25, 50, 100])('recognizes %i as a supported page size', size => {
    expect(isPageSize(size)).toBe(true);
  });

  it.each([0, -10, 15, 101, 25.5, '25', null, undefined])('rejects %p as a page size', value => {
    expect(isPageSize(value)).toBe(false);
  });

  it.each([
    [null, 1],
    [undefined, 1],
    ['', 1],
    ['0', 1],
    ['-5', 1],
    ['abc', 1],
    ['1.5', 1],
    [String(MAX_PAGE_NUMBER + 1), 1],
    ['1', 1],
    ['42', 42],
    [String(MAX_PAGE_NUMBER), MAX_PAGE_NUMBER],
  ])('parses page %p as %i', (raw, expected) => {
    expect(parsePageNumber(raw)).toBe(expected);
  });

  it.each([
    [null, DEFAULT_PAGE_SIZE],
    [undefined, DEFAULT_PAGE_SIZE],
    ['', DEFAULT_PAGE_SIZE],
    ['0', DEFAULT_PAGE_SIZE],
    ['-10', DEFAULT_PAGE_SIZE],
    ['abc', DEFAULT_PAGE_SIZE],
    ['15', DEFAULT_PAGE_SIZE],
    ['1000', DEFAULT_PAGE_SIZE],
    ['10', 10],
    ['25', 25],
    ['50', 50],
    ['100', 100],
  ])('parses page size %p as %i', (raw, expected) => {
    expect(parsePageSize(raw)).toBe(expected);
  });

  it('validates pagination metadata with the shared schema', () => {
    expect(
      PaginationMetadataSchema.parse({ page: 2, limit: 25, total: 60, totalPages: 3 })
    ).toEqual({ page: 2, limit: 25, total: 60, totalPages: 3 });
    expect(() => PaginationMetadataSchema.parse({ page: 1, limit: 25, total: 10 })).toThrow();
  });
});
