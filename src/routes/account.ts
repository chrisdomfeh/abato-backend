import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { signedIn } from '../auth.js';
import { db, transaction } from '../db.js';
import { ApiError, bad, conflict, log, notFound } from '../errors.js';
import { limit, parse } from '../middleware.js';
import { notify } from '../notify.js';
import { paystack, PaystackError } from '../paystack.js';
import * as S from '../schemas.js';
import { deleteLogin, saveImage } from '../supabase.js';
import { getConfig, userView } from '../views.js';

export const account = Router();
account.get('/config', async (_req, res) => void res.json(await getConfig()));

let banks: { at: number; list: { name: string; code: string }[] } | null = null;
async function bankList() {
  if (!banks || Date.now() - banks.at > 864e5) banks = { at: Date.now(), list: await paystack.banks('ghipss') };
  return banks.list;
}
const payoutsDown = () => new ApiError(502, 'payments_unavailable', 'We could not reach Paystack. Please try again in a moment.');
account.get('/banks', signedIn, async (_req, res) => {
  const list = await bankList().catch(() => { throw payoutsDown(); });
  res.json(list.map((b) => b.name).sort());
});

account.get('/me', signedIn, async (req, res) => void res.json(await userView(req.userId!)));

account.patch('/me', signedIn, async (req, res) => {
  const p = parse(S.profilePatch, req.body), me = req.userId!;
  await transaction(async (tx) => {
    const now = await tx.one('select setup_done, referred_by from profiles where id = $1 and deleted_at is null for no key update', [me]);
    if (!now) throw notFound('account');
    if (p.referredBy && !now.setup_done && !now.referred_by) {
      const friend = await tx.one('select id from profiles where referral_code = $1 and deleted_at is null', [p.referredBy]);
      if (!friend) throw bad('We do not know that referral code. Check it or leave it empty.');
      if (friend.id === me) throw bad('You cannot use your own referral code.');
      await tx.rows('update profiles set referred_by = $2, points = points + 50 where id = $1', [me, friend.id]);
      await tx.rows('update profiles set points = points + 50 where id = $1', [friend.id]);
      await notify(tx, [{ userId: friend.id, kind: 'reward', title: 'A friend joined', body: 'You both got 50 points.', href: '/rewards' }]);
    }
    await tx.rows(`update profiles set name = coalesce($2, name), phone = coalesce($3, phone), bio = coalesce($4, bio), avatar_url = case when $5 then $6 else avatar_url end,
      goals = coalesce($7, goals), topics = coalesce($8, topics), setup_done = setup_done or coalesce($9, false) where id = $1`,
      [me, p.name ?? null, p.phone ?? null, p.bio ?? null, p.avatarUrl !== undefined, p.avatarUrl ?? null, p.goals ?? null, p.topics ?? null, p.setupDone ?? null]);
  });
  res.json(await userView(me));
});

/** Used when Paystack's own list cannot be loaded. */
const MOMO: Record<string, string> = { 'MTN MoMo': 'MTN', 'Telecel Cash': 'VOD', 'AT Money': 'ATL' };
account.put('/me/payout-account', signedIn, limit(5), async (req, res) => {
  const p = parse(S.payout, req.body), me = req.userId!, momo = p.method === 'momo';
  const number = momo ? p.number.replace(/^\+?233/, '0') : p.number;
  let name = p.name, recipient: string;
  try {
    const code = momo ? MOMO[p.provider] : (await bankList()).find((b) => b.name === p.provider)?.code;
    if (!code) throw bad('Choose a network or bank from the list.');
    // Not every account can be looked up. When it can, the real name wins over what was typed.
    await paystack.resolveAccount(number, code).then((r) => { if (r?.account_name) name = r.account_name; }, () => {});
    recipient = (await paystack.recipient({ type: momo ? 'mobile_money' : 'ghipss', name, account_number: number, bank_code: code })).recipient_code;
  } catch (e) {
    if (!(e instanceof PaystackError)) throw e;
    if (e.sure) { log.info('recipient_refused', { reason: e.message }); throw bad('Paystack did not accept this account. Check the number and try again.'); }
    throw payoutsDown();
  }
  await transaction(async (tx) => {
    const old = await tx.one('select number, provider from payout_accounts where user_id = $1 for no key update', [me]);
    const changed = !!old && (old.number !== number || old.provider !== p.provider);
    await tx.rows(`insert into payout_accounts (user_id, method, provider, number, name, paystack_recipient_code) values ($1,$2,$3,$4,$5,$6)
      on conflict (user_id) do update set method = $2, provider = $3, number = $4, name = $5, paystack_recipient_code = $6, changed_at = case when $7 then now() else payout_accounts.changed_at end`,
      [me, p.method, p.provider, number, name, recipient, changed]);
    if (changed) await notify(tx, [{ userId: me, kind: 'money', title: 'Payout account changed', body: 'Withdrawals are paused for 24 hours. If this was not you, contact support now.', href: '/payout-account' }]);
  });
  res.json(await userView(me));
});

account.delete('/me', signedIn, limit(5), async (req, res) => {
  const me = req.userId!;
  await transaction(async (tx) => {
    await tx.rows('select 1 from profiles where id = $1 for no key update', [me]);
    const has = (await tx.one(`select wallet_balance($1) as balance,
      exists (select 1 from ledger where user_id = $1 and kind = 'withdrawal' and status = 'pending') as moving,
      exists (select 1 from campaigns where organiser_id = $1 and status in ('scheduled','live','paused','ended')) as hosting,
      exists (select 1 from contestants k join campaigns c on c.id = k.campaign_id where k.user_id = $1 and k.status = 'approved' and c.status in ('scheduled','live','paused','ended')) as competing`, [me]))!;
    if (has.moving) throw conflict('withdrawal_pending', 'A withdrawal is still on its way. Try again when it has arrived.');
    if (has.balance > 0) throw conflict('has_balance', 'Withdraw your balance first.');
    if (has.hosting) throw conflict('hosting', 'You are hosting a campaign. Finish or cancel it first.');
    if (has.competing) throw conflict('competing', 'You are competing in a campaign. Wait for its results first.');
    await tx.rows(`delete from contestants where campaign_id in (select id from campaigns where organiser_id = $1 and status = 'draft') or (user_id = $1 and status = 'pending')`, [me]);
    await tx.rows(`delete from campaigns where organiser_id = $1 and status = 'draft'`, [me]);
    for (const t of ['payout_accounts', 'push_tokens', 'notifications', 'saved_campaigns', 'mission_claims', 'shares', 'admins']) await tx.rows(`delete from ${t} where user_id = $1`, [me]);
    // Payment records must be kept, so the row stays without anything personal in it.
    await tx.rows(`update payments set email = '', voter_name = null, voter_phone = null, user_id = null where user_id = $1`, [me]);
    await tx.rows(`update profiles set name = 'Deleted user', email = '', phone = '', avatar_url = null, bio = '', goals = '{}', topics = '{}', points = 0, streak = 0, deleted_at = now() where id = $1`, [me]);
    // Last, so a failure here undoes everything above.
    await deleteLogin(me);
  });
  res.status(204).end();
});

account.post('/me/push-tokens', signedIn, async (req, res) => {
  const token = String(req.body?.token ?? '');
  if (!/^Expo(nent)?PushToken\[[^\]]{5,100}\]$/.test(token)) throw bad('That is not a push token.');
  await db.rows('insert into push_tokens (token, user_id) values ($1, $2) on conflict (token) do update set user_id = $2', [token, req.userId]);
  res.status(204).end();
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
account.post('/uploads', signedIn, limit(20), upload.single('file'), async (req, res) => {
  if (!req.file) throw bad('Choose a photo first.');
  let image: Buffer;
  try {
    const s = sharp(req.file.buffer, { limitInputPixels: 50_000_000 });
    if (!['jpeg', 'png', 'webp'].includes((await s.metadata()).format ?? '')) throw new Error('type');
    // Turning it into a new file also drops hidden data such as where the photo was taken.
    image = await s.rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
  } catch { throw bad('Use a JPEG, PNG or WebP photo.'); }
  res.json({ url: await saveImage(`${req.userId}/${randomUUID()}.webp`, image) });
});
