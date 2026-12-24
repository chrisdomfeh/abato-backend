import type * as T from './types.js';
import { db, type Db } from './db.js';
import { notFound } from './errors.js';
import { organiserCut, prizesFor, rankByVotes } from './prizes.js';

export interface CampaignRow {
  id: string; organiser_id: string; title: string; description: string; rules: string; type: T.CampaignType; topic: T.Topic; vote_model: T.VoteModel;
  vote_price: number; platform_fee_pct: number; cover_art: T.CoverArt; cover_image_url: string | null; status: T.CampaignStatus; starts_at: Date; ends_at: Date;
  split_organiser: number; split_first: number; split_second: number; split_third: number; extra_prizes: [string, string, string];
  results_visibility: T.ResultsVisibility; applications_open: boolean; featured_until: Date | null; on_hold: boolean; created_at: Date;
  organiser_name: string; organiser_verified: boolean; total_votes: number; contestant_count: number; saved: boolean;
}
export interface ContestantRow {
  id: string; campaign_id: string; category_id: string; user_id: string | null; name: string; tagline: string; bio: string; photo_url: string | null;
  code: string; status: T.ContestantStatus; votes: number; created_at: Date;
}
type Me = string | undefined;

/** Voting stops at ends_at, a few minutes before the job that waits for late payments sets "ended". */
export const statusOf = (c: Pick<CampaignRow, 'status' | 'starts_at' | 'ends_at'>): T.CampaignStatus =>
  (c.status === 'live' || c.status === 'paused') && +c.ends_at <= Date.now() ? 'ended' : c.status;

/** $1 is always the signed-in person, or null. */
export const CAMPAIGN_SQL = `
  select c.*, p.name as organiser_name, p.verified as organiser_verified,
    coalesce(k.total, 0)::int as total_votes, coalesce(k.n, 0)::int as contestant_count,
    exists (select 1 from saved_campaigns s where s.campaign_id = c.id and s.user_id = $1::uuid) as saved
  from campaigns c join profiles p on p.id = c.organiser_id
  left join lateral (select sum(votes) as total, count(*) as n from contestants x where x.campaign_id = c.id and x.status = 'approved') k on true`;

const iso = (d: Date) => new Date(d).toISOString();
const closed = (c: CampaignRow) => ['ended', 'settled'].includes(statusOf(c));
const isOwner = (c: CampaignRow, me: Me) => !!me && c.organiser_id === me;
export const countsHidden = (c: CampaignRow, me: Me) => c.results_visibility !== 'live' && !isOwner(c, me) && !closed(c);
export const ranksHidden = (c: CampaignRow, me: Me) => c.results_visibility === 'hidden' && countsHidden(c, me);
export const splitOf = (c: CampaignRow): T.PrizeSplit => ({ organiser: c.split_organiser, first: c.split_first, second: c.split_second, third: c.split_third });

/** The price is copied into a campaign when it is published. Drafts show today's price. */
const priceOf = (c: CampaignRow, cfg: T.AppConfig) => (c.vote_model === 'free' ? 0 : c.status === 'draft' ? cfg.votePrice : c.vote_price);

export async function getConfig(q: Db = db): Promise<T.AppConfig> {
  const c = (await q.one('select * from app_config'))!;
  return { votePrice: c.vote_price, platformFeePct: c.platform_fee_pct, minWithdrawal: c.min_withdrawal, maxVotesPerPayment: c.max_votes_per_payment, disputeWindowHours: c.dispute_window_hours };
}

export function summary(c: CampaignRow, me: Me, cfg: T.AppConfig): T.CampaignSummary {
  return {
    id: c.id, title: c.title, description: c.description, type: c.type, topic: c.topic, voteModel: c.vote_model, votePrice: priceOf(c, cfg), status: statusOf(c),
    cover: { art: c.cover_art, imageUrl: c.cover_image_url }, startsAt: iso(c.starts_at), endsAt: iso(c.ends_at),
    organiser: { id: c.organiser_id, name: c.organiser_name, verified: c.organiser_verified },
    totalVotes: countsHidden(c, me) ? null : c.total_votes, contestantCount: c.contestant_count, saved: c.saved,
    featured: !!c.featured_until && +c.featured_until > Date.now(), createdAt: iso(c.created_at),
  };
}

/** Removes everything this person may not see. Never send a ContestantRow without going through here. */
function publicContestants(rows: ContestantRow[], c: CampaignRow, me: Me): T.Contestant[] {
  const noRanks = ranksHidden(c, me) || ['draft', 'scheduled'].includes(c.status), noCounts = countsHidden(c, me);
  const show = (k: ContestantRow, rank: number | null): T.Contestant => ({
    id: k.id, campaignId: k.campaign_id, categoryId: k.category_id, userId: k.user_id && (k.user_id === me || isOwner(c, me)) ? k.user_id : null,
    name: k.name, tagline: k.tagline, bio: k.bio, photoUrl: k.photo_url, code: k.code, status: k.status, votes: noCounts ? null : k.votes, rank: noRanks ? null : rank,
  });
  const approved = rows.filter((k) => k.status === 'approved');
  const ranked = [...new Set(approved.map((k) => k.category_id))].flatMap((cat) => {
    const own = approved.filter((k) => k.category_id === cat);
    // With hidden ranks even the order would give the leader away, so keep the order they joined in.
    return noRanks ? own.map((k) => show(k, null)) : rankByVotes(own).map((k) => show(k, k.rank));
  });
  return [...ranked, ...rows.filter((k) => k.status !== 'approved' && (isOwner(c, me) || (!!me && k.user_id === me))).map((k) => show(k, null))];
}

const contestantsOf = (q: Db, id: string) => q.rows<ContestantRow>('select * from contestants where campaign_id = $1 order by created_at, id', [id]);
const categoriesOf = (q: Db, id: string) => q.rows<T.Category>('select id, name from categories where campaign_id = $1 order by position, id', [id]);

export async function campaignRow(id: string, me: Me, q: Db = db): Promise<CampaignRow> {
  const c = await q.one<CampaignRow>(`${CAMPAIGN_SQL} where c.id = $2`, [me ?? null, id]);
  if (!c || (c.status === 'draft' && c.organiser_id !== me)) throw notFound('campaign');
  return c;
}

export async function campaignView(id: string, me: Me, q: Db = db): Promise<T.Campaign> {
  const c = await campaignRow(id, me, q);
  const [cfg, categories, rows] = [await getConfig(q), await categoriesOf(q, id), await contestantsOf(q, id)];
  const updates = await q.rows('select id, text, created_at from campaign_updates where campaign_id = $1 order by created_at desc limit 50', [id]);
  const used = me ? await q.rows('select f.category_id from free_votes f join categories k on k.id = f.category_id where f.user_id = $1 and k.campaign_id = $2', [me, id]) : [];
  const s = summary(c, me, cfg);
  return {
    ...s, rules: c.rules, categories, contestants: publicContestants(rows, c, me), split: splitOf(c), extraPrizes: c.extra_prizes, resultsVisibility: c.results_visibility,
    applicationsOpen: c.applications_open, prizePool: s.totalVotes === null ? null : s.totalVotes * s.votePrice,
    updates: updates.map((u) => ({ id: u.id, text: u.text, createdAt: iso(u.created_at) })), isOwner: isOwner(c, me), freeVotesUsed: used.map((u) => u.category_id),
  };
}

export async function resultsView(id: string, me: Me): Promise<T.Results> {
  const c = await campaignRow(id, me);
  const [categories, rows] = [await categoriesOf(db, id), await contestantsOf(db, id)];
  const noCounts = countsHidden(c, me), noRanks = ranksHidden(c, me), price = c.vote_model === 'paid' ? c.vote_price : 0, split = splitOf(c);
  const shown = new Map(publicContestants(rows, c, me).map((k) => [k.id, k]));
  return {
    campaignId: id, status: statusOf(c), hidden: noRanks, final: c.status === 'settled', totalVotes: noCounts ? null : c.total_votes, pool: noCounts ? null : c.total_votes * price,
    organiserPayout: noCounts ? null : organiserCut(c.total_votes * price, split),
    categories: categories.map((category) => {
      const own = rankByVotes(rows.filter((k) => k.category_id === category.id && k.status === 'approved')), total = own.reduce((n, k) => n + k.votes, 0), prizes = prizesFor(total * price, split, own);
      return {
        category, totalVotes: noCounts ? null : total, pool: noCounts ? null : total * price,
        standings: noRanks ? [] : own.map((k) => ({ contestant: shown.get(k.id)!, rank: k.rank, votes: noCounts ? null : k.votes, share: noCounts || !total ? null : k.votes / total, payout: noCounts ? null : prizes[k.id] ?? 0 })),
      };
    }),
  };
}

export async function contestantView(k: ContestantRow, me: Me) {
  const campaign = await campaignView(k.campaign_id, me);
  const contestant = campaign.contestants.find((x) => x.id === k.id);
  if (!contestant) throw notFound('contestant');
  return { contestant, campaign };
}

const PAYMENT_SQL = `select p.*, k.name as k_name, k.code as k_code, k.photo_url as k_photo, c.title as c_title
  from payments p join contestants k on k.id = p.contestant_id join campaigns c on c.id = p.campaign_id`;
export const paymentRow = (reference: string, q: Db = db) => q.one(`${PAYMENT_SQL} where p.reference = $1`, [reference]);
export const paymentRowsOf = (user: string) => db.rows(`${PAYMENT_SQL} where p.user_id = $1 order by p.created_at desc limit 200`, [user]);
export function paymentView(p: Record<string, any>, showEmail: boolean): T.Payment {
  // Refunded votes no longer count. A payment without a Paystack page never started.
  const off = (p.status === 'success' && p.refund_state) || (p.status === 'pending' && !p.authorization_url);
  return {
    reference: p.reference, status: off ? 'cancelled' : p.status, amount: p.amount, votes: p.votes,
    email: showEmail ? p.email : p.email.replace(/^(.).*(@.*)$/, '$1***$2'),
    contestant: { id: p.contestant_id, name: p.k_name, code: p.k_code, photoUrl: p.k_photo }, campaign: { id: p.campaign_id, title: p.c_title },
    authorizationUrl: p.authorization_url ?? '', createdAt: iso(p.created_at),
  };
}

export async function userView(id: string, q: Db = db): Promise<T.User> {
  const u = await q.one('select * from profiles where id = $1 and deleted_at is null', [id]);
  if (!u) throw notFound('account');
  const a = await q.one('select method, provider, number, name from payout_accounts where user_id = $1', [id]);
  return {
    id: u.id, name: u.name, email: u.email, phone: u.phone, avatarUrl: u.avatar_url, bio: u.bio, goals: u.goals, topics: u.topics, points: u.points, streak: u.streak,
    lastCheckIn: u.last_check_in ? iso(u.last_check_in) : null, referralCode: u.referral_code, payout: (a as T.PayoutAccount) ?? null, setupDone: u.setup_done, verified: u.verified, createdAt: iso(u.created_at),
  };
}
export const ledgerView = (l: Record<string, any>): T.LedgerEntry => ({ id: l.id, kind: l.kind, title: l.title, detail: l.detail, amount: l.amount, status: l.status, createdAt: iso(l.created_at) });
export { iso };
