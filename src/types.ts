/** Every money value in the app is a whole number of pesewas (1 cedi = 100). */
export type Pesewas = number;
/** ISO 8601 date and time in UTC. */
export type ISODate = string;

export type CampaignType = 'awards' | 'contest' | 'poll';
export type VoteModel = 'paid' | 'free';
export type CampaignStatus = 'draft' | 'scheduled' | 'live' | 'paused' | 'ended' | 'settled' | 'cancelled';
export type ResultsVisibility = 'live' | 'ranks' | 'hidden';
export type ContestantStatus = 'pending' | 'approved' | 'rejected' | 'disqualified';
export type Topic = 'business' | 'campus' | 'music' | 'fashion' | 'sports' | 'community' | 'tech' | 'food';
export type CoverArt = 'weave' | 'rays' | 'arches' | 'steps' | 'orbit' | 'dots';

/** Percentages of campaign income. With the platform fee they add up to 100. */
export interface PrizeSplit { organiser: number; first: number; second: number; third: number }

export interface AppConfig {
  votePrice: Pesewas;
  platformFeePct: number;
  minWithdrawal: Pesewas;
  maxVotesPerPayment: number;
  disputeWindowHours: number;
}

export interface PayoutAccount { method: 'momo' | 'bank'; provider: string; number: string; name: string }

export interface User {
  id: string; name: string; email: string; phone: string; avatarUrl: string | null; bio: string;
  goals: ('vote' | 'compete' | 'organise')[]; topics: Topic[];
  points: number; streak: number; lastCheckIn: ISODate | null; referralCode: string;
  payout: PayoutAccount | null; setupDone: boolean; verified: boolean; createdAt: ISODate;
}

export interface Category { id: string; name: string }

export interface Contestant {
  id: string; campaignId: string; categoryId: string; userId: string | null;
  name: string; tagline: string; bio: string; photoUrl: string | null; code: string;
  status: ContestantStatus;
  /** null when the organiser has hidden the counts */
  votes: number | null;
  rank: number | null;
}

export interface CampaignUpdate { id: string; text: string; createdAt: ISODate }

export interface CampaignSummary {
  id: string; title: string; description: string; type: CampaignType; topic: Topic;
  voteModel: VoteModel; votePrice: Pesewas; status: CampaignStatus;
  cover: { art: CoverArt; imageUrl: string | null };
  startsAt: ISODate; endsAt: ISODate;
  organiser: { id: string; name: string; verified: boolean };
  totalVotes: number | null; contestantCount: number;
  saved: boolean; featured: boolean; createdAt: ISODate;
}

export interface Campaign extends CampaignSummary {
  rules: string; categories: Category[]; contestants: Contestant[];
  split: PrizeSplit; extraPrizes: [string, string, string];
  resultsVisibility: ResultsVisibility; applicationsOpen: boolean;
  prizePool: Pesewas | null; updates: CampaignUpdate[];
  isOwner: boolean;
  /** Category ids where the signed-in user has already used their free vote */
  freeVotesUsed: string[];
}

export interface ContestantInput { id?: string; categoryId: string; name: string; tagline: string; bio: string; photoUrl: string | null }

export interface CampaignInput {
  title: string; description: string; rules: string; type: CampaignType; topic: Topic; voteModel: VoteModel;
  cover: { art: CoverArt; imageUrl: string | null };
  startsAt: ISODate; endsAt: ISODate; categories: Category[]; contestants: ContestantInput[];
  split: PrizeSplit; extraPrizes: [string, string, string];
  resultsVisibility: ResultsVisibility; applicationsOpen: boolean;
}

export interface Standing { contestant: Contestant; rank: number; votes: number | null; share: number | null; payout: Pesewas | null }
export interface CategoryResult { category: Category; totalVotes: number | null; pool: Pesewas | null; standings: Standing[] }
export interface Results {
  campaignId: string; status: CampaignStatus; hidden: boolean; final: boolean;
  totalVotes: number | null; pool: Pesewas | null; organiserPayout: Pesewas | null; categories: CategoryResult[];
}

export interface Analytics {
  votes: number; gross: Pesewas; organiserShare: Pesewas; payments: number; supporters: number;
  daily: { date: ISODate; votes: number }[];
}

export type PaymentStatus = 'pending' | 'success' | 'failed' | 'cancelled';
export interface Payment {
  reference: string; status: PaymentStatus; amount: Pesewas; votes: number; email: string;
  contestant: { id: string; name: string; code: string; photoUrl: string | null };
  campaign: { id: string; title: string };
  /** Paystack checkout page. null only in demo mode. */
  authorizationUrl: string | null; createdAt: ISODate;
}
export interface CheckoutInput { code: string; votes: number; email: string; name?: string; phone?: string; anonymous: boolean;
  /** Where Paystack sends the person afterwards: the app or the website */
  returnUrl: string }

export interface LedgerEntry {
  id: string; kind: 'prize' | 'organiser' | 'withdrawal' | 'reversal'; title: string; detail: string;
  amount: Pesewas; status: 'pending' | 'paid' | 'failed' | 'cancelled'; createdAt: ISODate;
}
export interface Wallet {
  available: Pesewas;
  /** Estimate from campaigns that are still running or in review */
  pending: Pesewas;
  lifetime: Pesewas; ledger: LedgerEntry[];
}

export type LeaderScope = 'contestants' | 'organisers' | 'voters';
export type LeaderPeriod = 'week' | 'month' | 'all';
export interface LeaderRow { id: string; rank: number; name: string; detail: string; photoUrl: string | null; score: number; isMe: boolean; contestantId?: string }

export interface Mission { id: string; title: string; detail: string; points: number; progress: number; target: number; claimed: boolean }
export interface BadgeInfo { id: string; name: string; detail: string; icon: string; earned: boolean }
export interface Perk { id: string; title: string; detail: string; cost: number; needsCampaign: boolean }
export interface Rewards {
  points: number; level: { name: string; index: number; floor: number; next: number | null };
  streak: number; checkedInToday: boolean; missions: Mission[]; badges: BadgeInfo[]; perks: Perk[];
}

export interface AppNotification {
  id: string; kind: 'vote' | 'campaign' | 'money' | 'reward'; title: string; body: string;
  href: string | null; read: boolean; createdAt: ISODate;
}

export interface CampaignQuery {
  scope?: 'public' | 'mine' | 'saved' | 'entered'; q?: string; topic?: Topic;
  status?: 'live' | 'scheduled' | 'ended'; sort?: 'popular' | 'ending' | 'newest';
}
export type CampaignAction = 'pause' | 'resume' | 'cancel' | 'settle';
