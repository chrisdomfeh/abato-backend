import type { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } from 'jose';
import { config } from './config.js';
import { db } from './db.js';
import { ApiError, forbidden } from './errors.js';

declare global { namespace Express { interface Request { userId?: string; role?: Role } } }

const issuer = `${config.supabaseUrl}/auth/v1`;
const keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
const secret = config.supabaseJwtSecret ? new TextEncoder().encode(config.supabaseJwtSecret) : null;

async function verify(token: string) {
  const check = { issuer, audience: 'authenticated' };
  // The shared secret is only ever used for HS256, so a public key can never pass as a secret.
  const { payload } = secret && decodeProtectedHeader(token).alg === 'HS256'
    ? await jwtVerify(token, secret, { ...check, algorithms: ['HS256'] })
    : await jwtVerify(token, keys, { ...check, algorithms: ['ES256', 'RS256', 'EdDSA'] });
  return payload.sub;
}

/** Reads the token when there is one. A bad or expired token counts as a guest. */
export async function readUser(req: Request, _res: Response, next: NextFunction) {
  const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  if (token) {
    try { req.userId = await verify(token); } catch (e) {
      // Supabase could not be reached. Saying "sign in again" would be wrong.
      const down = ['ERR_JWKS_TIMEOUT', 'ERR_JOSE_GENERIC'].includes((e as any)?.code) || (e as Error)?.message === 'fetch failed';
      if (down) return next(new ApiError(503, 'auth_unavailable', 'We could not check your login. Please try again.'));
    }
  }
  next();
}
export type Role = 'owner' | 'manager' | 'support';
export async function signedIn(req: Request, _res: Response, next: NextFunction) {
  const out = new ApiError(401, 'unauthorized', 'Please sign in to continue.');
  if (!req.userId) throw out;
  const find = () => db.one('select deleted_at, suspended_at from profiles where id = $1', [req.userId]);
  let p = await find();
  // Someone who joined before the database trigger was installed.
  if (!p) { await db.rows('select ensure_profile($1)', [req.userId]); p = await find(); }
  // A login token stays valid for up to an hour after the account is deleted.
  if (!p || p.deleted_at) throw out;
  if (p.suspended_at) throw new ApiError(403, 'suspended', 'Your account is paused. Please contact support.');
  next();
}

async function roleOf(id: string): Promise<Role | null> {
  if (config.admins.has(id)) return 'owner';
  // The email must be confirmed and come from Google, so nobody can claim it by typing it into a form.
  if (config.adminEmails.length && await db.one(`select 1 as ok from auth.users where id = $1 and lower(email) = any($2) and email_confirmed_at is not null and raw_app_meta_data->'providers' @> '["google"]'`, [id, config.adminEmails])) return 'owner';
  return (await db.one('select role from admins where user_id = $1', [id]))?.role ?? null;
}
export async function adminOnly(req: Request, _res: Response, next: NextFunction) {
  const role = await roleOf(req.userId!);
  if (!role) throw forbidden('This account is not on the admin team.');
  req.role = role;
  next();
}
const RANK: Record<Role, number> = { support: 1, manager: 2, owner: 3 };
/** support: look, reports, notes and holds. manager: also money, people and campaigns. owner: also settings and team. */
export const needs = (role: Role) => (req: Request, _res: Response, next: NextFunction) =>
  next(RANK[req.role!] >= RANK[role] ? undefined : forbidden(`Only ${role === 'owner' ? 'an owner' : 'a manager or owner'} can do that.`));
