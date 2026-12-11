import { expect, it } from 'vitest';
import { FIRST_PAGE, PAGE_SIZES, pageRange } from '../../shared/pagination';

it('defaults to ten entries and accepts the same sizes throughout the app', () => {
  expect(pageRange(105)).toEqual({ ...FIRST_PAGE, pages: 11, start: 0, end: 10 });
  for (const pageSize of PAGE_SIZES) {
    expect(pageRange(106, { page: 1, pageSize })).toMatchObject({
      page: 1, pageSize, start: pageSize, end: Math.min(106, 2 * pageSize),
    });
  }
});

it('clips the last page and keeps a valid range for empty or invalid requests', () => {
  expect(pageRange(52, { page: 10, pageSize: 20 })).toEqual({ page: 2, pageSize: 20, pages: 3, start: 40, end: 52 });
  expect(pageRange(0, { page: -1, pageSize: 100 })).toEqual({ page: 0, pageSize: 100, pages: 1, start: 0, end: 0 });
  expect(pageRange(52, { page: NaN, pageSize: 40 as 10 })).toEqual({ ...FIRST_PAGE, pages: 6, start: 0, end: 10 });
});
