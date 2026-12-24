import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { signedIn } from '../auth.js';
import { config } from '../config.js';
import { db, transaction } from '../db.js';
import { ApiError, bad, conflict, log, notFound } from '../errors.js';
import { limit, parse } from '../middleware.js';
import { checkPayment } from '../payments.js';
import { paystack } from '../paystack.js';
import * as S from '../schemas.js';
import type { Payment } from '../types.js';
import { getConfig, iso, paymentRow, paymentRowsOf, paymentView, statusOf, type CampaignRow } from '../views.js';

export const votes = Router();

function openForVotes(c: Pick<CampaignRow, 'status' | 'starts_at' | 'ends_at'>) {
  const s = statusOf(c);
  if (s === 'scheduled') throw bad('Voting has not opened yet.', 'not_open');
  if (s === 'paused') throw bad('The host has paused voting. Try again later.', 'paused');
  if (s !== 'live') throw bad('Voting has closed.', 'closed');
}
const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 of them, so every byte maps evenly
const newReference = () => 'ABT-' + [...randomBytes(16)].map((b) => letters[b % 32]).join('');

// Guests are counted by IP address, and a whole hall can share one Wi-Fi address.
votes.post('/votes/checkout', limit(40), async (req, res) => {
  const b = parse(S.checkout, req.body), cfg = await getConfig();
  const k = await db.one(`select k.id, k.campaign_id, c.status, c.starts_at, c.ends_at, c.vote_model, c.vote_price from contestants k join campaigns c on c.id = k.campaign_id where k.code = $1 and k.status = 'approved' and c.status <> 'draft'`, [b.code]);
  if (!k) throw notFound('code');
  openForVotes(k as CampaignRow);
  if ((await db.one('select payments_paused from app_config'))!.payments_paused) throw new ApiError(503, 'payments_paused', 'Voting payments are paused for a short while. Please try again later.');
  if (k.vote_model !== 'paid') throw bad('This is a free vote. Sign in to take part.');
  if (b.votes > cfg.maxVotesPerPayment) throw bad(`You can buy up to ${cfg.maxVotesPerPayment} votes at a time.`);
  const reference = newReference(), amount = b.votes * k.vote_price;
  await db.rows(`insert into payments (reference, contestant_id, campaign_id, user_id, email, voter_name, voter_phone, anonymous, votes, amount, return_url)
    values ($1,$2,$3,(select id from profiles where id = $4 and deleted_at is null),$5,$6,$7,$8,$9,$10,$11)`,
    [reference, k.id, k.campaign_id, req.userId ?? null, b.email, b.anonymous ? null : b.name || null, b.phone || null, b.anonymous, b.votes, amount, b.returnUrl]);
  try {
    const back = `${config.apiUrl}/v1/paystack/return`;
    const p = await paystack.startPayment({ email: b.email, amount, reference, callback_url: back, metadata: { contestant_id: k.id, campaign_id: k.campaign_id, cancel_action: `${back}?reference=${reference}` } });
    await db.rows('update payments set authorization_url = $2 where reference = $1', [reference, p.authorization_url]);
  } catch (e) {
    await db.rows(`update payments set status = 'failed' where reference = $1 and status = 'pending'`, [reference]);
    log.error('checkout', e, { reference });
    throw new ApiError(502, 'payments_unavailable', 'We could not start the payment. You were not charged. Please try again.');
  }
  res.status(201).json(paymentView((await paymentRow(reference))!, true));
});

async function find(reference: string) {
  const p = await paymentRow(reference);
  if (!p) throw notFound('payment');
  return p;
}
const seconds = (d: Date | null) => (d ? (Date.now() - +d) / 1000 : Infinity);
votes.get('/votes/payments/:reference', limit(60), async (req, res) => {
  let p = await find(String(req.params.reference));
  if (p.status === 'pending' && seconds(p.created_at) > 5 && seconds(p.checked_at) > 5) { await checkPayment(p.reference); p = await find(p.reference); }
  res.json(paymentView(p, !!req.userId && p.user_id === req.userId));
});
votes.post('/votes/payments/:reference/cancel', limit(20), async (req, res) => {
  const reference = String(req.params.reference);
  // The money may already be here, so ask before giving up on it.
  if ((await find(reference)).status === 'pending') await checkPayment(reference);
  await db.rows(`update payments set status = 'cancelled' where reference = $1 and status = 'pending'`, [reference]);
  const p = await find(reference);
  res.json(paymentView(p, !!req.userId && p.user_id === req.userId));
});
/** Only brings the person back. It never adds votes. */
votes.get('/paystack/return', async (req, res) => {
  const reference = String(req.query.reference ?? req.query.trxref ?? '');
  const p = await db.one('select return_url from payments where reference = $1', [reference]);
  if (!p) throw notFound('payment');
  res.redirect(302, `${p.return_url}${p.return_url.includes('?') ? '&' : '?'}reference=${encodeURIComponent(reference)}`);
});

votes.post('/votes/free', signedIn, limit(10), async (req, res) => {
  const { contestantId } = parse(z.object({ contestantId: z.uuid('Choose who to vote for.') }), req.body), me = req.userId!;
  await transaction(async (tx) => {
    const found = await tx.one(`select campaign_id from contestants where id = $1`, [contestantId]);
    if (!found) throw notFound('contestant');
    const c = (await tx.one<CampaignRow>('select * from campaigns where id = $1 for no key update', [found.campaign_id]))!;
    const k = (await tx.one('select category_id, status from contestants where id = $1 for no key update', [contestantId]))!;
    if (c.status === 'draft' || k.status !== 'approved') throw notFound('contestant');
    openForVotes(c);
    if (c.vote_model !== 'free') throw bad('Votes in this campaign are paid.');
    // The primary key decides, even when two requests arrive together.
    const mine = await tx.one('insert into free_votes (user_id, category_id, contestant_id) values ($1,$2,$3) on conflict do nothing returning 1 as ok', [me, k.category_id, contestantId]);
    if (!mine) throw conflict('already_voted', 'You have already voted in this category.');
    await tx.rows('update contestants set votes = votes + 1 where id = $1', [contestantId]);
    await tx.rows('update profiles set points = points + 5 where id = $1', [me]);
  });
  res.status(204).end();
});
votes.get('/me/votes', signedIn, async (req, res) => {
  const paid = (await paymentRowsOf(req.userId!)).map((p) => paymentView(p, true));
  const free = await db.rows(`select f.created_at, k.id, k.name, k.code, k.photo_url, c.id as c_id, c.title, p.email from free_votes f join contestants k on k.id = f.contestant_id join campaigns c on c.id = k.campaign_id join profiles p on p.id = f.user_id where f.user_id = $1 order by f.created_at desc limit 200`, [req.userId]);
  const all: Payment[] = [...paid, ...free.map((f): Payment => ({ reference: `FREE-${f.id}`, status: 'success', amount: 0, votes: 1, email: f.email, contestant: { id: f.id, name: f.name, code: f.code, photoUrl: f.photo_url }, campaign: { id: f.c_id, title: f.title }, authorizationUrl: null, createdAt: iso(f.created_at) }))];
  res.json(all.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
});
