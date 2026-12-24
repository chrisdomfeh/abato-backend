import { Router } from 'express';
import { z } from 'zod';
import { signedIn } from '../auth.js';
import { config } from '../config.js';
import { db, transaction } from '../db.js';
import { bad, conflict } from '../errors.js';
import { idParam, limit, parse } from '../middleware.js';
import { cedis } from '../notify.js';
import { organiserCut, prizesFor } from '../prizes.js';
import type { Wallet } from '../types.js';
import { countsHidden, getConfig, ledgerView, splitOf, type CampaignRow, type ContestantRow } from '../views.js';

export const wallet = Router();

/** What this person would earn if every open campaign closed now. */
async function expected(me: string) {
  const open = await db.rows<CampaignRow>(`select c.* from campaigns c where c.vote_model = 'paid' and c.status in ('live','paused','ended')
    and (c.organiser_id = $1 or exists (select 1 from contestants k where k.campaign_id = c.id and k.user_id = $1 and k.status = 'approved'))`, [me]);
  const people = await db.rows<ContestantRow>(`select * from contestants where campaign_id = any($1) and status = 'approved'`, [open.map((c) => c.id)]);
  let sum = 0;
  for (const c of open) {
    const all = people.filter((k) => k.campaign_id === c.id);
    if (c.organiser_id === me) sum += organiserCut(all.reduce((n, k) => n + k.votes, 0) * c.vote_price, splitOf(c));
    if (countsHidden(c, me)) continue;
    for (const cat of new Set(all.filter((k) => k.user_id === me).map((k) => k.category_id))) {
      const list = all.filter((k) => k.category_id === cat), prizes = prizesFor(list.reduce((n, k) => n + k.votes, 0) * c.vote_price, splitOf(c), list);
      for (const k of list) if (k.user_id === me) sum += prizes[k.id] ?? 0;
    }
  }
  return sum;
}
wallet.get('/wallet', signedIn, async (req, res) => {
  const me = req.userId!;
  const t = (await db.one(`select wallet_balance($1) as available, coalesce(sum(amount) filter (where amount > 0 and status = 'paid'), 0) as lifetime from ledger where user_id = $1`, [me]))!;
  const ledger = await db.rows('select * from ledger where user_id = $1 order by created_at desc, id limit 200', [me]);
  const out: Wallet = { available: t.available, pending: await expected(me), lifetime: t.lifetime, ledger: ledger.map(ledgerView) };
  res.json(out);
});

wallet.post('/wallet/withdrawals', signedIn, limit(5), async (req, res) => {
  const { amount } = parse(z.object({ amount: z.number('Enter an amount.').int('Enter an amount.').min(1, 'Enter an amount.').max(2_000_000_000) }), req.body), me = req.userId!;
  const row = await transaction(async (tx) => {
    await tx.rows('select 1 from profiles where id = $1 for no key update', [me]);
    const s = (await tx.one(`select (select changed_at > now() - interval '24 hours' from payout_accounts where user_id = $1) as changed, (select verified from profiles where id = $1) as verified,
      exists (select 1 from ledger where user_id = $1 and kind = 'organiser') as host`, [me]))!;
    if ((await tx.one('select withdrawals_paused from app_config'))!.withdrawals_paused) throw conflict('withdrawals_paused', 'Withdrawals are paused for a short while. Your money is safe. Please try again later.');
    if (s.changed) throw conflict('account_changed', 'You changed your payout account. To keep your money safe, withdrawals open 24 hours after a change.');
    if (config.requireVerifiedHosts && s.host && !s.verified) throw conflict('not_verified', 'We need to confirm who you are before your first withdrawal. Please contact support.');
    try {
      const { id } = (await tx.one('select start_withdrawal($1, $2) as id', [me, amount]))!;
      return (await tx.one('select * from ledger where id = $1', [id]))!;
    } catch (e) {
      const m = (e as Error).message;
      if (m === 'no_payout_account') throw bad('Add a payout account first.', m);
      if (m === 'below_minimum') throw bad(`The smallest withdrawal is ${cedis((await getConfig()).minWithdrawal)}.`, m);
      if (m === 'insufficient_funds') throw bad('That is more than your balance.', m);
      throw e;
    }
  });
  res.status(201).json(ledgerView(row));
});
wallet.post('/wallet/withdrawals/:id/cancel', signedIn, async (req, res) => {
  const gone = await db.one(`update ledger set status = 'cancelled' where id = $1 and user_id = $2 and kind = 'withdrawal' and status = 'pending' and transfer_sent_at is null returning id`, [idParam(req, 'withdrawal'), req.userId]);
  if (!gone) throw conflict('already_sent', 'This withdrawal has already been sent.');
  res.status(204).end();
});
