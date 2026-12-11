export const PAGE_SIZES = [10, 20, 30, 50, 100] as const;

export interface PageRequest {
  page: number;
  pageSize: (typeof PAGE_SIZES)[number];
}

export interface PageResult<T> extends PageRequest {
  total: number;
  entries: T[];
}

export const FIRST_PAGE: PageRequest = { page: 0, pageSize: PAGE_SIZES[0] };

export function pageRange(total: number, request: Partial<PageRequest> = FIRST_PAGE) {
  const pageSize = PAGE_SIZES.find((size) => size === request.pageSize) ?? FIRST_PAGE.pageSize;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const requested = request.page ?? 0;
  const page = Number.isSafeInteger(requested) ? Math.max(0, Math.min(requested, pages - 1)) : 0;
  const start = page * pageSize;
  return { page, pageSize, pages, start, end: Math.min(total, start + pageSize) };
}
