import { Router } from 'express';
import { z } from 'zod';
import { signedIn } from '../auth.js';
import { db, transaction, type Db } from '../db.js';
import { bad, notFound } from '../errors.js';
import { limit, parse } from '../middleware.js';
import { rankByVotes } from '../prizes.js';
import * as S from '../schemas.js';
import type * as T from '../types.js';
import { iso } from '../views.js';

export const rewards = Router();
const LEVELS = [{ name: 'Newcomer', floor: 0 }, { name: 'Regular', floor: 250 }, { name: 'Champion', floor: 1000 }, { name: 'Legend', floor: 3000 }];
const PERKS: (T.Perk & { days: number })[] = [
  { id: 'spotlight-1', title: 'One-day spotlight', detail: 'Puts one of your campaigns at the top of Home for 24 hours.', cost: 400, needsCampaign: true, days: 1 },
  { id: 'spotlight-3', title: 'Three-day spotlight', detail: 'Puts one of your campaigns at the top of Home for 3 days.', cost: 1000, needsCampaign: true, days: 3 },
];
const TODAY = `(now() at time zone 'Africa/Accra')::date`, LAST = `(last_check_in at time zone 'Africa/Accra')::date`;

async function view(me: string, q: Db = db): Promise<T.Rewards> {
  const u = await q.one(`select points, phone, avatar_url, bio, coalesce(${LAST} = ${TODAY}, false) as today, case when ${LAST} >= ${TODAY} - 1 then streak else 0 end as streak,
    (select coalesce(sum(votes), 0) from payments where user_id = $1 and status = 'success' and refund_state is null) + (select count(*) from free_votes where user_id = $1) as cast_votes,
    (select count(*) from free_votes where user_id = $1) as free, (select count(*) from shares where user_id = $1) as shares,
    (select count(*) from campaigns where organiser_id = $1 and status not in ('draft','cancelled')) as hosted,
    exists (select 1 from ledger where user_id = $1 and kind = 'prize') as podium, exists (select 1 from ledger where user_id = $1 and kind = 'prize' and title like 'First%') as champ
    from profiles where id = $1`, [me]);
  if (!u) throw notFound('account');
  const claimed = new Set((await q.rows('select mission_id from mission_claims where user_id = $1', [me])).map((x) => x.mission_id));
  const mission = (id: string, title: string, detail: string, points: number, progress: number, target: number): T.Mission => ({ id, title, detail, points, progress: Math.min(progress, target), target, claimed: claimed.has(id) });
  const index = LEVELS.findLastIndex((l) => u.points >= l.floor);
  return {
    points: u.points, level: { name: LEVELS[index].name, index, floor: LEVELS[index].floor, next: LEVELS[index + 1]?.floor ?? null }, streak: u.streak, checkedInToday: u.today,
    missions: [
      mission('vote10', 'Cast 10 votes', 'Free and paid votes both count.', 100, u.cast_votes, 10), mission('poll', 'Vote in a free poll', 'Find one under Explore.', 40, u.free, 1),
      mission('share', 'Share a contestant', 'Send their code to a friend.', 30, u.shares, 1), mission('profile', 'Finish your profile', 'Add a phone number, a photo and a short bio.', 60, +!!u.phone + +!!u.avatar_url + +!!u.bio, 3),
      mission('host', 'Host 2 campaigns', 'Published campaigns count, drafts do not.', 150, u.hosted, 2),
    ],
    badges: [
      { id: 'first', name: 'First vote', detail: 'Cast your first vote', icon: 'vote', earned: u.cast_votes > 0 }, { id: 'backer', name: 'Big supporter', detail: 'Cast 50 votes', icon: 'heart', earned: u.cast_votes >= 50 },
      { id: 'host', name: 'Host', detail: 'Publish a campaign', icon: 'megaphone', earned: u.hosted > 0 }, { id: 'podium', name: 'On the podium', detail: 'Win a prize', icon: 'medal', earned: u.podium },
      { id: 'champ', name: 'Champion', detail: 'Finish in first place', icon: 'trophy', earned: u.champ }, { id: 'streak', name: 'Seven in a row', detail: 'Check in 7 days in a row', icon: 'flame', earned: u.streak >= 7 },
    ],
    perks: PERKS.map(({ days, ...p }) => p),
  };
}
rewards.get('/rewards', signedIn, async (req, res) => void res.json(await view(req.userId!)));
rewards.post('/rewards/check-in', signedIn, async (req, res) => {
  // One statement, so two taps at once still count as one check-in.
  await db.rows(`update profiles p set streak = n.streak, points = points + 10 + least(n.streak, 7) * 2, last_check_in = now()
    from (select id, case when ${LAST} = ${TODAY} - 1 then streak + 1 else 1 end as streak from profiles where id = $1 for no key update) n
    where p.id = n.id and (p.last_check_in is null or (p.last_check_in at time zone 'Africa/Accra')::date < ${TODAY})`, [req.userId]);
  res.json(await view(req.userId!));
});
rewards.post('/rewards/missions/:id/claim', signedIn, async (req, res) => {
  const me = req.userId!;
  res.json(await transaction(async (tx) => {
    await tx.rows('select 1 from profiles where id = $1 for no key update', [me]);
    const m = (await view(me, tx)).missions.find((x) => x.id === req.params.id);
    if (!m) throw notFound('mission');
    if (m.claimed) throw bad('You already have these points.');
    if (m.progress < m.target) throw bad('This mission is not finished yet.');
    await tx.rows('insert into mission_claims (user_id, mission_id) values ($1,$2)', [me, m.id]);
    await tx.rows('update profiles set points = points + $2 where id = $1', [me, m.points]);
    return view(me, tx);
  }));
});
rewards.post('/rewards/perks/:id/redeem', signedIn, async (req, res) => {
  const me = req.userId!, perk = PERKS.find((p) => p.id === req.params.id);
  if (!perk) throw notFound('reward');
  const { campaignId } = parse(z.object({ campaignId: z.uuid('Pick a campaign.') }), req.body);
  res.json(await transaction(async (tx) => {
    const u = await tx.one('select points from profiles where id = $1 for no key update', [me]);
    if (!u || u.points < perk.cost) throw bad('You need more points for this.');
    // Adds to a spotlight that is still running instead of cutting it short.
    const c = await tx.one(`update campaigns set featured_until = greatest(featured_until, now()) + $3 * interval '1 day' where id = $1 and organiser_id = $2 and status in ('live','scheduled') and ends_at > now() returning id`, [campaignId, me, perk.days]);
    if (!c) throw bad('Pick one of your live or scheduled campaigns.');
    await tx.rows('update profiles set points = points - $2 where id = $1', [me, perk.cost]);
    return view(me, tx);
  }));
});
rewards.post('/rewards/shares', async (req, res) => {
  const { contestantId } = parse(z.object({ contestantId: z.uuid() }), req.body);
  if (req.userId) await db.rows('insert into shares (user_id, contestant_id) select $1, id from contestants where id = $2 on conflict do nothing', [req.userId, contestantId]);
  res.status(204).end();
});

/* ---------- Leaderboard ---------- */
const boardQuery = z.object({ scope: z.enum(['contestants', 'organisers', 'voters']).default('contestants'), period: z.enum(['week', 'month', 'all']).default('month') });
const CAST = `(select contestant_id, user_id, votes, anonymous, confirmed_at as at from payments where status = 'success' and refund_state is null
  union all select contestant_id, user_id, 1, false, created_at from free_votes) v`;
rewards.get('/leaderboard', async (req, res) => {
  const { scope, period } = parse(boardQuery, req.query), days = { week: 7, month: 30, all: 36500 }[period];
  const open = `c.status in ('live','paused','ended','settled') and (c.results_visibility = 'live' or c.status in ('ended','settled') or c.ends_at <= now()) and k.status = 'approved' and v.at > now() - $1 * interval '1 day'`;
  const from = `from ${CAST} join contestants k on k.id = v.contestant_id join campaigns c on c.id = k.campaign_id`;
  const sql = {
    contestants: `select k.id, k.name, c.title as detail, k.photo_url as photo, k.user_id as who, sum(v.votes)::int as votes ${from} where ${open} and c.type <> 'poll' group by k.id, c.title`,
    organisers: `select p.id, p.name, count(distinct c.id) || case when count(distinct c.id) = 1 then ' campaign' else ' campaigns' end as detail, p.avatar_url as photo, p.id as who, sum(v.votes)::int as votes ${from} join profiles p on p.id = c.organiser_id where ${open} and p.deleted_at is null group by p.id`,
    // Shows support in general and never who it went to.
    voters: `select p.id, p.name, 'Supporter' as detail, p.avatar_url as photo, p.id as who, sum(v.votes)::int as votes ${from} join profiles p on p.id = v.user_id where c.status <> 'cancelled' and k.status = 'approved' and v.at > now() - $1 * interval '1 day' and not v.anonymous and p.deleted_at is null group by p.id`,
  }[scope];
  // Rank first, then keep the top 50.
  const rows = rankByVotes((await db.rows(`${sql} order by votes desc limit 50`, [days])) as { votes: number; [k: string]: any }[]);
  const out: T.LeaderRow[] = rows.map((r) => ({ id: r.id, rank: r.rank, name: r.name, detail: r.detail, photoUrl: r.photo, score: r.votes, isMe: !!req.userId && r.who === req.userId, ...(scope === 'contestants' ? { contestantId: r.id } : {}) }));
  res.json(out);
});

/* ---------- Notifications and reports ---------- */
rewards.get('/notifications', signedIn, async (req, res) => {
  const rows = await db.rows('select * from notifications where user_id = $1 order by created_at desc, id limit 100', [req.userId]);
  res.json(rows.map((n): T.AppNotification => ({ id: n.id, kind: n.kind, title: n.title, body: n.body, href: n.href, read: n.read, createdAt: iso(n.created_at) })));
});
rewards.post('/notifications/read', signedIn, async (req, res) => {
  const b = parse(z.object({ all: z.boolean().default(false), ids: z.array(z.uuid()).max(100).default([]) }), req.body);
  await db.rows('update notifications set read = true where user_id = $1 and not read and ($2 or id = any($3))', [req.userId, b.all, b.ids]);
  res.status(204).end();
});
rewards.post('/reports', limit(5, 60), async (req, res) => {
  const b = parse(S.report, req.body);
  if (!(await db.one(`select 1 as ok from ${b.targetType === 'campaign' ? 'campaigns' : 'contestants'} where id = $1`, [b.targetId]))) throw notFound(b.targetType);
  await db.rows('insert into reports (reporter_id, target_type, target_id, reason, detail) values ((select id from profiles where id = $1),$2,$3,$4,$5)', [req.userId ?? null, b.targetType, b.targetId, b.reason, b.detail]);
  res.status(204).end();
});
