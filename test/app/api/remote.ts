import { ApiError, type Api, type Opts } from './contract';

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/** Talks to the real backend. Paths and shapes are documented in backendreadme.md. */
export function createRemoteApi(baseUrl: string, getToken: () => Promise<string | null>): Api {
  async function call<R>(method: Method, path: string, body?: unknown, o?: Opts): Promise<R> {
    const token = await getToken();
    // Our own time limit, plus the person's Cancel button.
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, 30000);
    const stop = () => ctrl.abort();
    if (o?.signal?.aborted) stop();
    o?.signal?.addEventListener('abort', stop);
    try {
      const form = body instanceof FormData;
      const res = await fetch(baseUrl + path, {
        method, signal: ctrl.signal,
        headers: {
          Accept: 'application/json',
          ...(body && !form ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          // Lets the server ignore a repeat of the same request.
          ...(method === 'POST' ? { 'Idempotency-Key': `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}` } : {}),
        },
        body: body ? (form ? (body as FormData) : JSON.stringify(body)) : undefined,
      });
      const text = await res.text();
      let data: any = null;
      try { data = text ? JSON.parse(text) : null; } catch { /* handled below */ }
      if (!res.ok) throw new ApiError(data?.error?.message ?? 'Something went wrong on our side. Please try again.', data?.error?.code ?? 'server_error', res.status);
      return data as R;
    } catch (e) {
      if (timedOut) throw new ApiError('This is taking too long. Check your connection and try again.', 'timeout', 408);
      throw e;
    } finally {
      clearTimeout(timer);
      o?.signal?.removeEventListener('abort', stop);
    }
  }
  const qs = (q: object) => {
    const s = Object.entries(q).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
    return s ? `?${s}` : '';
  };
  const id = encodeURIComponent;

  return {
    getConfig: (o) => call('GET', '/config', undefined, o),
    getMe: (o) => call('GET', '/me', undefined, o),
    updateMe: (patch, o) => call('PATCH', '/me', patch, o),
    savePayout: (a, o) => call('PUT', '/me/payout-account', a, o),
    listBanks: (o) => call('GET', '/banks', undefined, o),
    deleteMe: (o) => call('DELETE', '/me', undefined, o),
    registerPushToken: (token, o) => call('POST', '/me/push-tokens', { token }, o),
    async uploadImage(uri, o) {
      const form = new FormData();
      if (uri.startsWith('blob:') || uri.startsWith('data:')) form.append('file', await (await fetch(uri)).blob(), 'photo.jpg');
      else form.append('file', { uri, name: 'photo.jpg', type: 'image/jpeg' } as any);
      return (await call<{ url: string }>('POST', '/uploads', form, o)).url;
    },

    listCampaigns: (q, o) => call('GET', '/campaigns' + qs(q), undefined, o),
    getCampaign: (c, o) => call('GET', `/campaigns/${id(c)}`, undefined, o),
    createCampaign: (input, publish, o) => call('POST', '/campaigns', { ...input, publish }, o),
    updateCampaign: (c, input, publish, o) => call('PUT', `/campaigns/${id(c)}`, { ...input, publish }, o),
    editDetails: (c, patch, o) => call('PATCH', `/campaigns/${id(c)}`, patch, o),
    campaignAction: (c, action, o) => call('POST', `/campaigns/${id(c)}/${action}`, {}, o),
    deleteCampaign: (c, o) => call('DELETE', `/campaigns/${id(c)}`, undefined, o),
    setSaved: (c, saved, o) => call(saved ? 'PUT' : 'DELETE', `/campaigns/${id(c)}/save`, undefined, o),
    postUpdate: (c, text, o) => call('POST', `/campaigns/${id(c)}/updates`, { text }, o),
    getAnalytics: (c, o) => call('GET', `/campaigns/${id(c)}/analytics`, undefined, o),
    getResults: (c, o) => call('GET', `/campaigns/${id(c)}/results`, undefined, o),

    addContestant: (c, input, o) => call('POST', `/campaigns/${id(c)}/contestants`, input, o),
    applyToCampaign: (c, input, o) => call('POST', `/campaigns/${id(c)}/applications`, input, o),
    setContestantStatus: (c, status, o) => call('PATCH', `/contestants/${id(c)}`, { status }, o),
    withdrawApplication: (c, o) => call('DELETE', `/contestants/${id(c)}`, undefined, o),
    getContestant: (c, o) => call('GET', `/contestants/${id(c)}`, undefined, o),
    findByCode: (code, o) => call('GET', `/contestants/by-code/${id(code)}`, undefined, o),

    checkout: (input, o) => call('POST', '/votes/checkout', input, o),
    getPayment: (r, o) => call('GET', `/votes/payments/${id(r)}`, undefined, o),
    cancelPayment: (r, o) => call('POST', `/votes/payments/${id(r)}/cancel`, {}, o),
    castFreeVote: (contestantId, o) => call('POST', '/votes/free', { contestantId }, o),
    myVotes: (o) => call('GET', '/me/votes', undefined, o),

    leaderboard: (scope, period, o) => call('GET', '/leaderboard' + qs({ scope, period }), undefined, o),
    getWallet: (o) => call('GET', '/wallet', undefined, o),
    withdraw: (amount, o) => call('POST', '/wallet/withdrawals', { amount }, o),
    cancelWithdrawal: (w, o) => call('POST', `/wallet/withdrawals/${id(w)}/cancel`, {}, o),
    getRewards: (o) => call('GET', '/rewards', undefined, o),
    checkIn: (o) => call('POST', '/rewards/check-in', {}, o),
    claimMission: (m, o) => call('POST', `/rewards/missions/${id(m)}/claim`, {}, o),
    redeemPerk: (p, campaignId, o) => call('POST', `/rewards/perks/${id(p)}/redeem`, { campaignId }, o),
    recordShare: (contestantId, o) => call('POST', '/rewards/shares', { contestantId }, o),

    notifications: (o) => call('GET', '/notifications', undefined, o),
    markRead: (n, o) => call('POST', '/notifications/read', n === 'all' ? { all: true } : { ids: [n] }, o),
    report: (input, o) => call('POST', '/reports', input, o),
  };
}
