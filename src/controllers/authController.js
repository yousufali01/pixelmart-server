import mongoose from 'mongoose';
import { fromNodeHeaders, callAuthEndpoint, forwardSetCookies, getAuth } from '../auth/betterAuth.js';
import { signAccessToken } from '../auth/jwt.js';
import { resolveAuth } from '../auth/guards.js';
import { User } from '../models/User.js';
import { registerSchema, loginSchema, profileUpdateSchema } from '../validators/authValidators.js';
import { ok, created } from '../utils/response.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Better Auth stores json fields as JSON strings (adapter supportsJSON=false)
 * while application code stores native objects — normalize either form.
 */
function parseJsonField(value) {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** Fields safe to return on our API — never password/session internals. */
export function publicProfile(user) {
  return {
    id: String(user._id ?? user.id),
    name: user.name,
    email: user.email,
    emailVerified: Boolean(user.emailVerified),
    image: user.image ?? null,
    phone: user.phone ?? '',
    bio: user.bio ?? '',
    role: user.role ?? 'buyer',
    status: user.status ?? 'active',
    blocked: user.status === 'suspended',
    blockedAt: user.blockedAt ?? null,
    sellerProfile: parseJsonField(user.sellerProfile),
    stats: parseJsonField(user.stats),
    createdAt: user.createdAt ?? null,
    updatedAt: user.updatedAt ?? null,
  };
}

async function loadProfile(userId) {
  if (!mongoose.isValidObjectId(userId)) throw ApiError.unauthorized('Account no longer exists');
  const profile = await User.findById(userId).lean();
  if (!profile) throw ApiError.unauthorized('Account no longer exists');
  if (profile.status === 'suspended') throw ApiError.forbidden('Account suspended');
  return profile;
}

/**
 * POST /v1/auth/register — Better Auth sign-up + JWT in one round trip.
 * roleChoice is OUR field (zod strips anything else, e.g. an injected `role`);
 * every account starts as role='buyer' regardless of what the client sent.
 */
export async function register(req, res) {
  const body = registerSchema.parse(req.body);

  const { setCookies } = await callAuthEndpoint(
    getAuth().api.signUpEmail({
      body: { name: body.name, email: body.email, password: body.password },
      headers: fromNodeHeaders(req.headers),
      asResponse: true,
    }),
  );

  const user = await User.findOne({ email: body.email }).lean();
  if (!user) throw ApiError.unauthorized('Account could not be created');

  forwardSetCookies(res, setCookies);
  return created(res, {
    accessToken: signAccessToken({ sub: String(user._id), role: user.role, status: user.status }),
    user: publicProfile(user),
    roleChoice: body.roleChoice, // routing hint for the client (buyer/seller dashboard)
  });
}

/** POST /v1/auth/login — Better Auth sign-in + JWT; forwards the session cookie too. */
export async function login(req, res) {
  const body = loginSchema.parse(req.body);

  const { data, setCookies } = await callAuthEndpoint(
    getAuth().api.signInEmail({
      body: { email: body.email, password: body.password },
      headers: fromNodeHeaders(req.headers),
      asResponse: true,
    }),
  );

  const user = await loadProfile(data.user.id);
  forwardSetCookies(res, setCookies);
  return ok(res, {
    accessToken: signAccessToken({ sub: String(user._id), role: user.role, status: user.status }),
    user: publicProfile(user),
  });
}

/** POST /v1/auth/logout — invalidate Better Auth session (if present) and clear cookies. */
export async function logout(req, res) {
  const { setCookies } = await callAuthEndpoint(
    getAuth().api.signOut({
      headers: fromNodeHeaders(req.headers),
      asResponse: true,
    }),
  );
  forwardSetCookies(res, setCookies);
  return ok(res, { signedOut: true });
}

/**
 * POST /v1/auth/refresh — new access JWT from a still-valid Bearer token or a
 * Better Auth session cookie. Role/status are re-read from the DB, so this is
 * also where suspensions/role changes take effect for Bearer clients.
 */
export async function refresh(req, res) {
  const authState = await resolveAuth(req); // throws 401 on invalid/expired token
  if (!authState) throw ApiError.unauthorized(); // no Bearer and no session cookie
  const user = await loadProfile(authState.userId);

  return ok(res, {
    accessToken: signAccessToken({ sub: String(user._id), role: user.role, status: user.status }),
    user: publicProfile(user),
  });
}

/** GET /v1/auth/me — profile + role (fresh from the DB, not the token claim). */
export async function me(req, res) {
  const user = await loadProfile(req.auth.userId);
  return ok(res, publicProfile(user));
}

/**
 * PATCH /v1/auth/me — whitelisted profile update (name/image only).
 * role/status/sellerProfile/email injections are stripped by the schema, so a
 * self-service edit can never escalate privileges.
 */
export async function updateMe(req, res) {
  await loadProfile(req.auth.userId);
  const body = profileUpdateSchema.parse(req.body);
  const update = {};
  if (body.name !== undefined) update.name = body.name;
  if (body.image !== undefined) update.image = body.image === '' ? null : body.image;
  if (body.phone !== undefined) update.phone = body.phone;
  if (body.bio !== undefined) update.bio = body.bio;
  if (Object.keys(update).length === 0) throw ApiError.badRequest('No updatable fields provided (allowed: name, image, phone, bio)');

  const user = await User.findByIdAndUpdate(
    req.auth.userId,
    { $set: update },
    { returnDocument: 'after', runValidators: true },
  ).lean();
  if (!user) throw ApiError.unauthorized('Account no longer exists');
  return ok(res, publicProfile(user));
}
