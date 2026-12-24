import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Api } from './app/api/contract';
import { createRemoteApi } from './app/api/remote'; // the same file the phone app uses
import type { CampaignInput } from './app/types';
import { KEY, paystack as fake, sign, startFakes } from './fakes';

const ADMIN_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://postgres@127.0.0.1:5432/postgres';
let fakes: Awaited<ReturnType<typeof startFakes>>, server: Server, base: string, sql: (q: string, p?: any[]) => Promise<any[]>, jobs: typeof import('../src/jobs.js'), pool: pg.Pool, admin: pg.Client;
const dbName = 'abato_test_' + randomUUID().slice(0, 8);
interface Person { id: string; api: Api; token: string }
let host: Person, ama: Person, kofi: Person, guest: Api;

async function person(name: string): Promise<Person> {
  const id = randomUUID();
  await sql('insert into auth.users (id, email, raw_user_meta_data) values ($1,$2,$3)', [id, `${name.replace(' ', '.').toLowerCase()}-${id.slice(0, 4)}@example.com`, { full_name: name }]);
  const token = await fakes.token(id), api = createRemoteApi(base, async () => token);
  await api.updateMe({ name, setupDone: true });
  return { id, api, token };
}
beforeAll(async () => {
  fakes = await startFakes();
  admin = new pg.Client(ADMIN_URL); await admin.connect(); await admin.query(`create database ${dbName}`);
  const u = new URL(ADMIN_URL); u.pathname = '/' + dbName;
  Object.assign(process.env, { DATABASE_URL: u.toString(), SUPABASE_URL: fakes.url, SUPABASE_SECRET_KEY: 'x', PAYSTACK_SECRET_KEY: KEY, PAYSTACK_URL: fakes.url, EXPO_PUSH_URL: fakes.url + '/push', PUBLIC_API_URL: 'https://api.test', WEB_URL: 'https://abato.test', ADMIN_URL: 'https://admin.abato.test', ADMIN_EMAILS: 'Boss@Example.com', RATE_LIMITS: 'off' });
  pool = (await import('../src/db.js')).pool;
  sql = async (q, p) => (await pool.query(q, p)).rows;
  // The parts of Supabase that the migration expects.
  await pool.query(`create schema auth; create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb, raw_app_meta_data jsonb default '{"providers":["google"]}', email_confirmed_at timestamptz default now());
    do $$ begin if not exists (select 1 from pg_roles where rolname='anon') then create role anon; create role authenticated; end if; end $$; grant usage on schema public to anon, authenticated;
    alter default privileges in schema public grant all on tables to anon, authenticated; alter default privileges in schema public grant execute on functions to anon, authenticated;`);
  const { migrate } = await import('../src/migrate.js'); await migrate(); await migrate();
  jobs = await import('../src/jobs.js');
  server = (await import('../src/app.js')).createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  guest = createRemoteApi(base, async () => null);
  [host, ama, kofi] = [await person('Host One'), await person('Ama One'), await person('Kofi One')];
}, 30000);
afterAll(async () => { server?.close(); await new Promise((r) => setTimeout(r, 200)); await pool?.end(); await admin?.query(`drop database if exists ${dbName} with (force)`); await admin?.end(); fakes?.stop(); });
beforeEach(() => { fake.transferError = null; fake.startFails = false; });

const DAY = 864e5, at = (ms: number) => new Date(Date.now() + ms).toISOString();
const input = (over: Partial<CampaignInput> = {}): CampaignInput => ({
  title: 'Best Business Owners', description: 'd', rules: 'r', type: 'awards', topic: 'business', voteModel: 'paid', cover: { art: 'weave', imageUrl: null }, startsAt: at(-1000), endsAt: at(3 * DAY),
  categories: [{ id: 'cat-1', name: 'Food' }, { id: 'cat-2', name: 'Fashion' }], contestants: ['A', 'B', 'C', 'D'].map((n, i) => ({ id: `tmp-${n}`, categoryId: i < 2 ? 'cat-1' : 'cat-2', name: `Person ${n}`, tagline: '', bio: '', photoUrl: null })),
  split: { organiser: 35, first: 30, second: 15, third: 10 }, extraPrizes: ['Trophy', '', ''], resultsVisibility: 'live', applicationsOpen: true, ...over,
});
const solo = (over: Partial<CampaignInput> = {}) => input({ type: 'contest', categories: [{ id: 'cat-1', name: 'Main' }], contestants: input().contestants.map((c) => ({ ...c, categoryId: 'cat-1' })), ...over });
const buy = (api: Api, code: string, votes: number) => api.checkout({ code, votes, email: 'voter@example.com', anonymous: false, returnUrl: 'abato://pay' });
async function hook(event: string, data: object, signature?: string) {
  const body = JSON.stringify({ event, data });
  return (await fetch(`${base}/webhooks/paystack`, { method: 'POST', headers: { 'x-paystack-signature': signature ?? sign(body), 'Content-Type': 'application/json' }, body })).status;
}
async function paid(reference: string) { const c = fake.charges.get(reference)!; c.status = 'success'; expect(await hook('charge.success', { ...c, reference })).toBe(200); }
const vote = async (code: string, votes: number, api = guest) => { const p = await buy(api, code, votes); await paid(p.reference); return p.reference; };
const close = async (id: string) => { await sql(`update campaigns set starts_at = now() - interval '2 days', ends_at = now() - interval '6 minutes' where id = $1`, [id]); await jobs.moveCampaigns(); };
const fails = (p: Promise<unknown>, code: string, status?: number) => expect(p).rejects.toMatchObject({ code, ...(status ? { status } : {}) });

describe('login', () => {
  it('makes a profile and protects private paths', async () => {
    expect(await ama.api.getMe()).toMatchObject({ name: 'Ama One', points: 0, setupDone: true, payout: null });
    await fails(guest.getMe(), 'unauthorized', 401);
    for (const over of [{ exp: '-1h' }, { iss: 'https://evil.test' }, { aud: 'other' }]) await fails(createRemoteApi(base, async () => fakes.token(ama.id, over)).getMe(), 'unauthorized', 401);
    await fails(createRemoteApi(base, async () => 'rubbish').getMe(), 'unauthorized', 401);
    await fails(createRemoteApi(base, async () => fakes.token(randomUUID())).getMe(), 'unauthorized', 401);
  });
  it('ignores fields people may not set and rewards a referral once', async () => {
    const p = await person('New Person'); await sql('update profiles set setup_done = false where id = $1', [p.id]);
    const code = (await kofi.api.getMe()).referralCode, before = (await kofi.api.getMe()).points;
    await fails(p.api.updateMe({ referredBy: 'NOPE1234' }), 'invalid');
    const me = await p.api.updateMe({ points: 9999, verified: true, referredBy: code, setupDone: true } as any);
    expect(me).toMatchObject({ points: 50, verified: false });
    await p.api.updateMe({ referredBy: code });
    expect((await p.api.getMe()).points).toBe(50); expect((await kofi.api.getMe()).points).toBe(before + 50);
  });
  it('cleans photos and refuses other files and other addresses', async () => {
    const png = await sharp({ create: { width: 2400, height: 900, channels: 3, background: 'red' } }).png().toBuffer();
    const url = await ama.api.uploadImage(`data:image/png;base64,${png.toString('base64')}`);
    expect(url).toMatch(/\/uploads\/.*\.webp$/); expect((await ama.api.updateMe({ avatarUrl: url })).avatarUrl).toBe(url);
    await fails(ama.api.uploadImage(`data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>').toString('base64')}`), 'invalid');
    await fails(ama.api.updateMe({ avatarUrl: 'https://evil.test/x.png' }), 'invalid');
  });
  it('keeps tables and money functions away from the public key', async () => {
    const c = await pool.connect();
    try { await c.query('begin'); await c.query('set local role anon'); expect((await c.query('select * from profiles')).rowCount).toBe(0); await expect(c.query(`select confirm_payment('x',1,1)`)).rejects.toThrow(/permission/); } finally { await c.query('rollback'); c.release(); }
  });
});

describe('campaigns', () => {
  it('saves a draft, publishes it and gives real ids and codes', async () => {
    const d = await host.api.createCampaign(input({ startsAt: at(DAY) }), false);
    expect(d).toMatchObject({ status: 'draft', votePrice: 500, isOwner: true }); expect(d.categories[0].id).not.toBe('cat-1'); expect(d.contestants.map((k) => k.name)).toEqual(['Person A', 'Person B', 'Person C', 'Person D']);
    await fails(ama.api.getCampaign(d.id), 'not_found', 404);
    const again = { ...input({ startsAt: at(DAY) }), categories: d.categories, contestants: d.contestants.slice(0, 2).map((k) => ({ ...k, name: k.name + '!' })).concat(d.contestants.slice(2)) as any };
    const p = await host.api.updateCampaign(d.id, again, true);
    expect(p.status).toBe('scheduled'); expect(p.contestants.map((k) => k.id).sort()).toEqual(d.contestants.map((k) => k.id).sort());
    expect(new Set(p.contestants.map((k) => k.code)).size).toBe(4); expect(p.contestants[0].code).toMatch(/^BBO\d{3}$/);
    await fails(ama.api.updateCampaign(d.id, again, true), 'forbidden', 403);
    await sql(`update campaigns set starts_at = now() - interval '1 minute' where id = $1`, [d.id]); await jobs.moveCampaigns();
    expect((await guest.getCampaign(d.id)).status).toBe('live');
    await fails(host.api.updateCampaign(d.id, again, true), 'locked', 409);
  });
  it('checks what is published', async () => {
    await fails(host.api.createCampaign(input({ split: { organiser: 50, first: 30, second: 15, third: 10 } }), true), 'invalid');
    await fails(host.api.createCampaign(input({ applicationsOpen: false, contestants: input().contestants.slice(0, 3) }), true), 'invalid');
    await fails(host.api.createCampaign(input({ endsAt: at(60000) }), true), 'invalid');
    await fails(host.api.createCampaign(input({ title: 'abc' }), false), 'invalid');
  });
  it('lists, searches, saves and deletes', async () => {
    const c = await host.api.createCampaign(input({ title: 'Zebra 100% Awards' }), true);
    expect((await guest.listCampaigns({ q: '100%' })).map((x) => x.id)).toEqual([c.id]);
    expect((await guest.listCampaigns({ q: c.contestants[0].code.toLowerCase() })).map((x) => x.id)).toEqual([c.id]);
    await ama.api.setSaved(c.id, true); expect((await ama.api.listCampaigns({ scope: 'saved' }))[0]).toMatchObject({ id: c.id, saved: true });
    await ama.api.setSaved(c.id, false); expect(await ama.api.listCampaigns({ scope: 'saved' })).toEqual([]);
    for (const sort of ['popular', 'ending', 'newest'] as const) expect((await guest.listCampaigns({ status: 'live', sort })).length).toBeGreaterThan(0);
    const d = await host.api.createCampaign(input(), false); await host.api.deleteCampaign(d.id); await fails(host.api.deleteCampaign(c.id), 'invalid');
    await fails(guest.getCampaign('nonsense'), 'not_found', 404);
  });
  it('never sends hidden numbers', async () => {
    for (const v of ['ranks', 'hidden'] as const) {
      const c = await host.api.createCampaign(solo({ resultsVisibility: v }), true); await vote(c.contestants[2].code, 7);
      const p = await guest.getCampaign(c.id), r = await guest.getResults(c.id), l = (await guest.listCampaigns({})).find((x) => x.id === c.id)!;
      expect([p.totalVotes, p.prizePool, r.totalVotes, r.pool, r.organiserPayout, l.totalVotes]).toEqual(Array(6).fill(null));
      expect(p.contestants.every((k) => k.votes === null)).toBe(true);
      if (v === 'hidden') { expect(p.contestants.every((k) => k.rank === null)).toBe(true); expect(r).toMatchObject({ hidden: true }); expect(r.categories[0].standings).toEqual([]); expect(p.contestants[0].id).not.toBe(c.contestants[2].id); }
      else { expect(r.categories[0].standings[0]).toMatchObject({ rank: 1, votes: null, share: null, payout: null }); expect(r.categories[0].standings[0].contestant.id).toBe(c.contestants[2].id); }
      expect((await host.api.getCampaign(c.id)).totalVotes).toBe(7);
      expect((await guest.leaderboard('contestants', 'week')).some((x) => x.id === c.contestants[2].id)).toBe(false);
      await close(c.id); expect((await guest.getCampaign(c.id)).totalVotes).toBe(7);
    }
  });
  it('handles applications', async () => {
    const c = await host.api.createCampaign(solo(), true), form = { categoryId: c.categories[0].id, name: 'Ama', tagline: 't', bio: '', photoUrl: null };
    const k = await ama.api.applyToCampaign(c.id, form); expect(k.status).toBe('pending');
    await fails(ama.api.applyToCampaign(c.id, form), 'already_applied', 409);
    expect((await guest.getCampaign(c.id)).contestants.some((x) => x.id === k.id)).toBe(false); expect((await host.api.getCampaign(c.id)).contestants.some((x) => x.id === k.id)).toBe(true);
    await fails(guest.findByCode(k.code), 'not_found'); await fails(kofi.api.setContestantStatus(k.id, 'approved'), 'forbidden');
    await ama.api.withdrawApplication(k.id); const k2 = await ama.api.applyToCampaign(c.id, form);
    await host.api.setContestantStatus(k2.id, 'approved'); expect((await guest.findByCode(k2.code.toLowerCase())).contestant.name).toBe('Ama');
    expect((await ama.api.notifications())[0].title).toBe('You are in'); expect((await host.api.notifications()).some((n) => n.title === 'New application')).toBe(true);
    expect((await ama.api.getCampaign(c.id)).contestants.find((x) => x.id === k2.id)!.userId).toBe(ama.id); expect((await guest.getCampaign(c.id)).contestants.every((x) => x.userId === null)).toBe(true);
  });
});

describe('paid votes', () => {
  it('counts a payment once, however often Paystack says so', async () => {
    const c = await host.api.createCampaign(solo(), true), code = c.contestants[0].code;
    const p = await buy(guest, code, 3); expect(p).toMatchObject({ status: 'pending', amount: 1500, votes: 3, authorizationUrl: `https://checkout.test/${p.reference}` });
    expect(await hook('charge.success', { reference: p.reference, amount: 1500, id: 1, currency: 'GHS' }, 'bad')).toBe(401);
    expect((await guest.getCampaign(c.id)).totalVotes).toBe(0);
    await Promise.all([paid(p.reference), paid(p.reference), paid(p.reference)]);
    expect((await guest.getCampaign(c.id)).totalVotes).toBe(3);
    expect(await guest.getPayment(p.reference)).toMatchObject({ status: 'success', email: 'v***@example.com' });
  });
  it('adds up many payments at the same time', async () => {
    const c = await host.api.createCampaign(solo(), true);
    await Promise.all(Array.from({ length: 80 }, (_, i) => vote(c.contestants[i % 4].code, 2))); expect((await guest.getCampaign(c.id)).totalVotes).toBe(160);
    expect((await sql('select deadlocks from pg_stat_database where datname = current_database()'))[0].deadlocks).toBe(0);
  });
  it('refuses wrong amounts and gives late money back', async () => {
    const c = await host.api.createCampaign(solo(), true), p = await buy(guest, c.contestants[0].code, 10); fake.charges.get(p.reference)!.amount = 500; await paid(p.reference);
    expect((await guest.getCampaign(c.id)).totalVotes).toBe(0);
    const late = await buy(guest, c.contestants[0].code, 1); await close(c.id); await paid(late.reference);
    fake.refunds.length = 0; await jobs.sendRefunds(); await jobs.sendRefunds();
    expect(fake.refunds.sort()).toEqual([fake.charges.get(p.reference)!.id, fake.charges.get(late.reference)!.id].sort());
    await hook('refund.processed', { transaction_reference: late.reference }); expect((await sql('select refund_state from payments where reference = $1', [late.reference]))[0].refund_state).toBe('done');
  });
  it('checks the order before asking for money', async () => {
    const c = await host.api.createCampaign(solo(), true), code = c.contestants[0].code, ok = { code, votes: 1, email: 'a@b.co', anonymous: false, returnUrl: 'abato://pay' };
    for (const x of [{ votes: 0 }, { votes: 1.5 }, { votes: 99999 }, { email: 'nope' }, { returnUrl: 'https://evil.test/pay' }, { returnUrl: 'https://abato.test.evil.test/' }, { returnUrl: 'exp://1.2.3.4' }]) await fails(guest.checkout({ ...ok, ...x }), 'invalid', 400);
    await guest.checkout({ ...ok, returnUrl: 'https://abato.test/pay' });
    await host.api.campaignAction(c.id, 'pause'); await fails(guest.checkout(ok), 'paused'); await host.api.campaignAction(c.id, 'resume');
    fake.startFails = true; await fails(guest.checkout(ok), 'payments_unavailable', 502); fake.startFails = false;
    await sql(`update campaigns set starts_at = now() - interval '1 day', ends_at = now() - interval '1 second' where id = $1`, [c.id]); await fails(guest.checkout(ok), 'closed'); expect((await guest.getCampaign(c.id)).status).toBe('ended');
    await fails(host.api.campaignAction(c.id, 'settle'), 'counting', 409);
  });
  it('finds a payment when the webhook never comes, and brings people back', async () => {
    const c = await host.api.createCampaign(solo(), true), p = await buy(ama.api, c.contestants[0].code, 4), back = await fetch(`${base}/paystack/return?reference=${p.reference}`, { redirect: 'manual' });
    expect([back.status, back.headers.get('location')]).toEqual([302, `abato://pay?reference=${p.reference}`]);
    fake.charges.get(p.reference)!.status = 'success'; await sql(`update payments set created_at = now() - interval '10 minutes' where reference = $1`, [p.reference]);
    expect(await ama.api.getPayment(p.reference)).toMatchObject({ status: 'success', email: 'voter@example.com' }); expect((await ama.api.myVotes())[0].reference).toBe(p.reference);
    const q = await buy(guest, c.contestants[0].code, 1); fake.charges.get(q.reference)!.status = 'success'; expect((await guest.cancelPayment(q.reference)).status).toBe('success');
    const r = await buy(guest, c.contestants[0].code, 1); expect((await guest.cancelPayment(r.reference)).status).toBe('cancelled'); await paid(r.reference); expect((await guest.getPayment(r.reference)).status).toBe('success');
    const s = await buy(guest, c.contestants[0].code, 1); fake.charges.get(s.reference)!.status = 'success'; await jobs.reconcile(); expect((await guest.getCampaign(c.id)).totalVotes).toBe(7);
  });
  it('refunds when a contestant is removed or a campaign is cancelled', async () => {
    const c = await host.api.createCampaign(solo(), true); await vote(c.contestants[0].code, 5, ama.api); await vote(c.contestants[1].code, 2); await jobs.sendRefunds(); fake.refunds.length = 0;
    await host.api.setContestantStatus(c.contestants[0].id, 'disqualified'); await jobs.sendRefunds(); expect(fake.refunds.length).toBe(1); expect((await guest.getCampaign(c.id)).totalVotes).toBe(2);
    expect((await ama.api.myVotes())[0].status).toBe('cancelled');
    await host.api.campaignAction(c.id, 'cancel'); await jobs.sendRefunds(); expect(fake.refunds.length).toBe(2); await fails(host.api.campaignAction(c.id, 'resume'), 'invalid');
  });
  it('repeats an answer for the same idempotency key', async () => {
    const c = await host.api.createCampaign(solo(), true), body = JSON.stringify({ code: c.contestants[0].code, votes: 1, email: 'a@b.co', returnUrl: 'abato://pay' });
    const go = () => fetch(`${base}/votes/checkout`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'same-key' }, body });
    const one: any = await (await go()).json(); await new Promise((r) => setTimeout(r, 50)); const two: any = await (await go()).json(); expect(two.reference).toBe(one.reference);
  });
});

describe('free votes', () => {
  it('lets each person vote once, even with two taps', async () => {
    const c = await host.api.createCampaign(input({ type: 'poll', voteModel: 'free', categories: [{ id: 'cat-1', name: 'Main' }], contestants: solo().contestants }), true), [a, b] = c.contestants;
    const r = await Promise.allSettled([ama.api.castFreeVote(a.id), ama.api.castFreeVote(b.id), ama.api.castFreeVote(a.id)]);
    expect(r.filter((x) => x.status === 'fulfilled').length).toBe(1); expect((r.find((x) => x.status === 'rejected') as any).reason.code).toBe('already_voted');
    expect(await ama.api.getCampaign(c.id)).toMatchObject({ totalVotes: 1, votePrice: 0, freeVotesUsed: [c.categories[0].id] }); expect((await ama.api.myVotes())[0]).toMatchObject({ amount: 0, votes: 1 });
    await fails(guest.castFreeVote(a.id), 'unauthorized'); await fails(buy(guest, a.code, 1), 'invalid');
  });
});

describe('prizes and wallet', () => {
  it('pays winners, the host and unclaimed prizes exactly once', async () => {
    const c = await host.api.createCampaign(solo(), true), k = await ama.api.applyToCampaign(c.id, { categoryId: c.categories[0].id, name: 'Ama', tagline: 't', bio: '', photoUrl: null });
    await host.api.setContestantStatus(k.id, 'approved'); const code = (await guest.getContestant(k.id)).contestant.code;
    await vote(code, 60); await vote(c.contestants[0].code, 30); await vote(c.contestants[1].code, 10); // GH₵500
    const w0 = await ama.api.getWallet(); expect(w0.pending).toBeGreaterThanOrEqual(15000);
    const res = await guest.getResults(c.id); expect(res).toMatchObject({ pool: 50000, organiserPayout: 17500, final: false }); expect(res.categories[0].standings.map((s) => s.payout)).toEqual([15000, 7500, 5000, 0, 0]);
    await close(c.id); expect((await ama.api.notifications()).some((n) => n.title === 'You finished in the top three')).toBe(true);
    await sql('update campaigns set on_hold = true where id = $1', [c.id]); await fails(host.api.campaignAction(c.id, 'settle'), 'on_hold', 409); await sql('update campaigns set on_hold = false where id = $1', [c.id]);
    await Promise.allSettled([host.api.campaignAction(c.id, 'settle'), host.api.campaignAction(c.id, 'settle'), jobs.payWinners()]);
    expect((await guest.getResults(c.id)).final).toBe(true); expect((await ama.api.getWallet()).available).toBe(w0.available + 15000);
    expect(await sql(`select user_id, amount from ledger where campaign_id = $1 order by amount`, [c.id])).toEqual([{ user_id: ama.id, amount: 15000 }, { user_id: host.id, amount: 17500 }]);
    expect((await sql('select amount from unclaimed_prizes where campaign_id = $1 order by amount', [c.id])).map((x) => x.amount)).toEqual([5000, 7500]);
    // The team hands over a prize to a winner who had no account.
    const post = (t: string) => fetch(`${base}/admin/unclaimed-prizes/${c.contestants[0].id}/assign`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'x@y.co' }) });
    expect((await post(ama.token)).status).toBe(403);
    const { config } = await import('../src/config.js'); config.admins.add(host.id); const email = (await kofi.api.getMe()).email, h = { Authorization: `Bearer ${host.token}`, 'Content-Type': 'application/json' };
    const give = () => fetch(`${base}/admin/unclaimed-prizes/${c.contestants[0].id}/assign`, { method: 'POST', headers: h, body: JSON.stringify({ email }) }); expect((await give()).status).toBe(204); expect((await give()).status).toBe(404);
    expect((await kofi.api.getWallet()).ledger[0]).toMatchObject({ title: 'Second place prize', amount: 7500 });
  });
  it('pays by itself after the dispute window', async () => {
    const c = await host.api.createCampaign(solo(), true); await vote(c.contestants[0].code, 1); await close(c.id); await jobs.payWinners(); expect((await guest.getCampaign(c.id)).status).toBe('ended');
    await sql(`update campaigns set starts_at = now() - interval '9 days', ends_at = now() - interval '49 hours' where id = $1`, [c.id]); await jobs.payWinners(); expect((await guest.getCampaign(c.id)).status).toBe('settled');
  });
  it('withdraws safely', async () => {
    const state = async (id: string) => (await ama.api.getWallet()).ledger.find((l) => l.id === id)!.status;
    const start = (await ama.api.getWallet()).available, later = () => sql(`update ledger set created_at = now() - interval '3 minutes' where status = 'pending'`), old = () => sql(`update ledger set transfer_sent_at = now() - interval '11 minutes' where status = 'pending'`); fake.transfers.length = 0;
    await fails(ama.api.withdraw(1000), 'no_payout_account');
    await fails(ama.api.savePayout({ method: 'momo', provider: 'MTN MoMo', number: '0249999999', name: 'Ama One' }), 'invalid'); await fails(ama.api.savePayout({ method: 'momo', provider: 'Fake Cash', number: '0240000001', name: 'Ama One' }), 'invalid');
    expect((await ama.api.savePayout({ method: 'momo', provider: 'MTN MoMo', number: '+233240000001', name: 'Ama Typed' })).payout).toEqual({ method: 'momo', provider: 'MTN MoMo', number: '0240000001', name: 'REAL NAME' });
    await fails(ama.api.withdraw(500), 'below_minimum'); await fails(ama.api.withdraw(start + 1), 'insufficient_funds');
    const both = await Promise.allSettled([ama.api.withdraw(start), ama.api.withdraw(start)]); expect(both.filter((x) => x.status === 'fulfilled').length).toBe(1); expect((await ama.api.getWallet()).available).toBe(0);
    const w = (both.find((x) => x.status === 'fulfilled') as any).value; await jobs.sendWithdrawals(); expect(fake.transfers.length).toBe(0);
    await fails(kofi.api.cancelWithdrawal(w.id), 'already_sent'); await ama.api.cancelWithdrawal(w.id); expect((await ama.api.getWallet()).available).toBe(start);
    // Sent, then it fails: the money comes back.
    const first = await ama.api.withdraw(1000); await later(); await Promise.all([jobs.sendWithdrawals(), jobs.sendWithdrawals()]); expect(fake.transfers.length).toBe(1); const t = fake.transfers[0]; expect(t).toMatchObject({ amount: 1000, recipient: 'RCP_0240000001', source: 'balance' });
    await fails(ama.api.cancelWithdrawal(first.id), 'already_sent'); await hook('transfer.failed', { reference: t.reference }); await hook('transfer.failed', { reference: t.reference }); expect((await ama.api.getWallet()).available).toBe(start);
    // No answer from Paystack: never send blindly again.
    const second = await ama.api.withdraw(1000); await later(); fake.transferError = 'drop'; await jobs.sendWithdrawals(); fake.transferError = null; await jobs.sendWithdrawals(); expect(fake.transfers.length).toBe(1);
    const ref = (await sql(`select transfer_reference r from ledger where status = 'pending'`))[0].r; fake.transferStatus.set(ref, 'success'); await old(); await jobs.sendWithdrawals(); expect(fake.transfers.length).toBe(1); expect(await state(second.id)).toBe('paid');
    // Paystack never saw it: send with the same reference.
    await ama.api.withdraw(1000); await later(); fake.transferError = 'drop'; await jobs.sendWithdrawals(); fake.transferError = null; await old(); await jobs.sendWithdrawals(); expect(fake.transfers.length).toBe(2); await hook('transfer.success', { reference: fake.transfers[1].reference });
    // Our Paystack balance is empty: keep waiting.
    const last = await ama.api.withdraw(1000); await later(); fake.transferError = { status: 400, message: 'Your balance is not enough to fulfil this request' }; await jobs.sendWithdrawals(); expect(await state(last.id)).toBe('pending'); fake.transferError = null; await jobs.sendWithdrawals(); expect(fake.transfers.length).toBe(3); await hook('transfer.success', { reference: fake.transfers[2].reference });
    await ama.api.savePayout({ method: 'bank', provider: 'GCB Bank', number: '12345678901', name: 'Ama One' }); await fails(ama.api.withdraw(1000), 'account_changed', 409); expect((await ama.api.listBanks())).toContain('GCB Bank');
  });
});

describe('admin', () => {
  type Call = (method: string, path: string, body?: object) => Promise<{ status: number; body: any }>;
  const as = (p: Person): Call => async (method, path, body) => {
    const r = await fetch(`${base}/admin${path}`, { method, headers: { Authorization: `Bearer ${p.token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }), t = await r.text();
    return { status: r.status, body: r.headers.get('content-type')?.includes('json') ? JSON.parse(t) : t };
  };
  let boss: Call, manager: Call, support: Call, bossP: Person, managerP: Person, supportP: Person;
  const why = { reason: 'Checked by a test' };
  beforeAll(async () => {
    const id = randomUUID(); await sql(`insert into auth.users (id, email, raw_user_meta_data) values ($1,'boss@example.com','{"full_name":"The Boss"}')`, [id]);
    const token = await fakes.token(id); bossP = { id, token, api: createRemoteApi(base, async () => token) }; boss = as(bossP);
    managerP = await person('Mia Manager'); supportP = await person('Sam Support'); manager = as(managerP); support = as(supportP);
    for (const [p, role] of [[managerP, 'manager'], [supportP, 'support']] as const) expect((await boss('POST', '/team', { email: (await p.api.getMe()).email, role })).status).toBe(204);
  });
  it('lets in the team only, each with their own rights', async () => {
    expect((await as(ama)('GET', '/me')).status).toBe(403); expect((await fetch(`${base}/admin/me`)).status).toBe(401);
    expect((await boss('GET', '/me')).body).toMatchObject({ name: 'The Boss', role: 'owner' }); expect((await support('GET', '/me')).body.role).toBe('support');
    // The right email from a login that is not Google, or not confirmed, is not enough.
    await sql(`update auth.users set raw_app_meta_data = '{"providers":["email"]}' where id = $1`, [bossP.id]); expect((await boss('GET', '/me')).status).toBe(403);
    await sql(`update auth.users set raw_app_meta_data = '{"providers":["google"]}', email_confirmed_at = null where id = $1`, [bossP.id]); expect((await boss('GET', '/me')).status).toBe(403); await sql('update auth.users set email_confirmed_at = now() where id = $1', [bossP.id]);
    expect((await support('POST', `/users/${ama.id}/suspend`, why)).status).toBe(403); expect((await manager('PATCH', '/config', { votePrice: 1000 })).status).toBe(403); expect((await manager('POST', '/team', { email: 'x@y.co', role: 'owner' })).status).toBe(403); expect((await support('GET', '/export/users')).status).toBe(403);
    expect((await boss('DELETE', `/team/${bossP.id}`)).status).toBe(400); expect((await boss('GET', '/team')).body.map((t: any) => t.role).filter((r: string) => r !== 'owner')).toEqual(['manager', 'support']);
    const r = await fetch(`${base}/admin/me`, { method: 'OPTIONS', headers: { Origin: 'https://admin.abato.test', 'Access-Control-Request-Method': 'GET' } }); expect(r.headers.get('access-control-allow-origin')).toBe('https://admin.abato.test');
  });
  it('opens every page', async () => {
    for (const p of ['/overview', '/overview?days=90', '/search?q=best', '/system', '/campaigns', '/campaigns?status=hold&sort=income', '/campaigns?q=person&sort=votes', '/users', '/users?show=hosts', '/users?show=balance', '/payments', '/payments?status=refunds&q=voter', '/payments?status=refund_failed', '/withdrawals', '/withdrawals?status=paid&q=ama', '/unclaimed-prizes', '/unclaimed-prizes?show=given', '/reports', '/reports?status=closed', '/announcements', '/config', '/team', '/activity', '/activity?type=user', `/users/${ama.id}`]) { const r = await support('GET', p); expect([p, r.status]).toEqual([p, 200]); }
    const o = (await boss('GET', '/overview')).body; expect(o.daily.length).toBe(30); expect(o.owed.paystack).toBe(123456); expect(o.daily.reduce((n: number, d: any) => n + d.gross, 0)).toBe(o.money.gross); expect(o.daily.reduce((n: number, d: any) => n + d.votes, 0)).toBe(o.votes.now);
    expect((await support('GET', `/users/${ama.id}`)).body.payout?.number ?? '••••••').toContain('•');
  });
  it('manages a campaign and writes down who did it', async () => {
    const c = await host.api.createCampaign(solo({ title: 'Admin Test Vote' }), true); await vote(c.contestants[0].code, 4, ama.api); const ref = await vote(c.contestants[0].code, 6); await vote(c.contestants[1].code, 3);
    expect((await support('POST', `/campaigns/${c.id}/hold`, {})).status).toBe(400); expect((await support('POST', `/campaigns/${c.id}/hold`, why)).status).toBe(204); expect((await support('POST', `/campaigns/${c.id}/cancel`, why)).status).toBe(403);
    expect((await manager('POST', `/campaigns/${c.id}/pause`, why)).status).toBe(204); expect((await guest.getCampaign(c.id)).status).toBe('paused'); await manager('POST', `/campaigns/${c.id}/resume`, {}); expect((await manager('POST', `/campaigns/${c.id}/feature`, { days: 2 })).status).toBe(204); expect((await guest.getCampaign(c.id)).featured).toBe(true);
    // One refund: the votes go and the money goes back once.
    await jobs.sendRefunds(); fake.refunds.length = 0; const twice = await Promise.all([manager('POST', `/payments/${ref}/refund`, why), manager('POST', `/payments/${ref}/refund`, why)]); expect(twice.map((x) => x.status).sort()).toEqual([204, 409]);
    expect((await guest.getCampaign(c.id)).totalVotes).toBe(7); await jobs.sendRefunds(); expect(fake.refunds.length).toBe(1); await hook('refund.failed', { transaction_reference: ref }); expect((await boss('GET', '/system')).body.alerts.some((a: any) => a.event === 'refund_failed' && a.ref === ref)).toBe(true);
    expect((await manager('POST', `/payments/${ref}/refund`, why)).status).toBe(204); expect((await guest.getCampaign(c.id)).totalVotes).toBe(7); await jobs.sendRefunds(); expect(fake.refunds.length).toBe(2);
    expect((await manager('PATCH', `/campaigns/${c.id}`, { title: 'Cleaner Title', ...why })).status).toBe(204); expect((await support('PATCH', `/campaigns/${c.id}`, { title: 'Nope Title', ...why })).status).toBe(403); expect((await support('PATCH', `/campaigns/${c.id}`, { note: 'Watch this' })).status).toBe(204);
    expect((await manager('POST', `/contestants/${c.contestants[1].id}/remove`, why)).status).toBe(204); expect((await guest.getCampaign(c.id)).totalVotes).toBe(4);
    await close(c.id); expect((await manager('POST', `/campaigns/${c.id}/settle`, {})).status).toBe(409); await manager('POST', `/campaigns/${c.id}/release`, {}); expect((await manager('POST', `/campaigns/${c.id}/settle`, {})).status).toBe(204);
    const paidRef = (await sql(`select reference r from payments where campaign_id = $1 and status = 'success' and refund_state is null`, [c.id]))[0].r; expect((await manager('POST', `/payments/${paidRef}/refund`, why)).body.error.code).toBe('settled');
    const d = (await support('GET', `/campaigns/${c.id}`)).body; expect(d).toMatchObject({ title: 'Cleaner Title', note: 'Watch this', status: 'settled', gross: 2000, hostShare: 700 }); expect(d.history.map((h: any) => h.action)).toEqual(['campaign.settle', 'campaign.release', 'contestant.remove', 'campaign.note', 'campaign.edit', 'campaign.feature', 'campaign.resume', 'campaign.pause', 'campaign.hold']); expect(d.history.at(-1)).toMatchObject({ admin: 'Sam Support', reason: why.reason });
  });
  it('pauses an account and protects the team', async () => {
    const p = await person('Trouble Maker'); expect((await manager('POST', `/users/${p.id}/suspend`, why)).status).toBe(204); await fails(p.api.getMe(), 'suspended', 403); await fails(p.api.createCampaign(solo(), true), 'suspended', 403);
    await manager('POST', `/users/${p.id}/unsuspend`, {}); expect((await p.api.getMe()).name).toBe('Trouble Maker'); await manager('POST', `/users/${p.id}/verify`, {}); expect((await p.api.getMe()).verified).toBe(true);
    expect((await manager('POST', `/users/${managerP.id}/suspend`, why)).status).toBe(400); expect((await manager('POST', `/users/${bossP.id}/suspend`, why)).status).toBe(400);
    expect((await manager('POST', `/users/${p.id}/points`, { amount: -5, ...why })).status).toBe(400); await manager('POST', `/users/${p.id}/points`, { amount: 40, ...why }); expect((await p.api.getMe()).points).toBe(40); await support('POST', `/users/${p.id}/message`, { title: 'Hello', body: 'A message for you' }); expect((await p.api.notifications())[0].title).toBe('Hello');
  });
  it('stops payments and withdrawals with one switch', async () => {
    const c = await host.api.createCampaign(solo(), true); await boss('PATCH', '/config', { paymentsPaused: true, withdrawalsPaused: true }); await fails(buy(guest, c.contestants[0].code, 1), 'payments_paused', 503); await fails(host.api.withdraw(1000), 'withdrawals_paused', 409);
    expect((await boss('PATCH', '/config', { paymentsPaused: false, withdrawalsPaused: false, votePrice: 700 })).body.votePrice).toBe(700); expect((await buy(guest, c.contestants[0].code, 1)).amount).toBe(500); expect((await host.api.createCampaign(solo(), true)).votePrice).toBe(700); await boss('PATCH', '/config', { votePrice: 500 });
    expect((await boss('GET', '/activity?type=settings')).body.rows[1].detail.votePrice).toEqual({ from: 500, to: 700 });
  });
  it('stops a withdrawal before it is sent', async () => {
    await host.api.savePayout({ method: 'momo', provider: 'MTN MoMo', number: '0240000001', name: 'Host One' }); const have = (await host.api.getWallet()).available, w = await host.api.withdraw(1000); expect((await manager('POST', `/withdrawals/${w.id}/cancel`, why)).status).toBe(204); expect((await host.api.getWallet()).available).toBe(have); expect((await manager('POST', `/withdrawals/${w.id}/cancel`, why)).status).toBe(409);
    const s = await host.api.withdraw(1000); await sql(`update ledger set transfer_sent_at = now() - interval '5 minutes' where id = $1`, [s.id]); fake.transferStatus.set((await sql('select transfer_reference r from ledger where id = $1', [s.id]))[0].r, 'success'); expect((await support('POST', `/withdrawals/${s.id}/check`)).body.status).toBe('paid');
  });
  it('closes reports, sends announcements and makes safe files', async () => {
    const c = await host.api.createCampaign(solo({ title: '=HYPERLINK("x")' }), true); await guest.report({ targetType: 'contestant', targetId: c.contestants[0].id, reason: 'Votes look unfair', detail: 'x' }); const r = (await support('GET', '/reports')).body.rows.find((x: any) => x.campaignId === c.id); expect(r).toMatchObject({ contestant: 'Person A', same: 1 });
    expect((await support('POST', `/reports/${r.id}/close`, { resolution: 'Looked fine' })).status).toBe(204); expect((await support('POST', `/reports/${r.id}/close`, { resolution: 'Again' })).status).toBe(409); expect((await support('GET', '/reports?status=closed')).body.rows[0].resolution).toBe('Looked fine');
    expect((await manager('POST', '/announcements', { title: 'Hello', body: 'Big news today', audience: 'everyone', href: 'https://evil.test' })).status).toBe(400); const a = (await manager('POST', '/announcements', { title: 'Hello all', body: 'Big news today', audience: 'hosts', href: '/explore' })).body; expect(a.people).toBeGreaterThan(0); expect((await host.api.notifications())[0]).toMatchObject({ title: 'Hello all', href: '/explore' }); expect((await support('GET', '/announcements')).body.rows[0].people).toBe(a.people);
    const csv = (await manager('GET', '/export/campaigns')).body as string; expect(csv).toContain(`"'=HYPERLINK(""x"")"`); expect(((await manager('GET', '/export/payments')).body as string).split('\r\n').length).toBeGreaterThan(50);
  });
});

describe('rewards and the rest', () => {
  it('counts points once', async () => {
    const p = await person('Points Person'); const r = await Promise.all([p.api.checkIn(), p.api.checkIn()]); expect(Math.max(...r.map((x) => x.points))).toBe(12); expect((await p.api.getRewards())).toMatchObject({ points: 12, streak: 1, checkedInToday: true });
    await sql(`update profiles set last_check_in = now() - interval '1 day' where id = $1`, [p.id]); expect(await p.api.checkIn()).toMatchObject({ streak: 2, points: 26 });
    await sql(`update profiles set last_check_in = now() - interval '3 days' where id = $1`, [p.id]); expect((await p.api.getRewards()).streak).toBe(0); expect((await p.api.checkIn()).streak).toBe(1);
    const c = await p.api.createCampaign(solo(), true); await fails(p.api.claimMission('share'), 'invalid'); await p.api.recordShare(c.contestants[0].id); await p.api.recordShare(c.contestants[0].id); await guest.recordShare(c.contestants[0].id);
    const before = (await p.api.getRewards()).points; await Promise.allSettled([p.api.claimMission('share'), p.api.claimMission('share')]); expect((await p.api.getRewards()).points).toBe(before + 30);
    await fails(p.api.redeemPerk('spotlight-1', c.id), 'invalid'); await sql('update profiles set points = 500 where id = $1', [p.id]); await fails(p.api.redeemPerk('spotlight-1', (await host.api.createCampaign(solo(), true)).id), 'invalid');
    expect((await p.api.redeemPerk('spotlight-1', c.id)).points).toBe(100); expect((await guest.getCampaign(c.id)).featured).toBe(true);
  });
  it('ranks, reports and shows analytics', async () => {
    const c = await host.api.createCampaign(solo(), true); await vote(c.contestants[0].code, 900, kofi.api); await vote(c.contestants[1].code, 900);
    const b = await guest.leaderboard('contestants', 'week'); expect(b.slice(0, 2).map((x) => [x.rank, x.score])).toEqual([[1, 900], [1, 900]]); expect((await host.api.leaderboard('organisers', 'all'))[0]).toMatchObject({ isMe: true, rank: 1 });
    expect((await kofi.api.leaderboard('voters', 'month')).find((x) => x.isMe)).toMatchObject({ score: 900 });
    const a = await host.api.getAnalytics(c.id); expect(a).toMatchObject({ votes: 1800, gross: 900000, organiserShare: 315000, payments: 2, supporters: 1 }); expect(a.daily.length).toBe(7); expect(a.daily[6].votes).toBe(1800); await fails(ama.api.getAnalytics(c.id), 'forbidden');
    await guest.report({ targetType: 'campaign', targetId: c.id, reason: 'It looks like a scam', detail: '' }); await host.api.postUpdate(c.id, 'Hello'); await host.api.editDetails(c.id, { description: 'New' }); expect(await guest.getCampaign(c.id)).toMatchObject({ description: 'New', updates: [{ text: 'Hello' }] });
    await ama.api.markRead('all'); expect((await ama.api.notifications()).every((n) => n.read)).toBe(true);
  });
  it('groups vote alerts and sends them to phones', async () => {
    const c = await host.api.createCampaign(solo({ resultsVisibility: 'hidden' }), true), k = await kofi.api.applyToCampaign(c.id, { categoryId: c.categories[0].id, name: 'Kofi', tagline: 't', bio: '', photoUrl: null }); await host.api.setContestantStatus(k.id, 'approved');
    await kofi.api.registerPushToken('ExponentPushToken[abcdefghij]'); await vote(k.code, 3); await vote(k.code, 4); fake.pushes.length = 0; await jobs.announceVotes(); await vote(k.code, 1); await jobs.announceVotes(); await new Promise((r) => setTimeout(r, 100));
    expect(fake.pushes).toEqual([{ to: 'ExponentPushToken[abcdefghij]', title: 'You got new votes', body: `Someone voted for you in ${c.title}.`, data: { href: `/contestant/${k.id}` } }]);
  });
  it('deletes an account only when nothing is owed', async () => {
    await fails(host.api.deleteMe(), 'has_balance', 409); const p = await person('Leaving Person'), c = await p.api.createCampaign(solo(), true); await fails(p.api.deleteMe(), 'hosting', 409);
    await p.api.campaignAction(c.id, 'cancel'); await p.api.createCampaign(solo(), false); await p.api.deleteMe(); expect(fake.deleted).toContain(p.id); await fails(p.api.getMe(), 'unauthorized', 401);
    expect((await sql('select name, email from profiles where id = $1', [p.id]))[0]).toEqual({ name: 'Deleted user', email: '' });
  });
  it('answers odd requests politely', async () => {
    const r = await fetch(`${base}/nothing`); expect([r.status, ((await r.json()) as any).error.code]).toEqual([404, 'not_found']);
    expect((await fetch(`${base}/reports`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' })).status).toBe(400);
    const o = (origin: string) => fetch(`${base}/config`, { headers: { Origin: origin } }).then((x) => x.headers.get('access-control-allow-origin')); expect(await o('https://evil.test')).not.toBe('https://evil.test'); expect(await o('https://abato.test')).toBe('https://abato.test');
  });
});
