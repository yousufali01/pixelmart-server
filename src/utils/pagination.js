/**
 * List pagination helpers (API_SPECIFICATION.md — Conventions).
 * `?page&limit` → { page, limit, skip } + meta { page, limit, total, totalPages }.
 */

export function getPagination(query = {}, { defaultLimit = 20, maxLimit = 50 } = {}) {
  const requested = Number.parseInt(query.limit, 10) || defaultLimit;
  const limit = Math.min(Math.max(1, requested), maxLimit);
  if (query.offset !== undefined && query.page === undefined) {
    const parsedOffset = Number.parseInt(query.offset, 10);
    const skip = Number.isNaN(parsedOffset) ? 0 : Math.max(0, parsedOffset);
    const page = Math.floor(skip / limit) + 1;
    return { page, limit, skip };
  }
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  return { page, limit, skip: (page - 1) * limit };
}

export function buildMeta(total, { page, limit }) {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  return {
    page,
    limit,
    total,
    totalPages,
    // Descriptive aliases (assignment naming); same values as page / limit / total.
    currentPage: page,
    pageSize: limit,
    totalResults: total,
    hasNextPage: page < totalPages,
    hasPrevPage: page > 1,
  };
}
