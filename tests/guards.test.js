import { describe, it, expect } from 'vitest';
import { requireAuth, requireRole, requireOwnership, resolveAuth } from '../src/auth/guards.js';
import { signAccessToken } from '../src/auth/jwt.js';

/** Run an Express-style middleware and capture what happened via next(). */
function run(middleware, req) {
  return new Promise((resolve) => {
    middleware(req, {}, (err) => resolve({ calledNext: true, err }));
  });
}

function bearer(token) {
  return { headers: { authorization: `Bearer ${token}` } };
}

/**
 * Guard unit tests — the Bearer-token path runs without a database; session
 * verification is covered by tests/auth.integration.test.js against a live DB.
 */
describe('auth/guards', () => {
  describe('requireAuth (Bearer path)', () => {
    it('attaches req.auth from a valid token', async () => {
      const token = signAccessToken({ sub: 'u1', role: 'seller' });
      const req = bearer(token);
      const { err } = await run(requireAuth, req);
      expect(err).toBeUndefined();
      expect(req.auth).toMatchObject({ via: 'jwt', userId: 'u1', role: 'seller', status: 'active' });
    });

    it('rejects a missing token with 401', async () => {
      const { err } = await run(requireAuth, { headers: {} });
      expect(err?.statusCode).toBe(401);
    });

    it('rejects an expired token with 401 (no silent cookie fallback)', async () => {
      const token = signAccessToken({ sub: 'u2' }, { expiresIn: '-5s' });
      const { err } = await run(requireAuth, bearer(token));
      expect(err?.statusCode).toBe(401);
      expect(err?.message).toBe('Access token expired');
    });

    it('rejects a malformed Authorization header with 401', async () => {
      const { err } = await run(requireAuth, { headers: { authorization: 'Bearer not-a-jwt' } });
      expect(err?.statusCode).toBe(401);

      const emptyBearer = await run(requireAuth, { headers: { authorization: 'Bearer ' } });
      expect(emptyBearer.err?.statusCode).toBe(401);
    });

    it('accepts case-insensitive Bearer scheme', async () => {
      const token = signAccessToken({ sub: 'u1', role: 'buyer' });
      const req = { headers: { authorization: `bearer ${token}` } };
      const { err } = await run(requireAuth, req);
      expect(err).toBeUndefined();
      expect(req.auth.userId).toBe('u1');
    });

    it('blocks a suspended account with 403', async () => {
      const token = signAccessToken({ sub: 'u3', role: 'buyer', status: 'suspended' });
      const { err } = await run(requireAuth, bearer(token));
      expect(err?.statusCode).toBe(403);
      expect(err?.message).toBe('Account suspended');
    });

    it('resolveAuth returns null when there is no credential at all', async () => {
      await expect(resolveAuth({ headers: {} })).resolves.toBeNull();
    });
  });

  describe('requireRole', () => {
    const guard = requireRole('admin');

    it('401 when called without req.auth (requireAuth not run)', async () => {
      const { err } = await run(guard, { headers: {} });
      expect(err?.statusCode).toBe(401);
    });

    it('403 when the role is not allowed', async () => {
      const req = { auth: { role: 'buyer' } };
      const { err } = await run(guard, req);
      expect(err?.statusCode).toBe(403);
      expect(err?.message).toContain('admin');
    });

    it('passes when the role is allowed', async () => {
      const req = { auth: { role: 'admin' } };
      const { err } = await run(guard, req);
      expect(err).toBeUndefined();
    });

    it('accepts any of several roles', async () => {
      const sellerOrAdmin = requireRole('seller', 'admin');
      expect((await run(sellerOrAdmin, { auth: { role: 'seller' } })).err).toBeUndefined();
      expect((await run(sellerOrAdmin, { auth: { role: 'buyer' } })).err?.statusCode).toBe(403);
    });
  });

  describe('requireOwnership', () => {
    const ownerIs = (ownerId) => requireOwnership(async () => ownerId);

    it('404 when the resource does not exist (loader returns null)', async () => {
      const { err } = await run(ownerIs(null), { auth: { userId: 'u1', role: 'buyer' } });
      expect(err?.statusCode).toBe(404);
    });

    it('passes for the owner (ids compared as strings)', async () => {
      const { err } = await run(ownerIs('u1'), { auth: { userId: 'u1', role: 'buyer' } });
      expect(err).toBeUndefined();
    });

    it('403 for a different non-admin user', async () => {
      const { err } = await run(ownerIs('u1'), { auth: { userId: 'u2', role: 'buyer' } });
      expect(err?.statusCode).toBe(403);
      expect(err?.message).toContain('own');
    });

    it('allows an admin who is not the owner', async () => {
      const { err } = await run(ownerIs('u1'), { auth: { userId: 'admin-1', role: 'admin' } });
      expect(err).toBeUndefined();
    });

    it('can exclude admins when configured', async () => {
      const strict = requireOwnership(async () => 'u1', { allowAdmin: false });
      const { err } = await run(strict, { auth: { userId: 'admin-1', role: 'admin' } });
      expect(err?.statusCode).toBe(403);
    });

    it('401 without authentication', async () => {
      const { err } = await run(ownerIs('u1'), { headers: {} });
      expect(err?.statusCode).toBe(401);
    });

    it('forwards loader errors to next', async () => {
      const boom = requireOwnership(async () => {
        throw new Error('loader exploded');
      });
      const { err } = await run(boom, { auth: { userId: 'u1', role: 'buyer' } });
      expect(err?.message).toBe('loader exploded');
    });
  });
});
