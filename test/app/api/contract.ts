import type * as T from '../types';

/** Pass `signal` so the person can cancel. Both clients stop and throw an AbortError. */
export interface Opts { signal?: AbortSignal }

/** Everything the screens can ask for. The demo client and the live client both implement this. */
export interface Api {
  getConfig(o?: Opts): Promise<T.AppConfig>;
  getMe(o?: Opts): Promise<T.User>;
  updateMe(patch: Partial<Pick<T.User, 'name' | 'phone' | 'bio' | 'avatarUrl' | 'goals' | 'topics' | 'setupDone'>> & { referredBy?: string }, o?: Opts): Promise<T.User>;
  savePayout(account: T.PayoutAccount, o?: Opts): Promise<T.User>;
  /** Banks that Paystack can pay in Ghana */
  listBanks(o?: Opts): Promise<string[]>;
  deleteMe(o?: Opts): Promise<void>;
  uploadImage(localUri: string, o?: Opts): Promise<string>;
  registerPushToken(token: string, o?: Opts): Promise<void>;

  listCampaigns(q: T.CampaignQuery, o?: Opts): Promise<T.CampaignSummary[]>;
  getCampaign(id: string, o?: Opts): Promise<T.Campaign>;
  createCampaign(input: T.CampaignInput, publish: boolean, o?: Opts): Promise<T.Campaign>;
  updateCampaign(id: string, input: T.CampaignInput, publish: boolean, o?: Opts): Promise<T.Campaign>;
  editDetails(id: string, patch: { description?: string; rules?: string }, o?: Opts): Promise<T.Campaign>;
  campaignAction(id: string, action: T.CampaignAction, o?: Opts): Promise<T.Campaign>;
  deleteCampaign(id: string, o?: Opts): Promise<void>;
  setSaved(id: string, saved: boolean, o?: Opts): Promise<void>;
  postUpdate(id: string, text: string, o?: Opts): Promise<void>;
  getAnalytics(id: string, o?: Opts): Promise<T.Analytics>;
  getResults(id: string, o?: Opts): Promise<T.Results>;

  addContestant(campaignId: string, input: T.ContestantInput, o?: Opts): Promise<T.Contestant>;
  applyToCampaign(campaignId: string, input: T.ContestantInput, o?: Opts): Promise<T.Contestant>;
  setContestantStatus(id: string, status: 'approved' | 'rejected' | 'disqualified', o?: Opts): Promise<T.Contestant>;
  withdrawApplication(id: string, o?: Opts): Promise<void>;
  getContestant(id: string, o?: Opts): Promise<{ contestant: T.Contestant; campaign: T.Campaign }>;
  findByCode(code: string, o?: Opts): Promise<{ contestant: T.Contestant; campaign: T.Campaign }>;

  checkout(input: T.CheckoutInput, o?: Opts): Promise<T.Payment>;
  getPayment(reference: string, o?: Opts): Promise<T.Payment>;
  cancelPayment(reference: string, o?: Opts): Promise<T.Payment>;
  castFreeVote(contestantId: string, o?: Opts): Promise<void>;
  myVotes(o?: Opts): Promise<T.Payment[]>;

  leaderboard(scope: T.LeaderScope, period: T.LeaderPeriod, o?: Opts): Promise<T.LeaderRow[]>;
  getWallet(o?: Opts): Promise<T.Wallet>;
  withdraw(amount: T.Pesewas, o?: Opts): Promise<T.LedgerEntry>;
  cancelWithdrawal(id: string, o?: Opts): Promise<void>;
  getRewards(o?: Opts): Promise<T.Rewards>;
  checkIn(o?: Opts): Promise<T.Rewards>;
  claimMission(id: string, o?: Opts): Promise<T.Rewards>;
  redeemPerk(id: string, campaignId: string | null, o?: Opts): Promise<T.Rewards>;
  recordShare(contestantId: string, o?: Opts): Promise<void>;

  notifications(o?: Opts): Promise<T.AppNotification[]>;
  markRead(id: string | 'all', o?: Opts): Promise<void>;
  report(input: { targetType: 'campaign' | 'contestant'; targetId: string; reason: string; detail: string }, o?: Opts): Promise<void>;
}

export class ApiError extends Error {
  constructor(message: string, public code = 'error', public status = 400) { super(message); this.name = 'ApiError'; }
}
export const abortError = () => Object.assign(new Error('Cancelled'), { name: 'AbortError' });
export const isAbort = (e: unknown) => (e as Error)?.name === 'AbortError';
export const messageOf = (e: unknown) => (e instanceof ApiError ? e.message : 'We could not reach the server. Check your connection and try again.');
