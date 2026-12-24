import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { readUser } from './auth.js';
import { config } from './config.js';
import { db } from './db.js';
import { alertStore, ApiError, log } from './errors.js';
import { errors, idempotent, limit } from './middleware.js';
import { account } from './routes/account.js';
import { admin } from './routes/admin.js';
import { campaigns } from './routes/campaigns.js';
import { rewards } from './routes/rewards.js';
import { votes } from './routes/votes.js';
import { wallet } from './routes/wallet.js';
import { paystackWebhook } from './routes/webhook.js';

export function createApp() {
  alertStore.save = (event, data) => {
    db.rows(`insert into alerts (event, ref, data) values ($1,$2,$3) on conflict (event, ref) where resolved_at is null do update set times = alerts.times + 1, last_at = now(), data = excluded.data`,
      [event, String(data.reference ?? data.campaign ?? ''), JSON.stringify(data)]).catch((e) => log.error('save_alert', e));
  };
  const app = express();
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');
  app.use(helmet());
  app.get('/health', async (_req, res) => { await db.one('select 1'); res.json({ ok: true }); });
  // Before the JSON parser: the signature needs the untouched body.
  app.post('/v1/webhooks/paystack', express.raw({ type: () => true, limit: '1mb' }), paystackWebhook);
  app.use(cors({ origin: [...config.webOrigins, ...config.adminOrigins], methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'], allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'], maxAge: 86400 }));
  app.use('/v1', express.json({ limit: '1mb' }), readUser, limit(600), idempotent, account, votes, wallet, rewards, campaigns);
  app.use('/v1/admin', admin);
  app.use((_req, _res, next) => next(new ApiError(404, 'not_found', 'There is nothing at this address.')));
  app.use(errors);
  return app;
}
