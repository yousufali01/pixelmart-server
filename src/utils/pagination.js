/**
 * List pagination helpers (API_SPECIFICATION.md — Conventions).
 * `?page&limit` → { page, limit, skip } + meta { page, limit, total, totalPages }.
 */

export function getPagination(query = {}, { defaultLimit = 20, maxLimit = 50 } = {}) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const requested = Number.parseInt(query.limit, 10) || defaultLimit;
  const limit = Math.min(Math.max(1, requested), maxLimit);
  return { page, limit, skip: (page - 1) * limit };
}

export function buildMeta(total, { page, limit }) {
  return { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) };
}
