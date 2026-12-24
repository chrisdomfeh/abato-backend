import { db, transaction } from './db.js';
import { log } from './errors.js';
import { notify } from './notify.js';
import { checkPayment, confirmCharge, finishTransfer } from './payments.js';
import { paystack, PaystackError } from './paystack.js';
import { settle } from './routes/campaigns.js';

/** Every job claims its rows in the database first, so two servers can run them at the same time without doing work twice. */

export async function moveCampaigns() {
  await transaction(async (tx) => {
    for (const c of await tx.rows(`update campaigns set status = 'live' where status = 'scheduled' and starts_at <= now() returning id, title, organiser_id`)) {
      const people = await tx.rows(`select distinct user_id from contestants where campaign_id = $1 and status = 'approved' and user_id is not null and user_id <> $2`, [c.id, c.organiser_id]);
      await notify(tx, [
        { userId: c.organiser_id, kind: 'campaign', title: 'Voting is open', body: `People can now vote in ${c.title}.`, href: `/manage/${c.id}` },
        ...people.map((p) => ({ userId: p.user_id, kind: 'campaign' as const, title: 'Voting is open', body: `Share your code to collect votes in ${c.title}.`, href: `/campaign/${c.id}` })),
      ]);
    }
  });
  // New votes stop at ends_at. The extra 5 minutes let payments that are already on their way arrive.
  await transaction(async (tx) => {
    for (const c of await tx.rows(`update campaigns set status = 'ended' where status in ('live','paused') and ends_at <= now() - interval '5 minutes' returning id, title, organiser_id`)) {
      const top = await tx.rows(`select distinct user_id from (select user_id, rank() over (partition by category_id order by votes desc) as r from contestants where campaign_id = $1 and status = 'approved' and votes > 0) x where r <= 3 and user_id is not null`, [c.id]);
      await notify(tx, [
        { userId: c.organiser_id, kind: 'campaign', title: 'Voting has closed', body: `Check the results of ${c.title} and confirm them.`, href: `/manage/${c.id}` },
        ...top.map((p) => ({ userId: p.user_id, kind: 'campaign' as const, title: 'You finished in the top three', body: `${c.title} has closed. Prizes are paid after the results are checked.`, href: `/results/${c.id}` })),
      ]);
    }
  });
}

export async function sendWithdrawals() {
  const due = await db.rows(`update ledger set transfer_sent_at = now() where id in (
      select l.id from ledger l join profiles p on p.id = l.user_id where l.kind = 'withdrawal' and l.status = 'pending' and l.transfer_sent_at is null and l.created_at < now() - interval '2 minutes'
        and p.suspended_at is null and not (select withdrawals_paused from app_config) order by l.created_at limit 20 for no key update of l skip locked)
    returning id, user_id, amount, transfer_reference`);
  for (const l of due) await sendTransfer(l);
  // Sent, but no answer yet. Ask before doing anything else, because sending twice could pay twice.
  const waiting = await db.rows(`update ledger set transfer_sent_at = now() where id in (
      select id from ledger where kind = 'withdrawal' and status = 'pending' and transfer_sent_at < now() - interval '10 minutes' order by transfer_sent_at limit 20 for no key update skip locked)
    returning id, user_id, amount, transfer_reference`);
  for (const l of waiting) await checkTransfer(l);
}
/** Finds out what happened to a transfer that was sent. Also used by the dashboard. */
export async function checkTransfer(l: Record<string, any>) {
  try {
    const { status } = await paystack.verifyTransfer(l.transfer_reference);
    if (status === 'success') await finishTransfer(l.transfer_reference, true);
    else if (['failed', 'reversed', 'abandoned', 'rejected', 'blocked'].includes(status)) await finishTransfer(l.transfer_reference, false);
    else if (status === 'otp') log.alert('transfer_needs_otp', { reference: l.transfer_reference, help: 'Turn off the OTP for transfers in Paystack.' });
  } catch (e) {
    // Paystack has never seen it, so it is safe to send now. The reference stays the same.
    if (e instanceof PaystackError && e.sure && /not found/i.test(e.message)) await sendTransfer(l);
    else log.error('verify_transfer', e, { reference: l.transfer_reference });
  }
}
async function sendTransfer(l: Record<string, any>) {
  const a = await db.one('select paystack_recipient_code as code from payout_accounts where user_id = $1', [l.user_id]);
  if (!a) return finishTransfer(l.transfer_reference, false);
  try {
    await paystack.transfer({ amount: -l.amount, recipient: a.code, reference: l.transfer_reference, reason: 'Abato withdrawal' });
  } catch (e) {
    if (!(e instanceof PaystackError)) throw e;
    if (e.sure && /balance/i.test(e.message)) {
      // Our own Paystack balance is too low. That is not the person's fault: keep it waiting and try again.
      log.alert('paystack_balance_low', { needed: -l.amount });
      await db.rows(`update ledger set transfer_sent_at = null where id = $1 and status = 'pending'`, [l.id]);
    } else if (e.sure && !/reference/i.test(e.message)) await finishTransfer(l.transfer_reference, false);
    // Anything else, such as a timeout or a repeated reference, may have been sent. The check above finds out.
    log.error('transfer', e, { reference: l.transfer_reference });
  }
}

export async function sendRefunds() {
  const due = await db.rows(`update payments set refund_attempt_at = now() where reference in (
      select reference from payments where refund_state = 'needed' and paystack_id is not null and (refund_attempt_at is null or refund_attempt_at < now() - interval '30 minutes') order by confirmed_at limit 50 for no key update skip locked)
    returning reference, paystack_id`);
  for (const p of due) {
    let state = 'sent';
    try { await paystack.refund(p.paystack_id); } catch (e) {
      if (!(e instanceof PaystackError)) throw e;
      if (!e.sure || /balance/i.test(e.message)) { log.error('refund_later', e, { reference: p.reference }); continue; }
      // "Already refunded" means an earlier try worked even though its answer got lost.
      if (!/already|fully (reversed|refunded)|has been (reversed|refunded)/i.test(e.message)) { state = 'failed'; log.alert('refund_failed', { reference: p.reference, reason: e.message }); }
    }
    await db.rows(`update payments set refund_state = $2 where reference = $1 and refund_state = 'needed'`, [p.reference, state]);
  }
}

export async function checkOpenPayments() {
  const open = await db.rows(`select reference from payments where status = 'pending' and created_at < now() - interval '5 minutes' and (checked_at is null or checked_at < now() - interval '5 minutes') order by checked_at nulls first limit 50`);
  for (const p of open) await checkPayment(p.reference);
  await db.rows(`update payments set status = 'failed' where status = 'pending' and created_at < now() - interval '24 hours'`);
}
export async function payWinners() {
  const due = await db.rows(`select id from campaigns where status = 'ended' and not on_hold and ends_at < now() - (select dispute_window_hours from app_config) * interval '1 hour' limit 50`);
  for (const c of due) await transaction((tx) => settle(tx, c.id)).catch((e) => log.error('settle', e, { campaign: c.id }));
}
/** Tells contestants about new votes, at most every 15 minutes. */
export async function announceVotes() {
  await transaction(async (tx) => {
    const rows = await tx.rows(`with due as (select k.id, k.votes - k.votes_notified as fresh, c.title, c.results_visibility as shown from contestants k join campaigns c on c.id = k.campaign_id
        where k.user_id is not null and k.status = 'approved' and k.votes > k.votes_notified and c.status in ('live','paused') and (k.last_vote_notice is null or k.last_vote_notice < now() - interval '15 minutes') limit 200 for no key update of k skip locked)
      update contestants k set votes_notified = k.votes, last_vote_notice = now() from due where k.id = due.id returning k.id, k.user_id, due.fresh, due.title, due.shown`);
    // When the host hides counts, the number stays secret here too.
    await notify(tx, rows.map((r) => ({ userId: r.user_id, kind: 'vote' as const, title: r.shown === 'live' ? `${r.fresh} new ${r.fresh === 1 ? 'vote' : 'votes'}` : 'You got new votes', body: `Someone voted for you in ${r.title}.`, href: `/contestant/${r.id}` })));
  });
}
/** Compares Paystack's list with ours, and counts anything that slipped through. */
export async function reconcile() {
  const from = new Date(Date.now() - 2 * 864e5).toISOString();
  for (let page = 1; page <= 200; page++) {
    const list = await paystack.listPayments(from, page);
    for (const c of list) if (c.reference?.startsWith('ABT-') && (await confirmCharge(c)) !== 'already_done') log.alert('payment_was_missed', { reference: c.reference });
    if (list.length < 100) break;
  }
}
const cleanUp = () => db.rows(`delete from idempotency_keys where created_at < now() - interval '24 hours'`);

const MIN = 60000;
const JOBS: [string, number, () => Promise<unknown>][] = [
  ['moveCampaigns', MIN, moveCampaigns], ['sendWithdrawals', MIN, sendWithdrawals], ['announceVotes', MIN, announceVotes], ['checkOpenPayments', 5 * MIN, checkOpenPayments],
  ['sendRefunds', 10 * MIN, sendRefunds], ['payWinners', 15 * MIN, payWinners], ['cleanUp', 60 * MIN, cleanUp], ['reconcile', 24 * 60 * MIN, reconcile],
];
export const JOB_MINUTES = Object.fromEntries(JOBS.map(([name, every]) => [name, every / MIN]));
export function startJobs() {
  const timers = JOBS.map(([name, every, job]) => {
    let busy = false;
    const run = async () => {
      if (busy) return;
      busy = true;
      let error: string | null = null;
      try { await job(); } catch (e) { error = (e as Error).message; log.error(`job_${name}`, e); } finally { busy = false; }
      await db.rows(`insert into job_runs (name, last_run, last_ok, error) values ($1, now(), case when $2::text is null then now() end, $2)
        on conflict (name) do update set last_run = now(), last_ok = coalesce(excluded.last_ok, job_runs.last_ok), error = excluded.error`, [name, error]).catch(() => {});
    };
    setTimeout(run, 3000);
    return setInterval(run, every);
  });
  return () => timers.forEach(clearInterval);
}
