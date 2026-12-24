import type { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } from 'jose';
import { config } from './config.js';
import { db } from './db.js';
import { ApiError, forbidden } from './errors.js';

declare global { namespace Express { interface Request { userId?: string } } }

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
export async function signedIn(req: Request, _res: Response, next: NextFunction) {
  const out = new ApiError(401, 'unauthorized', 'Please sign in to continue.');
  if (!req.userId) throw out;
  const find = () => db.one('select deleted_at from profiles where id = $1', [req.userId]);
  let p = await find();
  // Someone who joined before the database trigger was installed.
  if (!p) { await db.rows('select ensure_profile($1)', [req.userId]); p = await find(); }
  // A login token stays valid for up to an hour after the account is deleted.
  if (!p || p.deleted_at) throw out;
  next();
}
export function adminOnly(req: Request, _res: Response, next: NextFunction) {
  next(req.userId && config.admins.has(req.userId) ? undefined : forbidden());
}
