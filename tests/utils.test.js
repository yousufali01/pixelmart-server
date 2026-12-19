import { describe, it, expect } from 'vitest';
import { ApiError } from '../src/utils/ApiError.js';
import { asyncHandler } from '../src/utils/asyncHandler.js';
import { getPagination, buildMeta } from '../src/utils/pagination.js';
import { ok, created } from '../src/utils/response.js';

describe('ApiError', () => {
  it('carries status codes and static factories', () => {
    expect(ApiError.badRequest().statusCode).toBe(400);
    expect(ApiError.unauthorized().statusCode).toBe(401);
    expect(ApiError.forbidden().statusCode).toBe(403);
    expect(ApiError.notFound().statusCode).toBe(404);
    expect(ApiError.conflict().statusCode).toBe(409);

    const withDetails = ApiError.badRequest('Validation failed', [{ path: 'email' }]);
    expect(withDetails.errors).toHaveLength(1);
    expect(withDetails.isOperational).toBe(true);
    expect(withDetails).toBeInstanceOf(Error);
  });
});

describe('asyncHandler', () => {
  it('forwards rejected promises to next()', async () => {
    const failure = new Error('boom');
    let captured;
    const handler = asyncHandler(async () => {
      throw failure;
    });
    await handler({}, {}, (err) => {
      captured = err;
    });
    expect(captured).toBe(failure);
  });

  it('passes through successful handlers', async () => {
    let called = false;
    const handler = asyncHandler(async (_req, res) => {
      res.done = true;
    });
    await handler({}, {}, () => {
      called = true;
    });
    expect(called).toBe(false);
  });
});

describe('pagination', () => {
  it('defaults, clamps and computes skip', () => {
    expect(getPagination({})).toEqual({ page: 1, limit: 20, skip: 0 });
    expect(getPagination({ page: '3', limit: '10' })).toEqual({ page: 3, limit: 10, skip: 20 });
    expect(getPagination({ limit: '999' }).limit).toBe(50); // capped at 50
    expect(getPagination({ page: '-2' }).page).toBe(1);
    expect(getPagination({ page: 'abc' }).page).toBe(1);
    expect(getPagination({ limit: '0' }).limit).toBe(20);
  });

  it('builds meta with ceil-ed totalPages', () => {
    expect(buildMeta(45, { page: 1, limit: 20 })).toEqual({
      page: 1,
      limit: 20,
      total: 45,
      totalPages: 3,
      currentPage: 1,
      pageSize: 20,
      totalResults: 45,
      hasNextPage: true,
      hasPrevPage: false,
    });
    expect(buildMeta(45, { page: 3, limit: 20 })).toMatchObject({ hasNextPage: false, hasPrevPage: true });
    expect(buildMeta(0, { page: 1, limit: 20 }).totalPages).toBe(1);
  });
});

describe('response envelope', () => {
  function mockRes() {
    const res = { statusCode: 200, body: null };
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (body) => {
      res.body = body;
      return res;
    };
    return res;
  }

  it('ok() wraps data (and meta when given)', () => {
    const res = mockRes();
    ok(res, { id: 1 }, { total: 1 });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, data: { id: 1 }, meta: { total: 1 } });
  });

  it('created() responds 201 without meta when omitted', () => {
    const res = mockRes();
    created(res, { id: 2 });
    expect(res.statusCode).toBe(201);
    expect(res.body).toEqual({ success: true, data: { id: 2 } });
  });
});
