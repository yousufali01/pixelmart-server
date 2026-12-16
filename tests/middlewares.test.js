import { describe, it, expect } from 'vitest';
import { ZodError, z } from 'zod';
import { errorHandler } from '../src/middlewares/errorHandler.js';
import { notFound } from '../src/middlewares/notFound.js';
import { ApiError } from '../src/utils/ApiError.js';

function mockRes() {
  const res = { statusCode: 200, body: null, headersSent: false };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    res.headersSent = true;
    return res;
  };
  return res;
}

const req = { method: 'GET', originalUrl: '/test', id: 'req-1' };
const next = () => {};

describe('notFound middleware', () => {
  it('passes a 404 ApiError to next()', () => {
    let error;
    notFound({ method: 'GET', originalUrl: '/nope' }, {}, (err) => {
      error = err;
    });
    expect(error).toBeInstanceOf(ApiError);
    expect(error.statusCode).toBe(404);
    expect(error.message).toContain('/nope');
  });
});

describe('errorHandler', () => {
  it('renders ApiError as the uniform failure envelope', () => {
    const res = mockRes();
    errorHandler(ApiError.badRequest('Validation failed', [{ path: 'email' }]), req, res, next);
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      success: false,
      message: 'Validation failed',
      errors: [{ path: 'email' }],
    });
  });

  it('maps ZodError to 400 with field-level details', () => {
    const res = mockRes();
    const result = z.object({ email: z.email() }).safeParse({ email: 'not-an-email' });
    expect(result.success).toBe(false);
    errorHandler(result.error, req, res, next);
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe('Validation failed');
    expect(res.body.errors[0].path).toBe('email');
    expect(res.body.errors[0].message).toBeTruthy();
  });

  it('maps Mongoose CastError to 400', () => {
    const res = mockRes();
    errorHandler({ name: 'CastError', path: 'buyerId', message: 'bad id' }, req, res, next);
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toContain('buyerId');
  });

  it('maps MongoDB duplicate key (11000) to 409', () => {
    const res = mockRes();
    errorHandler({ code: 11000, keyValue: { email: 'a@b.co' } }, req, res, next);
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toContain('email');
  });

  it('maps body-parser failures (malformed JSON / too large)', () => {
    const res1 = mockRes();
    errorHandler({ type: 'entity.parse.failed' }, req, res1, next);
    expect(res1.statusCode).toBe(400);
    expect(res1.body.message).toContain('Malformed JSON');

    const res2 = mockRes();
    errorHandler({ type: 'entity.too.large' }, req, res2, next);
    expect(res2.statusCode).toBe(413);
  });

  it('never leaks internals for unknown errors', () => {
    const res = mockRes();
    errorHandler(new Error('secret mongodb+srv://user:pass@host leaked'), req, res, next);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ success: false, message: 'Internal server error' });
    expect(JSON.stringify(res.body)).not.toContain('secret');
    expect(JSON.stringify(res.body)).not.toContain('stack');
  });

  it('delegates when headers were already sent', () => {
    const res = mockRes();
    res.headersSent = true;
    let delegated;
    errorHandler(new Error('late'), req, res, (err) => {
      delegated = err;
    });
    expect(delegated).toBeInstanceOf(Error);
    expect(res.body).toBeNull();
  });
});
