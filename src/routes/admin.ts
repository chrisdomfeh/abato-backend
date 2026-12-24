import { Router, type Request } from 'express';
import { z } from 'zod';
import { adminOnly, needs, signedIn } from '../auth.js';
import { config } from '../config.js';
import { db, transaction, type Tx } from '../db.js';
import { bad, conflict, log, notFound } from '../errors.js';
import { checkTransfer, JOB_MINUTES } from '../jobs.js';
import { idParam, limit, parse } from '../middleware.js';
import { cedis, notify, push } from '../notify.js';
import { checkPayment } from '../payments.js';
import { paystack } from '../paystack.js';
import { organiserCut, prizesFor, rankByVotes } from '../prizes.js';
import { getConfig, splitOf, statusOf, type CampaignRow, type ContestantRow } from '../views.js';
import { cancelCampaign, settle } from './campaigns.js';

/** For your own team. Every change is written to admin_log together with who did it and why. */
export const admin = Router();
admin.use(signedIn, adminOnly);

interface Entry { action: string; type: string; id: string; name?: string; reason?: string; detail?: object }
const record = (tx: Tx, req: Request, e: Entry) => tx.rows('insert into admin_log (admin_id, action, target_type, target_id, target_name, reason, detail) values ($1,$2,$3,$4,$5,$6,$7)',
  [req.userId, e.action, e.type, e.id, e.name ?? '', e.reason ?? '', JSON.stringify(e.detail ?? {})]);
const why = z.object({ reason: z.string('Write a reason.').trim().min(3, 'Write a short reason, so your team knows why.').max(500, 'Keep the reason under 500 characters.') });
const SIZE = 25;
const pageQuery = z.object({ page: z.coerce.number().int().min(1).max(10000).default(1), q: z.string().trim().max(100).default('') });
const like = (q: string) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;

/** Builds "where" clauses with numbered values. A question mark stands for the value. */
function filter() {
  const params: unknown[] = [], where: string[] = ['true'];
  return { params, add(sql: string, v: unknown) { params.push(v); where.push(sql.replaceAll('?', `$${params.length}`)); }, raw: (sql: string) => void where.push(sql), get sql() { return where.join(' and '); } };
}
async function list(select: string, from: string, f: ReturnType<typeof filter>, order: string, page: number, size = SIZE) {
  const rows = await db.rows(`select ${select} ${from} where ${f.sql} order by ${order} limit ${size} offset ${(page - 1) * size}`, f.params);
  const { n } = (await db.one(`select count(*) as n ${from} where ${f.sql}`, f.params))!;
  return { rows, total: n as number, size };
}

admin.get('/me', async (req, res) => {
  const u = (await db.one('select id, name, email, avatar_url as "avatarUrl" from profiles where id = $1', [req.userId]))!;
  res.json({ ...u, role: req.role });
});

/* ---------- Overview ---------- */
let balance: { at: number; value: number | null } = { at: 0, value: null };
async function paystackBalance() {
  if (Date.now() - balance.at > 60000) {
    const value = await paystack.balance().then((b) => b.find((x) => x.currency === 'GHS')?.balance ?? 0, () => null);
    balance = { at: Date.now(), value };
  }
  return balance.value;
}
const GOOD = `p.status = 'success' and p.refund_state is null`;
admin.get('/overview', async (req, res) => {
  const { days } = parse(z.object({ days: z.coerce.number().int().min(7).max(365).default(30) }), req.query);
  // The chosen days, today included, next to the same number of days before them.
  const start = `date_trunc('day', now()) - ($1::int - 1) * interval '1 day'`, before = `date_trunc('day', now()) - (2 * $1::int - 1) * interval '1 day'`;
  const money = (await db.one(`select
      coalesce(sum(p.amount) filter (where p.confirmed_at >= ${start}), 0)::bigint as gross, coalesce(sum(p.amount) filter (where p.confirmed_at < ${start}), 0)::bigint as gross_before,
      coalesce(sum(p.amount * c.platform_fee_pct / 100) filter (where p.confirmed_at >= ${start}), 0)::bigint as fee, coalesce(sum(p.amount * c.platform_fee_pct / 100) filter (where p.confirmed_at < ${start}), 0)::bigint as fee_before,
      count(*) filter (where p.confirmed_at >= ${start}) as payments, count(*) filter (where p.confirmed_at < ${start}) as payments_before
    from payments p join campaigns c on c.id = p.campaign_id where ${GOOD} and p.confirmed_at >= ${before}`, [days]))!;
  const votes = (await db.one(`select coalesce(sum(v) filter (where at >= ${start}), 0)::int as now, coalesce(sum(v) filter (where at < ${start}), 0)::int as before
    from (select p.votes as v, p.confirmed_at as at from payments p where ${GOOD} union all select 1, created_at from free_votes) x where at >= ${before}`, [days]))!;
  const people = (await db.one(`select count(*) filter (where created_at >= ${start}) as now, count(*) filter (where created_at < ${start} and created_at >= ${before}) as before, count(*) as total from profiles where deleted_at is null`, [days]))!;
  const daily = await db.rows(`select d as date, coalesce(m.gross, 0)::bigint as gross, coalesce(m.votes, 0)::int as votes, coalesce(u.n, 0)::int as people
    from generate_series(${start}, date_trunc('day', now()), interval '1 day') d
    left join (select date_trunc('day', at) as day, sum(amount) as gross, sum(v) as votes from (select p.confirmed_at as at, p.amount, p.votes as v from payments p where ${GOOD} and p.confirmed_at >= ${start}
      union all select created_at, 0, 1 from free_votes where created_at >= ${start}) x group by 1) m on m.day = d
    left join (select date_trunc('day', created_at) as day, count(*) as n from profiles where created_at >= ${start} group by 1) u on u.day = d order by d`, [days]);
  const todo = (await db.one(`select
      (select count(*) from reports where status = 'open') as reports, (select count(*) from alerts where resolved_at is null) as alerts,
      (select count(*) from payments where refund_state = 'failed') as "failedRefunds", (select count(*) from payments where refund_state in ('needed','sent')) as "openRefunds",
      (select count(*) from ledger where kind = 'withdrawal' and status = 'pending' and transfer_sent_at is not null and created_at < now() - interval '1 hour') as "slowWithdrawals",
      (select count(*) from ledger where kind = 'withdrawal' and status = 'pending') as "openWithdrawals",
      (select count(*) from unclaimed_prizes where claimed_by is null) as "unclaimedPrizes", (select count(*) from campaigns where status = 'ended' and not on_hold) as "inReview",
      (select count(*) from campaigns where on_hold and status <> 'settled') as "onHold", (select count(*) from campaigns where status in ('live','paused') and ends_at > now()) as live, (select count(*) from campaigns where status = 'scheduled') as scheduled`))!;
  const owed = (await db.one(`select (select coalesce(sum(amount), 0) from ledger where status = 'paid')::bigint as wallets, (select coalesce(sum(amount), 0) from unclaimed_prizes where claimed_by is null)::bigint as unclaimed,
      (select coalesce(sum(p.amount * (100 - c.platform_fee_pct) / 100), 0) from payments p join campaigns c on c.id = p.campaign_id where ${GOOD} and c.status in ('live','paused','ended'))::bigint as running,
      (select coalesce(sum(amount), 0) from payments where refund_state = 'needed')::bigint as refunds`))!;
  const top = await db.rows(`select c.id, c.title, c.cover_art as art, c.status, h.name as host, sum(p.amount)::bigint as gross, sum(p.votes)::int as votes from payments p join campaigns c on c.id = p.campaign_id join profiles h on h.id = c.organiser_id
    where ${GOOD} and p.confirmed_at >= ${start} group by c.id, h.name order by gross desc limit 5`, [days]);
  res.json({ days, money, votes, people, daily, todo, owed: { ...owed, paystack: await paystackBalance() }, top });
});
admin.get('/search', limit(120), async (req, res) => {
  const { q } = parse(pageQuery, req.query);
  if (q.length < 2) return void res.json({ campaigns: [], people: [], payments: [] });
  const l = like(q);
  const [campaigns, people, payments] = [
    await db.rows(`select c.id, c.title as name, c.status as detail from campaigns c where c.title ilike $1 or exists (select 1 from contestants k where k.campaign_id = c.id and (k.code ilike $1 or k.name ilike $1)) order by c.created_at desc limit 6`, [l]),
    await db.rows(`select id, name, email as detail from profiles where deleted_at is null and (name ilike $1 or email ilike $1 or phone ilike $1) order by created_at desc limit 6`, [l]),
    await db.rows(`select reference as id, reference as name, email as detail from payments where reference ilike $1 or email ilike $1 order by created_at desc limit 6`, [l]),
  ];
  res.json({ campaigns, people, payments });
});
admin.get('/system', async (_req, res) => {
  const jobs = await db.rows('select name, last_run as "lastRun", last_ok as "lastOk", error from job_runs order by name');
  res.json({
    jobs: jobs.map((j) => ({ ...j, minutes: JOB_MINUTES[j.name] ?? 60 })), balance: await paystackBalance(), paystackMode: config.paystackKey.startsWith('sk_live') ? 'live' : 'test', jobsHere: config.runJobs,
    startedAt: new Date(Date.now() - process.uptime() * 1000), alerts: await db.rows('select id, event, ref, data, times, first_at as "firstAt", last_at as "lastAt" from alerts where resolved_at is null order by last_at desc limit 100'),
  });
});
admin.post('/alerts/:id/resolve', async (req, res) => {
  await transaction(async (tx) => {
    const a = await tx.one('update alerts set resolved_at = now() where id = $1 and resolved_at is null returning id, event', [idParam(req, 'alert')]);
    if (a) await record(tx, req, { action: 'alert.resolve', type: 'alert', id: a.id, name: a.event });
  });
  res.status(204).end();
});

/* ---------- Campaigns ---------- */
const CAMPAIGN = `c.id, c.title, c.type, c.topic, c.status, c.on_hold as "onHold", c.cover_art as art, c.cover_image_url as "imageUrl", c.starts_at as "startsAt", c.ends_at as "endsAt", c.vote_model as "voteModel", c.featured_until as "featuredUntil",
  c.created_at as "createdAt", h.id as "hostId", h.name as host, coalesce(k.votes, 0)::int as votes, coalesce(k.n, 0)::int as entries, (coalesce(k.votes, 0) * c.vote_price)::bigint as gross, (select count(*) from reports r where r.status = 'open' and (r.target_id = c.id or r.target_id in (select id from contestants where campaign_id = c.id))) as reports`;
const CAMPAIGN_FROM = `from campaigns c join profiles h on h.id = c.organiser_id left join lateral (select sum(votes) as votes, count(*) as n from contestants x where x.campaign_id = c.id and x.status = 'approved') k on true`;
admin.get('/campaigns', async (req, res) => {
  const q = parse(pageQuery.extend({ status: z.enum(['draft', 'scheduled', 'live', 'paused', 'ended', 'settled', 'cancelled', 'hold']).optional(), sort: z.enum(['newest', 'income', 'votes', 'ending']).default('newest') }), req.query), f = filter();
  if (q.q) f.add(`(c.title ilike ? or h.name ilike ? or h.email ilike ? or exists (select 1 from contestants x where x.campaign_id = c.id and (x.name ilike ? or x.code ilike ?)))`, like(q.q));
  if (q.status === 'hold') f.raw(`c.on_hold and c.status <> 'settled'`); else if (q.status) f.add('c.status = ?', q.status);
  res.json(await list(CAMPAIGN, CAMPAIGN_FROM, f, { newest: 'c.created_at desc', income: 'gross desc, c.created_at desc', votes: 'votes desc, c.created_at desc', ending: 'c.ends_at' }[q.sort], q.page));
});
admin.get('/campaigns/:id', async (req, res) => {
  const id = idParam(req, 'campaign');
  const c = await db.one(`select ${CAMPAIGN}, c.description, c.rules, c.admin_note as note, c.results_visibility as visibility, c.applications_open as "applicationsOpen", c.extra_prizes as "extraPrizes", c.vote_price as "votePrice", c.platform_fee_pct as "feePct", c.settled_at as "settledAt",
    h.email as "hostEmail", h.verified as "hostVerified", h.avatar_url as "hostAvatar" ${CAMPAIGN_FROM} where c.id = $1`, [id]);
  if (!c) throw notFound('campaign');
  const row = (await db.one<CampaignRow>('select * from campaigns where id = $1', [id]))!, split = splitOf(row), price = row.vote_model === 'paid' ? row.vote_price : 0;
  const people = await db.rows<ContestantRow & { account: string | null }>('select k.*, p.name as account from contestants k left join profiles p on p.id = k.user_id where k.campaign_id = $1 order by k.created_at, k.id', [id]);
  const categories = (await db.rows('select id, name from categories where campaign_id = $1 order by position, id', [id])).map((cat) => {
    const own = people.filter((k) => k.category_id === cat.id), ranked = rankByVotes(own.filter((k) => k.status === 'approved')), total = ranked.reduce((n, k) => n + k.votes, 0), prizes = prizesFor(total * price, split, ranked);
    const show = (k: ContestantRow & { account: string | null }, rank: number | null) => ({ id: k.id, name: k.name, tagline: k.tagline, code: k.code, photoUrl: k.photo_url, status: k.status, votes: k.votes, rank, prize: prizes[k.id] ?? 0, userId: k.user_id, account: k.account });
    return { ...cat, votes: total, contestants: [...ranked.map((k) => show(k, k.rank)), ...own.filter((k) => k.status !== 'approved').map((k) => show(k, null))] };
  });
  const money = (await db.one(`select count(*) filter (where status = 'success' and refund_state is null) as payments, count(distinct lower(email)) filter (where status = 'success' and refund_state is null) as supporters,
    coalesce(sum(amount) filter (where refund_state is not null), 0)::bigint as refunded, count(*) filter (where status = 'pending') as pending from payments where campaign_id = $1`, [id]))!;
  const reports = await db.rows(`select r.id, r.reason, r.detail, r.status, r.created_at as "createdAt", k.name as contestant from reports r left join contestants k on k.id = r.target_id where r.target_id = $1 or k.campaign_id = $1 order by r.created_at desc limit 50`, [id]);
  res.json({ ...c, shownStatus: statusOf(row), split, hostShare: organiserCut(c.gross, split), categories, money, reports, history: await history('campaign', id) });
});
const history = (type: string, id: string) => db.rows(`select l.id, l.action, l.reason, l.target_name as "targetName", l.created_at as "createdAt", p.name as admin from admin_log l left join profiles p on p.id = l.admin_id where l.target_type = $1 and l.target_id = $2 order by l.id desc limit 30`, [type, id]);

const lockCampaign = async (tx: Tx, id: string) => { const c = await tx.one<CampaignRow>('select * from campaigns where id = $1 for no key update', [id]); if (!c) throw notFound('campaign'); return c; };
const CAMPAIGN_ACTIONS = { hold: 'support', release: 'manager', pause: 'manager', resume: 'manager', cancel: 'manager', settle: 'manager', feature: 'manager', unfeature: 'manager' } as const;
for (const [action, role] of Object.entries(CAMPAIGN_ACTIONS)) admin.post(`/campaigns/:id/${action}`, needs(role), async (req, res) => {
  const id = idParam(req, 'campaign'), needsReason = ['hold', 'pause', 'cancel'].includes(action), reason = needsReason ? parse(why, req.body).reason : String(req.body?.reason ?? '').slice(0, 500);
  const days = action === 'feature' ? parse(z.object({ days: z.number().int().min(1, 'Choose at least one day.').max(60, 'Choose up to 60 days.') }), req.body).days : 0;
  await transaction(async (tx) => {
    const c = await lockCampaign(tx, id), now = statusOf(c), set = (sql: string, ...v: unknown[]) => tx.rows(`update campaigns set ${sql} where id = $1`, [id, ...v]);
    const tell = (title: string, body: string) => notify(tx, [{ userId: c.organiser_id, kind: 'campaign', title, body, href: `/manage/${id}` }]);
    switch (action) {
      case 'hold':
        if (['draft', 'settled', 'cancelled'].includes(c.status)) throw bad('There is no payout left to hold.');
        await set('on_hold = true'); await tell('Payout on hold', `Our team is checking ${c.title}. Voting goes on, but prizes wait until we are done.`); break;
      case 'release': await set('on_hold = false'); await tell('Payout released', `The check of ${c.title} is finished.`); break;
      case 'pause': if (now !== 'live') throw bad('Only a live campaign can be paused.'); await set(`status = 'paused'`); await tell('Voting paused', `Our team paused voting in ${c.title}.`); break;
      case 'resume': if (now !== 'paused') throw bad('This campaign is not paused.'); await set(`status = 'live'`); await tell('Voting resumed', `Voting is open again in ${c.title}.`); break;
      case 'cancel':
        if (['draft', 'settled', 'cancelled'].includes(c.status)) throw bad('This campaign can no longer be cancelled.');
        await cancelCampaign(tx, c); await tell('Campaign cancelled', `Our team cancelled ${c.title}. Paid votes are refunded.`); break;
      case 'settle': {
        if (now !== 'ended') throw bad('Winners can be paid after voting closes.');
        if (c.status !== 'ended') throw conflict('counting', 'The last payments are still being counted. Try again in a few minutes.');
        const said = await settle(tx, id);
        if (said === 'on_hold') throw conflict('on_hold', 'Release the hold first.');
        if (said !== 'settled') throw bad('This campaign has already been paid.');
        break;
      }
      case 'feature': if (!['live', 'scheduled'].includes(now)) throw bad('Only live and scheduled campaigns can be in the spotlight.'); await set(`featured_until = now() + $2 * interval '1 day'`, days); break;
      case 'unfeature': await set('featured_until = null'); break;
    }
    await record(tx, req, { action: `campaign.${action}`, type: 'campaign', id, name: c.title, reason, detail: days ? { days } : {} });
  });
  res.status(204).end();
});
admin.patch('/campaigns/:id', needs('support'), async (req, res) => {
  const id = idParam(req, 'campaign'), b = parse(z.object({ note: z.string().trim().max(2000), title: z.string().trim().min(4, 'The title needs at least 4 characters.').max(70), description: z.string().trim().max(600), rules: z.string().trim().max(2000), reason: z.string().trim().max(500) }).partial(), req.body);
  const text = b.title !== undefined || b.description !== undefined || b.rules !== undefined;
  if (text) { await new Promise<void>((ok, no) => needs('manager')(req, res, (e?: unknown) => (e ? no(e) : ok()))); parse(why, req.body); }
  await transaction(async (tx) => {
    const c = await lockCampaign(tx, id);
    await tx.rows('update campaigns set admin_note = coalesce($2, admin_note), title = coalesce($3, title), description = coalesce($4, description), rules = coalesce($5, rules) where id = $1', [id, b.note ?? null, b.title ?? null, b.description ?? null, b.rules ?? null]);
    await record(tx, req, { action: text ? 'campaign.edit' : 'campaign.note', type: 'campaign', id, name: b.title ?? c.title, reason: b.reason, detail: text ? { before: { title: c.title, description: c.description, rules: c.rules } } : {} });
    if (text) await notify(tx, [{ userId: c.organiser_id, kind: 'campaign', title: 'Your campaign text was changed', body: `Our team edited ${b.title ?? c.title}.`, href: `/manage/${id}` }]);
  });
  res.status(204).end();
});
admin.post('/contestants/:id/remove', needs('manager'), async (req, res) => {
  const id = idParam(req, 'contestant'), { reason } = parse(why, req.body);
  await transaction(async (tx) => {
    const found = await tx.one('select campaign_id from contestants where id = $1', [id]);
    if (!found) throw notFound('contestant');
    const c = await lockCampaign(tx, found.campaign_id), k = (await tx.one<ContestantRow>('select * from contestants where id = $1 for no key update', [id]))!;
    if (['settled', 'cancelled'].includes(c.status)) throw bad('This campaign is finished, so nobody can be removed.');
    if (k.status !== 'approved') throw conflict('already_decided', 'This contestant is not in the campaign.');
    await tx.rows(`update contestants set status = 'disqualified' where id = $1`, [id]);
    await tx.rows('select mark_refunds($1, $2)', [c.id, id]);
    await notify(tx, [...(k.user_id ? [{ userId: k.user_id, kind: 'campaign' as const, title: 'You were removed', body: `Our team removed you from ${c.title}. Paid votes are refunded.`, href: `/campaign/${c.id}` }] : []),
      { userId: c.organiser_id, kind: 'campaign', title: 'A contestant was removed', body: `Our team removed ${k.name} from ${c.title}.`, href: `/manage/${c.id}` }]);
    await record(tx, req, { action: 'contestant.remove', type: 'campaign', id: c.id, name: `${k.name} (${k.code})`, reason, detail: { contestant: id, votes: k.votes } });
  });
  res.status(204).end();
});

/* ---------- People ---------- */
const USER = `p.id, p.name, p.email, p.avatar_url as "avatarUrl", p.verified, p.suspended_at as "suspendedAt", p.points, p.created_at as "createdAt", wallet_balance(p.id) as balance,
  (select count(*) from campaigns c where c.organiser_id = p.id and c.status <> 'draft') as hosted, (select coalesce(sum(votes), 0) from payments x where x.user_id = p.id and x.status = 'success' and x.refund_state is null)::int as votes`;
admin.get('/users', async (req, res) => {
  const q = parse(pageQuery.extend({ show: z.enum(['hosts', 'verified', 'suspended', 'balance']).optional() }), req.query), f = filter();
  f.raw('p.deleted_at is null');
  if (q.q) f.add('(p.name ilike ? or p.email ilike ? or p.phone ilike ? or p.referral_code ilike ?)', like(q.q));
  if (q.show) f.raw({ hosts: `exists (select 1 from campaigns c where c.organiser_id = p.id and c.status <> 'draft')`, verified: 'p.verified', suspended: 'p.suspended_at is not null', balance: 'wallet_balance(p.id) > 0' }[q.show]);
  res.json(await list(USER, 'from profiles p', f, 'p.created_at desc', q.page));
});
admin.get('/users/:id', async (req, res) => {
  const id = idParam(req, 'account');
  const u = await db.one(`select ${USER}, p.phone, p.bio, p.streak, p.referral_code as "referralCode", p.admin_note as note, p.deleted_at as "deletedAt", (select count(*) from profiles r where r.referred_by = p.id) as referred from profiles p where p.id = $1`, [id]);
  if (!u) throw notFound('account');
  const a = await db.one('select method, provider, number, name, changed_at as "changedAt" from payout_accounts where user_id = $1', [id]);
  // Support staff do not need full account numbers.
  if (a && req.role === 'support') a.number = '•'.repeat(6) + a.number.slice(-4);
  res.json({
    ...u, payout: a ?? null, role: (await db.one('select role from admins where user_id = $1', [id]))?.role ?? null,
    campaigns: await db.rows(`select ${CAMPAIGN} ${CAMPAIGN_FROM} where c.organiser_id = $1 order by c.created_at desc limit 50`, [id]),
    entries: await db.rows(`select k.id, k.name, k.code, k.status, k.votes, c.id as "campaignId", c.title, c.status as "campaignStatus" from contestants k join campaigns c on c.id = k.campaign_id where k.user_id = $1 order by k.created_at desc limit 50`, [id]),
    ledger: await db.rows(`select id, kind, title, detail, amount, status, created_at as "createdAt" from ledger where user_id = $1 order by created_at desc limit 100`, [id]),
    payments: await db.rows(`select ${PAYMENT} ${PAYMENT_FROM} where p.user_id = $1 order by p.created_at desc limit 50`, [id]), history: await history('user', id),
  });
});
const lockUser = async (tx: Tx, id: string) => { const u = await tx.one('select * from profiles where id = $1 and deleted_at is null for no key update', [id]); if (!u) throw notFound('account'); return u; };
for (const action of ['verify', 'unverify', 'suspend', 'unsuspend'] as const) admin.post(`/users/:id/${action}`, needs('manager'), async (req, res) => {
  const id = idParam(req, 'account'), reason = action === 'suspend' ? parse(why, req.body).reason : String(req.body?.reason ?? '').slice(0, 500);
  await transaction(async (tx) => {
    const u = await lockUser(tx, id);
    if (action === 'suspend') {
      if (id === req.userId) throw bad('You cannot pause your own account.');
      if (config.admins.has(id) || config.adminEmails.includes(u.email.toLowerCase()) || await tx.one('select 1 as ok from admins where user_id = $1', [id])) throw bad('Take this person off the admin team first.');
    }
    await tx.rows(`update profiles set ${{ verify: 'verified = true', unverify: 'verified = false', suspend: 'suspended_at = now()', unsuspend: 'suspended_at = null' }[action]} where id = $1`, [id]);
    if (action === 'verify') await notify(tx, [{ userId: id, kind: 'campaign', title: 'You are verified', body: 'Your campaigns now show the verified badge.', href: '/profile' }]);
    await record(tx, req, { action: `user.${action}`, type: 'user', id, name: u.name, reason });
  });
  res.status(204).end();
});
admin.post('/users/:id/points', needs('manager'), async (req, res) => {
  const id = idParam(req, 'account'), { reason, amount } = parse(why.extend({ amount: z.number('Enter a number of points.').int('Enter a whole number.').min(-100000).max(100000).refine((n) => n !== 0, 'Enter a number of points.') }), req.body);
  await transaction(async (tx) => {
    const u = await lockUser(tx, id);
    if (u.points + amount < 0) throw bad(`This person only has ${u.points} points.`);
    await tx.rows('update profiles set points = points + $2 where id = $1', [id, amount]);
    if (amount > 0) await notify(tx, [{ userId: id, kind: 'reward', title: `You got ${amount} points`, body: reason, href: '/rewards' }]);
    await record(tx, req, { action: 'user.points', type: 'user', id, name: u.name, reason, detail: { amount } });
  });
  res.status(204).end();
});
const message = z.object({ title: z.string().trim().min(3, 'Write a title.').max(60, 'Keep the title under 60 characters.'), body: z.string().trim().min(3, 'Write a message.').max(300, 'Keep the message under 300 characters.') });
admin.post('/users/:id/message', needs('support'), limit(30), async (req, res) => {
  const id = idParam(req, 'account'), b = parse(message, req.body);
  await transaction(async (tx) => {
    const u = await lockUser(tx, id);
    await notify(tx, [{ userId: id, kind: 'campaign', title: b.title, body: b.body, href: '/notifications' }]);
    await record(tx, req, { action: 'user.message', type: 'user', id, name: u.name, reason: `${b.title}: ${b.body}` });
  });
  res.status(204).end();
});
admin.patch('/users/:id', async (req, res) => {
  const id = idParam(req, 'account'), { note } = parse(z.object({ note: z.string().trim().max(2000) }), req.body);
  await transaction(async (tx) => { const u = await lockUser(tx, id); await tx.rows('update profiles set admin_note = $2 where id = $1', [id, note]); await record(tx, req, { action: 'user.note', type: 'user', id, name: u.name }); });
  res.status(204).end();
});

/* ---------- Payments and refunds ---------- */
const PAYMENT = `p.reference, p.status, p.refund_state as "refundState", p.amount, p.votes, p.email, p.voter_name as "voterName", p.anonymous, p.user_id as "userId", p.created_at as "createdAt", p.confirmed_at as "confirmedAt",
  k.name as contestant, k.code, c.id as "campaignId", c.title as campaign, c.status as "campaignStatus"`;
const PAYMENT_FROM = `from payments p join contestants k on k.id = p.contestant_id join campaigns c on c.id = p.campaign_id`;
const paymentQuery = pageQuery.extend({ status: z.enum(['success', 'pending', 'failed', 'cancelled', 'refunds', 'refund_failed']).optional(), campaign: z.uuid().optional() });
function paymentFilter(q: z.output<typeof paymentQuery>) {
  const f = filter();
  if (q.q) f.add('(p.reference ilike ? or p.email ilike ? or p.voter_phone ilike ? or k.name ilike ? or k.code ilike ?)', like(q.q));
  if (q.campaign) f.add('p.campaign_id = ?', q.campaign);
  if (q.status === 'refunds') f.raw('p.refund_state is not null'); else if (q.status === 'refund_failed') f.raw(`p.refund_state = 'failed'`);
  else if (q.status) { f.add('p.status = ?', q.status); if (q.status === 'success') f.raw('p.refund_state is null'); }
  return f;
}
admin.get('/payments', async (req, res) => { const q = parse(paymentQuery, req.query); res.json(await list(PAYMENT, PAYMENT_FROM, paymentFilter(q), 'p.created_at desc', q.page)); });
admin.get('/payments/:reference', async (req, res) => {
  const p = await db.one(`select ${PAYMENT}, p.voter_phone as "voterPhone", p.paystack_id as "paystackId", p.checked_at as "checkedAt", p.refund_attempt_at as "refundAttemptAt", u.name as account ${PAYMENT_FROM} left join profiles u on u.id = p.user_id where p.reference = $1`, [String(req.params.reference)]);
  if (!p) throw notFound('payment');
  res.json({ ...p, history: await history('payment', p.reference) });
});
admin.post('/payments/:reference/check', needs('support'), async (req, res) => {
  const ref = String(req.params.reference), p = await db.one('select status from payments where reference = $1', [ref]);
  if (!p) throw notFound('payment');
  if (p.status !== 'success') await checkPayment(ref);
  res.json(await db.one('select status, refund_state as "refundState" from payments where reference = $1', [ref]));
});
admin.post('/payments/:reference/refund', needs('manager'), async (req, res) => {
  const ref = String(req.params.reference), { reason } = parse(why, req.body);
  await transaction(async (tx) => {
    const { x } = (await tx.one('select refund_payment($1) as x', [ref]))!;
    if (x === 'unknown') throw notFound('payment');
    if (x === 'settled') throw conflict('settled', 'The winners of this campaign have already been paid with this money, so it cannot be refunded here.');
    if (x === 'not_refundable') throw conflict('not_refundable', 'There is nothing to refund, or a refund is already on its way.');
    await record(tx, req, { action: x === 'retry' ? 'payment.refund_again' : 'payment.refund', type: 'payment', id: ref, name: ref, reason });
  });
  res.status(204).end();
});

/* ---------- Withdrawals and prizes ---------- */
const WITHDRAWAL = `l.id, -l.amount as amount, l.status, l.detail, l.transfer_reference as reference, l.transfer_sent_at as "sentAt", l.created_at as "createdAt", p.id as "userId", p.name, p.email, p.verified, p.suspended_at as "suspendedAt"`;
const WITHDRAWAL_FROM = `from ledger l join profiles p on p.id = l.user_id`;
const withdrawalQuery = pageQuery.extend({ status: z.enum(['pending', 'paid', 'failed', 'cancelled']).optional() });
function withdrawalFilter(q: z.output<typeof withdrawalQuery>) {
  const f = filter(); f.raw(`l.kind = 'withdrawal'`);
  if (q.q) f.add('(p.name ilike ? or p.email ilike ? or l.transfer_reference ilike ? or l.detail ilike ?)', like(q.q));
  if (q.status) f.add('l.status = ?', q.status);
  return f;
}
admin.get('/withdrawals', async (req, res) => { const q = parse(withdrawalQuery, req.query); res.json(await list(WITHDRAWAL, WITHDRAWAL_FROM, withdrawalFilter(q), 'l.created_at desc', q.page)); });
admin.post('/withdrawals/:id/check', needs('support'), async (req, res) => {
  // Claims the row like the job does, so both cannot send it at the same time.
  const l = await db.one(`update ledger set transfer_sent_at = now() where id = $1 and kind = 'withdrawal' and status = 'pending' and transfer_sent_at < now() - interval '1 minute' returning id, user_id, amount, transfer_reference`, [idParam(req, 'withdrawal')]);
  if (l) await checkTransfer(l);
  const now = await db.one(`select status from ledger where id = $1 and kind = 'withdrawal'`, [idParam(req, 'withdrawal')]);
  if (!now) throw notFound('withdrawal');
  res.json(now);
});
admin.post('/withdrawals/:id/cancel', needs('manager'), async (req, res) => {
  const id = idParam(req, 'withdrawal'), { reason } = parse(why, req.body);
  await transaction(async (tx) => {
    const l = await tx.one(`update ledger set status = 'cancelled' where id = $1 and kind = 'withdrawal' and status = 'pending' and transfer_sent_at is null returning user_id, amount`, [id]);
    if (!l) throw conflict('already_sent', 'This withdrawal has already been sent to Paystack.');
    await notify(tx, [{ userId: l.user_id, kind: 'money', title: 'Withdrawal stopped', body: `${cedis(l.amount)} is back in your balance. Contact support if you have questions.`, href: '/wallet' }]);
    await record(tx, req, { action: 'withdrawal.cancel', type: 'withdrawal', id, name: cedis(l.amount), reason });
  });
  res.status(204).end();
});
/** Winners the host typed in have no account, so their prize waits here. */
admin.get('/unclaimed-prizes', async (req, res) => {
  const q = parse(pageQuery.extend({ show: z.enum(['waiting', 'given']).default('waiting') }), req.query), f = filter();
  f.raw(q.show === 'waiting' ? 'u.claimed_by is null' : 'u.claimed_by is not null');
  if (q.q) f.add('(k.name ilike ? or k.code ilike ? or c.title ilike ?)', like(q.q));
  res.json(await list(`u.contestant_id as id, u.amount, u.created_at as "createdAt", k.name, k.code, k.photo_url as "photoUrl", c.id as "campaignId", c.title as campaign, h.id as "hostId", h.name as host, h.email as "hostEmail", h.phone as "hostPhone", w.id as "winnerId", w.name as winner`,
    `from unclaimed_prizes u join contestants k on k.id = u.contestant_id join campaigns c on c.id = u.campaign_id join profiles h on h.id = c.organiser_id left join profiles w on w.id = u.claimed_by`, f, 'u.created_at desc', q.page));
});
/** Call this after you have confirmed with the host that this person is the winner. */
admin.post('/unclaimed-prizes/:id/assign', needs('manager'), async (req, res) => {
  const { email } = parse(z.object({ email: z.email('Enter the email the winner signs in with.') }), req.body), id = idParam(req, 'prize');
  await transaction(async (tx) => {
    const p = await tx.one('select u.*, c.title, k.name from unclaimed_prizes u join campaigns c on c.id = u.campaign_id join contestants k on k.id = u.contestant_id where u.contestant_id = $1 and u.claimed_by is null for no key update of u', [id]);
    if (!p) throw notFound('prize');
    const u = await tx.one('select id, name from profiles where lower(email) = lower($1) and deleted_at is null', [email]);
    if (!u) throw bad('Nobody has signed in with that email yet. Ask the winner to sign in to the app first.');
    // Same rank rule as the payout itself.
    const { r } = (await tx.one(`select r from (select id, rank() over (partition by category_id order by votes desc) as r from contestants where campaign_id = $1 and status = 'approved') x where id = $2`, [p.campaign_id, id]))!;
    await tx.rows('update unclaimed_prizes set claimed_by = $2 where contestant_id = $1', [id, u.id]);
    await tx.rows('update contestants set user_id = $2 where id = $1', [id, u.id]);
    await tx.rows(`insert into ledger (user_id, kind, title, detail, amount, campaign_id, contestant_id) values ($1,'prize',$2,$3,$4,$5,$6)`, [u.id, `${['First', 'Second', 'Third'][r - 1]} place prize`, p.title, p.amount, p.campaign_id, id]);
    await notify(tx, [{ userId: u.id, kind: 'money', title: 'Prize paid', body: `${cedis(p.amount)} from ${p.title} is in your wallet.`, href: '/wallet' }]);
    await record(tx, req, { action: 'prize.assign', type: 'user', id: u.id, name: `${cedis(p.amount)} to ${u.name}`, reason: `${p.name}, ${p.title}` });
  });
  res.status(204).end();
});

/* ---------- Reports and announcements ---------- */
admin.get('/reports', async (req, res) => {
  const q = parse(pageQuery.extend({ status: z.enum(['open', 'closed']).default('open') }), req.query), f = filter();
  f.add('r.status = ?', q.status);
  if (q.q) f.add('(r.reason ilike ? or r.detail ilike ? or c.title ilike ?)', like(q.q));
  res.json(await list(`r.id, r.target_type as "targetType", r.reason, r.detail, r.status, r.resolution, r.created_at as "createdAt", r.closed_at as "closedAt", c.id as "campaignId", c.title as campaign, c.status as "campaignStatus", c.on_hold as "onHold", k.name as contestant, u.id as "reporterId", u.name as reporter,
    (select count(*) from reports o where o.target_id = r.target_id) as same`, `from reports r left join contestants k on r.target_type = 'contestant' and k.id = r.target_id left join campaigns c on c.id = coalesce(k.campaign_id, r.target_id) left join profiles u on u.id = r.reporter_id`, f, q.status === 'open' ? 'r.created_at' : 'r.closed_at desc nulls last', q.page));
});
admin.post('/reports/:id/close', async (req, res) => {
  const id = idParam(req, 'report'), { resolution } = parse(z.object({ resolution: z.string('Write what you decided.').trim().min(3, 'Write what you decided.').max(500) }), req.body);
  await transaction(async (tx) => {
    const r = await tx.one(`update reports set status = 'closed', resolution = $2, closed_at = now() where id = $1 and status = 'open' returning reason`, [id, resolution]);
    if (!r) throw conflict('already_closed', 'Someone has already closed this report.');
    await record(tx, req, { action: 'report.close', type: 'report', id, name: r.reason, reason: resolution });
  });
  res.status(204).end();
});
admin.post('/reports/:id/reopen', async (req, res) => {
  const id = idParam(req, 'report');
  await transaction(async (tx) => { const r = await tx.one(`update reports set status = 'open', closed_at = null where id = $1 and status = 'closed' returning reason`, [id]); if (r) await record(tx, req, { action: 'report.reopen', type: 'report', id, name: r.reason }); });
  res.status(204).end();
});
const AUDIENCE = {
  everyone: 'true', hosts: `exists (select 1 from campaigns c where c.organiser_id = p.id and c.status <> 'draft')`,
  contestants: `exists (select 1 from contestants k where k.user_id = p.id and k.status = 'approved')`, live: `exists (select 1 from contestants k join campaigns c on c.id = k.campaign_id where k.user_id = p.id and k.status = 'approved' and c.status = 'live')`,
};
const audience = z.enum(['everyone', 'hosts', 'contestants', 'live'], 'Choose who gets it.');
admin.get('/announcements', async (req, res) => {
  const { page } = parse(pageQuery, req.query), sizes: Record<string, number> = {};
  for (const [k, sql] of Object.entries(AUDIENCE)) sizes[k] = (await db.one(`select count(*) as n from profiles p where p.deleted_at is null and p.suspended_at is null and ${sql}`))!.n;
  res.json({ ...(await list(`a.id, a.title, a.body, a.href, a.audience, a.people, a.created_at as "createdAt", p.name as admin`, 'from announcements a left join profiles p on p.id = a.created_by', filter(), 'a.created_at desc', page)), sizes });
});
admin.post('/announcements', needs('manager'), limit(5), async (req, res) => {
  const b = parse(message.extend({ audience, href: z.string().trim().max(200).refine((h) => h === '' || /^\/[a-z0-9\-/]*$/i.test(h), 'The link must be a page in the app, such as /explore.').default('') }), req.body);
  const people = await transaction(async (tx) => {
    const got = await tx.rows(`insert into notifications (user_id, kind, title, body, href) select p.id, 'campaign', $1, $2, $3 from profiles p where p.deleted_at is null and p.suspended_at is null and ${AUDIENCE[b.audience]} returning user_id`, [b.title, b.body, b.href || null]);
    const { id } = (await tx.one('insert into announcements (title, body, href, audience, people, created_by) values ($1,$2,$3,$4,$5,$6) returning id', [b.title, b.body, b.href || null, b.audience, got.length, req.userId]))!;
    await record(tx, req, { action: 'announcement.send', type: 'announcement', id, name: b.title, detail: { audience: b.audience, people: got.length } });
    tx.after(async () => { for (let i = 0; i < got.length; i += 1000) await push(got.slice(i, i + 1000).map((g) => ({ userId: g.user_id, kind: 'campaign', title: b.title, body: b.body, href: b.href || '/notifications' }))); });
    return got.length;
  });
  res.status(201).json({ people });
});

/* ---------- Settings, team and activity ---------- */
const settings = async () => ({ ...(await getConfig()), ...(await db.one('select payments_paused as "paymentsPaused", withdrawals_paused as "withdrawalsPaused" from app_config'))! });
admin.get('/config', async (_req, res) => void res.json(await settings()));
/** New prices and fees apply to campaigns published from now on. */
admin.patch('/config', needs('owner'), async (req, res) => {
  const b = parse(z.object({
    votePrice: z.number().int().min(10, 'A vote costs at least GH₵0.10.').max(1_000_000), platformFeePct: z.number().int().min(0, 'The fee cannot be below 0%.').max(50, 'The fee can be up to 50%.'), minWithdrawal: z.number().int().min(100, 'The smallest withdrawal is at least GH₵1.').max(10_000_000),
    maxVotesPerPayment: z.number().int().min(1).max(100000, 'Allow up to 100,000 votes in one payment.'), disputeWindowHours: z.number().int().min(0).max(720, 'The review time can be up to 720 hours.'), paymentsPaused: z.boolean(), withdrawalsPaused: z.boolean(),
  }).partial(), req.body), before = await settings();
  await transaction(async (tx) => {
    await tx.rows(`update app_config set vote_price = coalesce($1, vote_price), platform_fee_pct = coalesce($2, platform_fee_pct), min_withdrawal = coalesce($3, min_withdrawal), max_votes_per_payment = coalesce($4, max_votes_per_payment), dispute_window_hours = coalesce($5, dispute_window_hours),
      payments_paused = coalesce($6, payments_paused), withdrawals_paused = coalesce($7, withdrawals_paused)`, [b.votePrice ?? null, b.platformFeePct ?? null, b.minWithdrawal ?? null, b.maxVotesPerPayment ?? null, b.disputeWindowHours ?? null, b.paymentsPaused ?? null, b.withdrawalsPaused ?? null]);
    const changed = Object.fromEntries(Object.entries(b).filter(([k, v]) => v !== before[k as keyof typeof before]).map(([k, v]) => [k, { from: before[k as keyof typeof before], to: v }]));
    if (Object.keys(changed).length) await record(tx, req, { action: 'settings.change', type: 'settings', id: 'settings', name: Object.keys(changed).join(', '), detail: changed });
  });
  res.json(await settings());
});
admin.get('/team', async (_req, res) => {
  const fixed = await db.rows(`select id, name, email, avatar_url as "avatarUrl", 'owner' as role, true as fixed, created_at as "createdAt" from profiles where deleted_at is null and (id::text = any($1) or lower(email) = any($2))`, [[...config.admins], config.adminEmails]);
  const added = await db.rows(`select p.id, p.name, p.email, p.avatar_url as "avatarUrl", a.role, false as fixed, a.created_at as "createdAt", b.name as "addedBy" from admins a join profiles p on p.id = a.user_id left join profiles b on b.id = a.added_by where not (p.id = any($1)) order by a.created_at`, [fixed.map((f) => f.id)]);
  res.json([...fixed, ...added]);
});
admin.post('/team', needs('owner'), async (req, res) => {
  const b = parse(z.object({ email: z.email('Enter the email this person signs in with.'), role: z.enum(['owner', 'manager', 'support']) }), req.body);
  await transaction(async (tx) => {
    const u = await tx.one('select id, name, suspended_at from profiles where lower(email) = lower($1) and deleted_at is null', [b.email]);
    if (!u) throw bad('Nobody has signed in with that email yet. Ask them to sign in to the app or this dashboard once, then add them.');
    if (u.suspended_at) throw bad('This account is paused. Turn it back on first.');
    if (u.id === req.userId) throw bad('Someone else has to change your role.');
    await tx.rows('insert into admins (user_id, role, added_by) values ($1,$2,$3) on conflict (user_id) do update set role = $2', [u.id, b.role, req.userId]);
    await record(tx, req, { action: 'team.set', type: 'user', id: u.id, name: u.name, detail: { role: b.role } });
  });
  res.status(204).end();
});
admin.delete('/team/:id', needs('owner'), async (req, res) => {
  const id = idParam(req, 'person');
  if (id === req.userId) throw bad('You cannot remove yourself.');
  await transaction(async (tx) => {
    const a = await tx.one('delete from admins a using profiles p where a.user_id = $1 and p.id = a.user_id returning p.name', [id]);
    if (!a) throw bad('Owners from the server settings can only be removed there.');
    await record(tx, req, { action: 'team.remove', type: 'user', id, name: a.name });
  });
  res.status(204).end();
});
admin.get('/activity', async (req, res) => {
  const q = parse(pageQuery.extend({ admin: z.uuid().optional(), type: z.enum(['campaign', 'user', 'payment', 'withdrawal', 'report', 'announcement', 'settings', 'alert']).optional() }), req.query), f = filter();
  if (q.q) f.add('(l.target_name ilike ? or l.reason ilike ? or l.action ilike ? or p.name ilike ?)', like(q.q));
  if (q.admin) f.add('l.admin_id = ?', q.admin);
  if (q.type) f.add('l.target_type = ?', q.type);
  res.json(await list(`l.id, l.action, l.target_type as "targetType", l.target_id as "targetId", l.target_name as "targetName", l.reason, l.detail, l.created_at as "createdAt", p.id as "adminId", p.name as admin, p.avatar_url as "avatarUrl"`, 'from admin_log l left join profiles p on p.id = l.admin_id', f, 'l.id desc', q.page, 50));
});

/* ---------- CSV files ---------- */
const cell = (v: unknown) => {
  let s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v);
  // A name that starts like a formula would run as one when the file is opened in Excel.
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};
admin.get('/export/:kind', needs('manager'), limit(10), async (req, res) => {
  const kind = String(req.params.kind), f = filter();
  const make = {
    payments: () => { const p = paymentFilter(parse(paymentQuery, req.query)); return db.rows(`select p.created_at as date, p.confirmed_at as confirmed, p.reference, (p.amount / 100.0)::text as "amount GHS", p.votes, p.status, p.refund_state as refund, p.email, k.name as contestant, k.code, c.title as campaign ${PAYMENT_FROM} where ${p.sql} order by p.created_at desc limit 50000`, p.params); },
    withdrawals: () => { const w = withdrawalFilter(parse(withdrawalQuery, req.query)); return db.rows(`select l.created_at as date, l.transfer_reference as reference, (-l.amount / 100.0)::text as "amount GHS", l.status, l.detail as account, p.name, p.email ${WITHDRAWAL_FROM} where ${w.sql} order by l.created_at desc limit 50000`, w.params); },
    users: () => db.rows(`select p.created_at as joined, p.name, p.email, p.phone, p.verified, p.suspended_at as paused, p.points, (wallet_balance(p.id) / 100.0)::text as "balance GHS" from profiles p where p.deleted_at is null order by p.created_at desc limit 50000`),
    campaigns: () => db.rows(`select c.created_at as created, c.title, h.name as host, h.email as "host email", c.status, c.on_hold as "on hold", c.starts_at as opens, c.ends_at as closes, coalesce(k.votes, 0)::int as votes, (coalesce(k.votes, 0) * c.vote_price / 100.0)::text as "income GHS" ${CAMPAIGN_FROM} order by c.created_at desc limit 50000`),
  }[kind];
  if (!make) throw notFound('file');
  const rows = await make();
  await transaction((tx) => record(tx, req, { action: 'export', type: 'settings', id: kind, name: `${rows.length} ${kind}` }));
  const head = Object.keys(rows[0] ?? { empty: '' });
  // The mark at the start makes Excel read names and the cedi sign correctly.
  res.type('text/csv').set('Content-Disposition', `attachment; filename="abato-${kind}.csv"`).send('\uFEFF' + [head, ...rows.map((r) => head.map((h) => r[h]))].map((r) => r.map(cell).join(',')).join('\r\n'));
  log.info('export', { who: req.userId, kind, rows: rows.length });
});
