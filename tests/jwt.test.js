import { describe, it, expect } from 'vitest';
import jwt from 'jsonwebtoken';
import { signAccessToken, verifyAccessToken } from '../src/auth/jwt.js';
import { env } from '../src/config/env.js';

/** Assert fn throws an ApiError-shaped error with the given status/message. */
function expectApiError(fn, { statusCode, message }) {
  let caught;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, 'expected the call to throw').toBeDefined();
  expect(caught.statusCode).toBe(statusCode);
  if (message) expect(caught.message).toBe(message);
}

/**
 * Access-token unit tests — expiry, tampering, wrong key/claims all must fail
 * as ApiError 401 (never a raw jsonwebtoken error).
 */
describe('auth/jwt', () => {
  it('round-trips sub/role/status with issuer and audience', () => {
    const token = signAccessToken({ sub: 'user-1', role: 'seller', status: 'active' });
    const payload = verifyAccessToken(token);
    expect(payload.sub).toBe('user-1');
    expect(payload.role).toBe('seller');
    expect(payload.status).toBe('active');
    expect(payload.iss).toBe('pixelmart');
    expect(payload.aud).toBe('pixelmart-api');
  });

  it('defaults role to buyer and honours a custom expiresIn', () => {
    const token = signAccessToken({ sub: 'user-2' }, { expiresIn: '7d' });
    const payload = verifyAccessToken(token);
    expect(payload.role).toBe('buyer');
    expect(payload.exp - payload.iat).toBeGreaterThan(6 * 24 * 60 * 60);
  });

  it('rejects an expired token with 401 "Access token expired"', () => {
    const token = signAccessToken({ sub: 'user-3' }, { expiresIn: '-10s' });
    expectApiError(() => verifyAccessToken(token), { statusCode: 401, message: 'Access token expired' });
  });

  it('rejects a tampered token with 401', () => {
    const token = signAccessToken({ sub: 'user-4', role: 'admin' });
    const tampered = `${token.slice(0, -3)}abc`;
    expectApiError(() => verifyAccessToken(tampered), { statusCode: 401, message: 'Invalid access token' });
  });

  it('rejects a token signed with a different secret', () => {
    const foreign = jwt.sign({ sub: 'user-5', role: 'admin' }, 'some-other-secret-0123456789', {
      expiresIn: '10m',
      issuer: 'pixelmart',
      audience: 'pixelmart-api',
    });
    expectApiError(() => verifyAccessToken(foreign), { statusCode: 401, message: 'Invalid access token' });
  });

  it('rejects a token with the wrong issuer or audience', () => {
    const wrongIssuer = jwt.sign({ sub: 'user-6' }, env.JWT_ACCESS_SECRET, {
      expiresIn: '10m',
      issuer: 'evil',
      audience: 'pixelmart-api',
    });
    const wrongAudience = jwt.sign({ sub: 'user-6' }, env.JWT_ACCESS_SECRET, {
      expiresIn: '10m',
      issuer: 'pixelmart',
      audience: 'someone-else',
    });
    expectApiError(() => verifyAccessToken(wrongIssuer), { statusCode: 401 });
    expectApiError(() => verifyAccessToken(wrongAudience), { statusCode: 401 });
  });

  it('requires a subject', () => {
    expect(() => signAccessToken({})).toThrow('sub (user id) is required');
  });
});
