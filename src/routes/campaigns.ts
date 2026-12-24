import { Router } from 'express';
import { z } from 'zod';
import { signedIn } from '../auth.js';
import { db, transaction, type Tx } from '../db.js';
import { bad, conflict, forbidden, notFound } from '../errors.js';
import { idParam, limit, parse } from '../middleware.js';
import { cedis, notify } from '../notify.js';
import { organiserCut, splitTotal } from '../prizes.js';
import * as S from '../schemas.js';
import type { Analytics } from '../types.js';
import { CAMPAIGN_SQL, campaignRow, campaignView, contestantView, getConfig, iso, resultsView, splitOf, statusOf, summary, type CampaignRow, type ContestantRow } from '../views.js';

export const campaigns = Router();

const listQuery = z.object({
  scope: z.enum(['public', 'mine', 'saved', 'entered']).default('public'), q: z.string().trim().max(80).optional(), topic: S.topic.optional(),
  status: z.enum(['live', 'scheduled', 'ended']).optional(), sort: z.enum(['popular', 'ending', 'newest']).default('newest'),
});
campaigns.get('/campaigns', async (req, res) => {
  const q = parse(listQuery, req.query), me = req.userId ?? null, params: unknown[] = [me], where: string[] = [];
  const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replaceAll('?', `$${params.length}`)); };
  if (q.scope !== 'public' && !me) return void res.json([]);
  where.push({
    public: `c.status not in ('draft','cancelled')`, mine: 'c.organiser_id = $1',
    saved: `c.status <> 'draft' and exists (select 1 from saved_campaigns s where s.campaign_id = c.id and s.user_id = $1)`,
    entered: `c.status <> 'draft' and exists (select 1 from contestants k where k.campaign_id = c.id and k.user_id = $1 and k.status in ('pending','approved'))`,
  }[q.scope]);
  if (q.topic) add('c.topic = ?', q.topic);
  if (q.status === 'live') where.push(`c.status in ('live','paused') and c.ends_at > now()`);
  if (q.status === 'scheduled') where.push(`c.status = 'scheduled'`);
  if (q.status === 'ended') where.push(`(c.status in ('ended','settled') or (c.status in ('live','paused') and c.ends_at <= now()))`);
  if (q.q) add(`(c.title ilike ? or p.name ilike ? or exists (select 1 from contestants k where k.campaign_id = c.id and k.status = 'approved' and (k.name ilike ? or k.code ilike ?)))`, `%${q.q.replace(/[\\%_]/g, '\\$&')}%`);
  // Campaigns that hide their counts must not give them away through the order of the list.
  const order = { popular: `case when c.results_visibility = 'live' or c.status in ('ended','settled') then coalesce(k.total, 0) else 0 end desc, c.created_at desc`, ending: 'c.ends_at', newest: 'c.created_at desc' }[q.sort];
  const [rows, cfg] = [await db.rows<CampaignRow>(`${CAMPAIGN_SQL} where ${where.join(' and ')} order by ${order} limit 50`, params), await getConfig()];
  res.json(rows.map((c) => summary(c, req.userId, cfg)));
});
campaigns.get('/campaigns/:id', async (req, res) => void res.json(await campaignView(idParam(req, 'campaign'), req.userId)));
campaigns.get('/campaigns/:id/results', async (req, res) => void res.json(await resultsView(idParam(req, 'campaign'), req.userId)));

/** Locks the campaign, so two changes at once wait for each other. */
export async function lockOwned(tx: Tx, id: string, me: string): Promise<CampaignRow> {
  const c = await tx.one<CampaignRow>('select * from campaigns where id = $1 for no key update', [id]);
  if (!c || (c.status === 'draft' && c.organiser_id !== me)) throw notFound('campaign');
  if (c.organiser_id !== me) throw forbidden('Only the host can do that.');
  return c;
}

async function addContestant(tx: Tx, c: { id: string; title: string }, k: z.output<typeof S.contestant>, categoryId: string, status: 'approved' | 'pending', userId: string | null): Promise<ContestantRow> {
  const parts = c.title.toUpperCase().replace(/[^A-Z ]/g, '').split(' ').filter(Boolean);
  const prefix = (parts.map((w) => w[0]).join('') + (parts[0]?.slice(1) ?? '') + 'VTE').slice(0, 3);
  for (let i = 0; i < 60; i++) {
    const digits = i < 25 ? 3 : i < 45 ? 4 : 5, code = prefix + String(Math.floor(Math.random() * 9 * 10 ** (digits - 1)) + 10 ** (digits - 1));
    const row = await tx.one<ContestantRow>(`insert into contestants (campaign_id, category_id, user_id, name, tagline, bio, photo_url, code, status) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      on conflict (code) do nothing returning *`, [c.id, categoryId, userId, k.name, k.tagline, k.bio, k.photoUrl, code, status]);
    if (row) return row;
  }
  throw new Error(`No free code for ${prefix}`);
}

async function save(tx: Tx, me: string, b: S.CampaignBody, existing?: CampaignRow) {
  const cfg = await getConfig(tx), now = Date.now(), paid = b.voteModel === 'paid';
  const starts = b.publish && +new Date(b.startsAt) < now ? new Date(now) : new Date(b.startsAt), ends = new Date(b.endsAt);
  if (+ends <= +starts) throw bad('Voting must close after it opens.');
  if (b.publish) {
    if (+ends - +starts < 3600e3 - 60e3) throw bad('Voting must stay open for at least 1 hour.');
    if (+ends - now > 400 * 864e5) throw bad('Voting must close within 400 days.');
    if (paid && splitTotal(b.split) + cfg.platformFeePct !== 100) throw bad(`The prize split must add up to 100% with the ${cfg.platformFeePct}% platform share.`);
    for (const k of b.categories) {
      if (!k.name) throw bad('Name every category.');
      if (!b.applicationsOpen && b.contestants.filter((x) => x.categoryId === k.id).length < 2) throw bad(`Add at least 2 entries to ${k.name}.`);
    }
  }
  const status = b.publish ? (+starts <= now ? 'live' : 'scheduled') : existing?.status === 'scheduled' ? 'scheduled' : 'draft';
  const locked = status !== 'draft';
  if (locked && !b.publish) throw bad('This campaign is already published.');
  const values = [b.title, b.description, b.rules, b.type, b.topic, b.voteModel, locked && paid ? cfg.votePrice : 0, locked ? cfg.platformFeePct : 0, b.cover.art, b.cover.imageUrl, status, starts, ends,
    b.split.organiser, b.split.first, b.split.second, b.split.third, b.extraPrizes, b.resultsVisibility, b.type === 'poll' ? false : b.applicationsOpen];
  const cols = ['title', 'description', 'rules', 'type', 'topic', 'vote_model', 'vote_price', 'platform_fee_pct', 'cover_art', 'cover_image_url', 'status', 'starts_at', 'ends_at', 'split_organiser', 'split_first', 'split_second', 'split_third', 'extra_prizes', 'results_visibility', 'applications_open'];
  const id: string = existing
    ? (await tx.one(`update campaigns set ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} where id = $1 returning id`, [existing.id, ...values]))!.id
    : (await tx.one(`insert into campaigns (organiser_id, ${cols.join(', ')}) values ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}) returning id`, [me, ...values]))!.id;

  // Ids made on the phone become real ones here.
  const known = new Set((await tx.rows('select id from categories where campaign_id = $1', [id])).map((x) => x.id)), real = new Map<string, string>();
  for (const [position, k] of b.categories.entries()) {
    if (known.has(k.id)) { await tx.rows('update categories set name = $2, position = $3 where id = $1', [k.id, k.name, position]); real.set(k.id, k.id); }
    else real.set(k.id, (await tx.one('insert into categories (campaign_id, name, position) values ($1,$2,$3) returning id', [id, k.name, position]))!.id);
  }
  const old = new Set((await tx.rows(`select id from contestants where campaign_id = $1 and status = 'approved'`, [id])).map((x) => x.id)), keep: string[] = [];
  for (const k of b.contestants) {
    const cat = real.get(k.categoryId)!;
    if (k.id && old.has(k.id)) { keep.push(k.id); await tx.rows('update contestants set category_id = $2, name = $3, tagline = $4, bio = $5, photo_url = $6 where id = $1', [k.id, cat, k.name, k.tagline, k.bio, k.photoUrl]); }
    else keep.push((await addContestant(tx, { id, title: b.title }, k, cat, 'approved', null)).id);
  }
  await tx.rows(`delete from contestants where campaign_id = $1 and status = 'approved' and not (id = any($2))`, [id, keep]);
  const cats = [...real.values()];
  // An application whose category was removed moves to the first one, where the host will see it.
  await tx.rows('update contestants set category_id = $2 where campaign_id = $1 and not (category_id = any($3))', [id, cats[0], cats]);
  await tx.rows('delete from categories where campaign_id = $1 and not (id = any($2))', [id, cats]);
  return id;
}
campaigns.post('/campaigns', signedIn, limit(20), async (req, res) => {
  const b = parse(S.campaign, req.body), me = req.userId!;
  const id = await transaction((tx) => save(tx, me, b));
  res.status(201).json(await campaignView(id, me));
});
campaigns.put('/campaigns/:id', signedIn, limit(30), async (req, res) => {
  const b = parse(S.campaign, req.body), me = req.userId!, id = idParam(req, 'campaign');
  await transaction(async (tx) => {
    const c = await lockOwned(tx, id, me);
    if (!['draft', 'scheduled'].includes(c.status) || (c.status === 'scheduled' && +c.starts_at <= Date.now())) throw conflict('locked', 'Voting has started, so this can no longer change.');
    await save(tx, me, b, c);
  });
  res.json(await campaignView(id, me));
});
campaigns.patch('/campaigns/:id', signedIn, async (req, res) => {
  const b = parse(z.object({ description: z.string().trim().max(600, 'The description can have up to 600 characters.'), rules: z.string().trim().max(2000, 'The rules can have up to 2000 characters.') }).partial(), req.body), id = idParam(req, 'campaign');
  await transaction(async (tx) => { await lockOwned(tx, id, req.userId!); await tx.rows('update campaigns set description = coalesce($2, description), rules = coalesce($3, rules) where id = $1', [id, b.description ?? null, b.rules ?? null]); });
  res.json(await campaignView(id, req.userId));
});
campaigns.delete('/campaigns/:id', signedIn, async (req, res) => {
  const id = idParam(req, 'campaign');
  await transaction(async (tx) => {
    if ((await lockOwned(tx, id, req.userId!)).status !== 'draft') throw bad('Only drafts can be deleted.');
    await tx.rows('delete from contestants where campaign_id = $1', [id]);
    await tx.rows('delete from campaigns where id = $1', [id]);
  });
  res.status(204).end();
});

/** Also used by admins. Every paid vote is marked for refund; a job sends the money back. */
export async function cancelCampaign(tx: Tx, c: CampaignRow) {
  await tx.rows(`update campaigns set status = 'cancelled' where id = $1`, [c.id]);
  await tx.rows('select mark_refunds($1)', [c.id]);
  const people = await tx.rows(`select distinct user_id from contestants where campaign_id = $1 and status = 'approved' and user_id is not null`, [c.id]);
  await notify(tx, people.map((p) => ({ userId: p.user_id, kind: 'campaign' as const, title: 'Campaign cancelled', body: `${c.title} was cancelled. Paid votes are refunded.`, href: `/campaign/${c.id}` })));
}
/** Returns what settle_campaign said. Also used by the job that pays after the dispute window. */
export async function settle(tx: Tx, id: string): Promise<string> {
  const { x } = (await tx.one('select settle_campaign($1) as x', [id]))!;
  if (x === 'settled') {
    const paid = await tx.rows(`select l.user_id, l.kind, l.title, l.amount, c.title as campaign from ledger l join campaigns c on c.id = l.campaign_id where l.campaign_id = $1 and l.kind in ('prize','organiser')`, [id]);
    await notify(tx, paid.map((p) => ({ userId: p.user_id, kind: 'money' as const, title: p.kind === 'prize' ? 'Prize paid' : 'Host share paid', body: `${cedis(p.amount)} from ${p.campaign} is in your wallet.`, href: '/wallet' })));
  }
  return x;
}
campaigns.post('/campaigns/:id/:action', signedIn, async (req, res, next) => {
  const action = String(req.params.action);
  if (!['pause', 'resume', 'cancel', 'settle'].includes(action)) return next();
  const id = idParam(req, 'campaign');
  await transaction(async (tx) => {
    const c = await lockOwned(tx, id, req.userId!), now = statusOf(c);
    if (action === 'pause') { if (now !== 'live') throw bad('Only a live campaign can be paused.'); await tx.rows(`update campaigns set status = 'paused' where id = $1`, [id]); }
    if (action === 'resume') { if (now !== 'paused') throw bad('This campaign is not paused.'); await tx.rows(`update campaigns set status = 'live' where id = $1`, [id]); }
    if (action === 'cancel') { if (!['scheduled', 'live', 'paused'].includes(now)) throw bad('This campaign has already closed.'); await cancelCampaign(tx, c); }
    if (action === 'settle') {
      if (now !== 'ended') throw bad('You can confirm results after voting closes.');
      if (c.status !== 'ended') throw conflict('counting', 'We are still counting the last payments. Try again in a few minutes.');
      const result = await settle(tx, id);
      if (result === 'on_hold') throw conflict('on_hold', 'Our team is looking into a report about this campaign. We will let you know.');
      if (result !== 'settled') throw new Error(`settle_campaign said ${result}`);
    }
  });
  res.json(await campaignView(id, req.userId));
});

campaigns.put('/campaigns/:id/save', signedIn, async (req, res) => {
  const c = await campaignRow(idParam(req, 'campaign'), req.userId);
  await db.rows('insert into saved_campaigns (user_id, campaign_id) values ($1,$2) on conflict do nothing', [req.userId, c.id]);
  res.status(204).end();
});
campaigns.delete('/campaigns/:id/save', signedIn, async (req, res) => { await db.rows('delete from saved_campaigns where user_id = $1 and campaign_id = $2', [req.userId, idParam(req, 'campaign')]); res.status(204).end(); });
campaigns.post('/campaigns/:id/updates', signedIn, limit(10), async (req, res) => {
  const { text } = parse(z.object({ text: z.string().trim().min(1, 'Write a message first.').max(600, 'An update can have up to 600 characters.') }), req.body), id = idParam(req, 'campaign');
  await transaction(async (tx) => { await lockOwned(tx, id, req.userId!); await tx.rows('insert into campaign_updates (campaign_id, text) values ($1,$2)', [id, text]); });
  res.status(204).end();
});
campaigns.get('/campaigns/:id/analytics', signedIn, async (req, res) => {
  const id = idParam(req, 'campaign'), c = await campaignRow(id, req.userId);
  if (c.organiser_id !== req.userId) throw forbidden('Only the host can see this.');
  const votes = `select p.votes, p.confirmed_at as at, lower(p.email) as who from payments p join contestants k on k.id = p.contestant_id where p.campaign_id = $1 and p.status = 'success' and p.refund_state is null and k.status = 'approved'
    union all select 1, f.created_at, f.user_id::text from free_votes f join contestants k on k.id = f.contestant_id where k.campaign_id = $1 and k.status = 'approved'`;
  const t = (await db.one(`select count(*) as payments, count(distinct who) as supporters from (${votes}) v`, [id]))!;
  const daily = await db.rows(`select d as date, coalesce(sum(v.votes), 0)::int as votes from generate_series(date_trunc('day', now()) - interval '6 days', date_trunc('day', now()), interval '1 day') d
    left join (${votes}) v on v.at >= d and v.at < d + interval '1 day' group by d order by d`, [id]);
  const gross = c.total_votes * c.vote_price;
  const out: Analytics = { votes: c.total_votes, gross, organiserShare: organiserCut(gross, splitOf(c)), payments: c.vote_model === 'paid' ? t.payments : 0, supporters: t.supporters, daily: daily.map((d) => ({ date: iso(d.date), votes: d.votes })) };
  res.json(out);
});

/* ---------- Contestants ---------- */
const own = async (k: ContestantRow, me: string) => (await contestantView(k, me)).contestant;
async function categoryIn(tx: Tx, campaign: string, category: string) {
  const c = (await tx.rows('select id from categories where campaign_id = $1', [campaign])).find((x) => x.id === category);
  if (!c) throw bad('Choose a category.');
  if ((await tx.one('select count(*) as n from contestants where campaign_id = $1', [campaign]))!.n >= 500) throw bad('This campaign is full.');
  return c.id as string;
}
campaigns.post('/campaigns/:id/contestants', signedIn, limit(60), async (req, res) => {
  const b = parse(S.contestant, req.body), id = idParam(req, 'campaign');
  const k = await transaction(async (tx) => {
    const c = await lockOwned(tx, id, req.userId!);
    if (!['draft', 'scheduled', 'live', 'paused'].includes(statusOf(c))) throw bad('This campaign has closed.');
    return addContestant(tx, c, b, await categoryIn(tx, id, b.categoryId), 'approved', null);
  });
  res.status(201).json(await own(k, req.userId!));
});
campaigns.post('/campaigns/:id/applications', signedIn, limit(10), async (req, res) => {
  const b = parse(S.contestant, req.body), id = idParam(req, 'campaign'), me = req.userId!;
  const k = await transaction(async (tx) => {
    const c = await tx.one<CampaignRow>('select * from campaigns where id = $1 for no key update', [id]);
    if (!c || c.status === 'draft') throw notFound('campaign');
    if (!c.applications_open || !['scheduled', 'live'].includes(statusOf(c))) throw bad('Applications are closed.');
    if (c.organiser_id === me) throw bad('You host this campaign, so add yourself as a contestant instead.');
    const cat = await categoryIn(tx, id, b.categoryId);
    const before = await tx.one(`select status from contestants where campaign_id = $1 and user_id = $2 and (status in ('pending','disqualified') or (status = 'approved' and category_id = $3)) limit 1`, [id, me, cat]);
    if (before) throw conflict('already_applied', before.status === 'pending' ? 'You have already applied. The host will get back to you.' : before.status === 'approved' ? 'You are already in this category.' : 'You cannot enter this campaign again.');
    const row = await addContestant(tx, c, b, cat, 'pending', me);
    await notify(tx, [{ userId: c.organiser_id, kind: 'campaign', title: 'New application', body: `${row.name} wants to join ${c.title}.`, href: `/manage/${c.id}` }]);
    return row;
  });
  res.status(201).json(await own(k, me));
});
campaigns.get('/contestants/by-code/:code', limit(60), async (req, res) => {
  const code = String(req.params.code).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const k = await db.one<ContestantRow>(`select k.* from contestants k join campaigns c on c.id = k.campaign_id where k.code = $1 and k.status = 'approved' and c.status not in ('draft','cancelled')`, [code]);
  if (!k) throw notFound('code');
  res.json(await contestantView(k, req.userId));
});
campaigns.get('/contestants/:id', async (req, res) => {
  const k = await db.one<ContestantRow>('select * from contestants where id = $1', [idParam(req, 'contestant')]);
  if (!k) throw notFound('contestant');
  res.json(await contestantView(k, req.userId));
});
campaigns.patch('/contestants/:id', signedIn, async (req, res) => {
  const { status } = parse(z.object({ status: z.enum(['approved', 'rejected', 'disqualified']) }), req.body), id = idParam(req, 'contestant');
  const k = await transaction(async (tx) => {
    const found = await tx.one('select campaign_id from contestants where id = $1', [id]);
    if (!found) throw notFound('contestant');
    // Campaign first, then contestant. confirm_payment locks in the same order, so they cannot block each other.
    const c = await lockOwned(tx, found.campaign_id, req.userId!), k = (await tx.one<ContestantRow>('select * from contestants where id = $1 for no key update', [id]))!;
    if (!['scheduled', 'live', 'paused'].includes(statusOf(c))) throw bad('This campaign has closed.');
    if (k.status !== (status === 'disqualified' ? 'approved' : 'pending')) throw conflict('already_decided', 'This has already been decided.');
    await tx.rows('update contestants set status = $2 where id = $1', [id, status]);
    if (status === 'disqualified') await tx.rows('select mark_refunds($1, $2)', [c.id, id]);
    if (k.user_id) await notify(tx, [{
      userId: k.user_id, kind: 'campaign', href: status === 'approved' ? `/contestant/${id}` : `/campaign/${c.id}`,
      ...{ approved: { title: 'You are in', body: `Share your code ${k.code} to collect votes in ${c.title}.` }, rejected: { title: 'Application update', body: `${c.title} did not accept your application.` }, disqualified: { title: 'You were removed', body: `The host removed you from ${c.title}. Paid votes are refunded.` } }[status],
    }]);
    return { ...k, status };
  });
  res.json(await own(k, req.userId!));
});
campaigns.delete('/contestants/:id', signedIn, async (req, res) => {
  const gone = await db.one(`delete from contestants where id = $1 and user_id = $2 and status = 'pending' returning id`, [idParam(req, 'contestant'), req.userId]);
  if (!gone) throw bad('Only a waiting application can be withdrawn.');
  res.status(204).end();
});
