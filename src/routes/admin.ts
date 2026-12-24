import { Router } from 'express';
import { z } from 'zod';
import { adminOnly } from '../auth.js';
import { db, transaction } from '../db.js';
import { bad, log, notFound } from '../errors.js';
import { idParam, parse } from '../middleware.js';
import { cedis, notify } from '../notify.js';
import type { CampaignRow } from '../views.js';
import { getConfig } from '../views.js';
import { cancelCampaign } from './campaigns.js';

/** For your own team. Only the user ids in ADMIN_USER_IDS get in, and every change is logged. */
export const admin = Router();
admin.use(adminOnly, (req, _res, next) => { if (req.method !== 'GET') log.info('admin', { who: req.userId, method: req.method, path: req.originalUrl, body: req.body }); next(); });

admin.get('/reports', async (_req, res) => void res.json(await db.rows(`select * from reports where status = 'open' order by created_at limit 200`)));
admin.post('/reports/:id/close', async (req, res) => { await db.rows(`update reports set status = 'closed' where id = $1`, [idParam(req, 'report')]); res.status(204).end(); });
/** On hold: voting goes on, but nobody is paid until you release it. */
admin.post('/campaigns/:id/:action', async (req, res, next) => {
  const action = String(req.params.action), id = idParam(req, 'campaign');
  if (!['hold', 'release', 'cancel'].includes(action)) return next();
  await transaction(async (tx) => {
    const c = await tx.one<CampaignRow>('select * from campaigns where id = $1 for no key update', [id]);
    if (!c) throw notFound('campaign');
    if (action !== 'cancel') return void await tx.rows('update campaigns set on_hold = $2 where id = $1', [id, action === 'hold']);
    if (['draft', 'settled', 'cancelled'].includes(c.status)) throw bad('This campaign can no longer be cancelled.');
    await cancelCampaign(tx, c);
  });
  res.status(204).end();
});
admin.post('/users/:id/verify', async (req, res) => { await db.rows('update profiles set verified = true where id = $1', [idParam(req, 'account')]); res.status(204).end(); });
/** Winners the host typed in have no account, so their prize waits here. */
admin.get('/unclaimed-prizes', async (_req, res) => void res.json(await db.rows(`select u.contestant_id, u.amount, u.created_at, k.name, k.code, c.title, p.name as host, p.email as host_email, p.phone as host_phone
  from unclaimed_prizes u join contestants k on k.id = u.contestant_id join campaigns c on c.id = u.campaign_id join profiles p on p.id = c.organiser_id where u.claimed_by is null order by u.created_at`)));
/** Call this after you have confirmed with the host that this person is the winner. */
admin.post('/unclaimed-prizes/:id/assign', async (req, res) => {
  const { email } = parse(z.object({ email: z.email('Enter the email the winner signs in with.') }), req.body), id = idParam(req, 'prize');
  await transaction(async (tx) => {
    const p = await tx.one('select u.*, c.title from unclaimed_prizes u join campaigns c on c.id = u.campaign_id where u.contestant_id = $1 and u.claimed_by is null for no key update of u', [id]);
    if (!p) throw notFound('prize');
    const u = await tx.one('select id from profiles where lower(email) = lower($1) and deleted_at is null', [email]);
    if (!u) throw notFound('account');
    // Same rank rule as the payout itself.
    const { r } = (await tx.one(`select r from (select id, rank() over (partition by category_id order by votes desc) as r from contestants where campaign_id = $1 and status = 'approved') x where id = $2`, [p.campaign_id, id]))!;
    await tx.rows('update unclaimed_prizes set claimed_by = $2 where contestant_id = $1', [id, u.id]);
    await tx.rows('update contestants set user_id = $2 where id = $1', [id, u.id]);
    await tx.rows(`insert into ledger (user_id, kind, title, detail, amount, campaign_id, contestant_id) values ($1,'prize',$2,$3,$4,$5,$6)`, [u.id, `${['First', 'Second', 'Third'][r - 1]} place prize`, p.title, p.amount, p.campaign_id, id]);
    await notify(tx, [{ userId: u.id, kind: 'money', title: 'Prize paid', body: `${cedis(p.amount)} from ${p.title} is in your wallet.`, href: '/wallet' }]);
  });
  res.status(204).end();
});
/** New prices apply to campaigns published from now on. */
admin.patch('/config', async (req, res) => {
  const b = parse(z.object({ votePrice: z.number().int().min(1), platformFeePct: z.number().int().min(0).max(100), minWithdrawal: z.number().int().min(100), maxVotesPerPayment: z.number().int().min(1).max(100000), disputeWindowHours: z.number().int().min(0).max(720) }).partial(), req.body);
  await db.rows(`update app_config set vote_price = coalesce($1, vote_price), platform_fee_pct = coalesce($2, platform_fee_pct), min_withdrawal = coalesce($3, min_withdrawal), max_votes_per_payment = coalesce($4, max_votes_per_payment), dispute_window_hours = coalesce($5, dispute_window_hours)`,
    [b.votePrice ?? null, b.platformFeePct ?? null, b.minWithdrawal ?? null, b.maxVotesPerPayment ?? null, b.disputeWindowHours ?? null]);
  res.json(await getConfig());
});
