import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { config } from './config.js';
import { db } from './db.js';
import { ApiError, bad, conflict, log, notFound } from './errors.js';

/** At most `max` requests per `minutes`, for each signed-in person or else each IP address. */
export function limit(max: number, minutes = 1): RequestHandler {
  if (!config.rateLimits) return (_q, _s, next) => next();
  return rateLimit({
    windowMs: minutes * 60000, limit: max, standardHeaders: true, legacyHeaders: false,
    keyGenerator: (req) => (req as Request).userId ?? ipKeyGenerator(req.ip ?? ''),
    handler: (_q, _s, next) => next(new ApiError(429, 'too_many_requests', 'That was a lot of tries. Wait a little and try again.')),
  });
}

/** A POST that arrives twice with the same Idempotency-Key does its work once and gets the same answer. */
export async function idempotent(req: Request, res: Response, next: NextFunction) {
  const key = req.get('Idempotency-Key');
  if (req.method !== 'POST' || !key || key.length > 200) return next();
  const caller = req.userId ?? req.ip ?? '', route = req.originalUrl;
  const mine = await db.one('insert into idempotency_keys (key, caller, route) values ($1, $2, $3) on conflict do nothing returning key', [key, caller, route]);
  if (!mine) {
    const old = await db.one('select route, status, response from idempotency_keys where key = $1 and caller = $2', [key, caller]);
    if (!old?.status) throw conflict('in_progress', 'We are still working on this. Give it a moment.');
    if (old.route !== route) throw bad('This request key was already used.');
    if (old.response === null) return void res.status(old.status).end();
    return void res.status(old.status).json(old.response);
  }
  let body: unknown = null;
  const json = res.json.bind(res);
  res.json = (b) => { body = b; return json(b); };
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    // Errors are forgotten, so the person can fix the problem and try again.
    const task = res.statusCode < 400 && res.writableEnded
      ? db.rows('update idempotency_keys set status = $3, response = $4 where key = $1 and caller = $2', [key, caller, res.statusCode, body === null ? null : JSON.stringify(body)])
      : db.rows('delete from idempotency_keys where key = $1 and caller = $2', [key, caller]);
    task.catch((e) => log.error('idempotency', e));
  };
  res.on('finish', finish);
  // The person pressed Cancel: the work may still finish, so wait for the answer to be written.
  res.on('close', () => { if (res.writableEnded) finish(); });
  next();
}

export function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const r = schema.safeParse(value ?? {});
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  // Our own messages are full sentences. Anything else is a mistake in the client, not something a person can fix.
  throw bad(issue.message.endsWith('.') ? issue.message : `Something is missing or wrong: ${issue.path.join('.') || 'request'}.`);
}
const uuid = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export function idParam(req: Request, what: string, name = 'id') {
  const v = String(req.params[name]);
  if (!uuid.test(v)) throw notFound(what);
  return v;
}

export function errors(e: any, req: Request, res: Response, _next: NextFunction) {
  if (res.headersSent) return void res.end();
  if (!(e instanceof ApiError)) {
    if (e?.type === 'entity.parse.failed') e = bad('The request could not be read.');
    else if (e?.type === 'entity.too.large' || e?.code === 'LIMIT_FILE_SIZE') e = new ApiError(413, 'too_large', 'That is too big. Photos can be up to 5 MB.');
    else if (e?.name === 'MulterError') e = bad('Send one photo.');
    else { log.error('request_failed', e, { method: req.method, path: req.path }); e = new ApiError(500, 'server_error', 'Something went wrong on our side. Please try again.'); }
  }
  res.status(e.status).json({ error: { code: e.code, message: e.message } });
}
