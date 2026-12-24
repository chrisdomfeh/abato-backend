import { db, transaction } from './db.js';
import { log } from './errors.js';
import { cedis, notify } from './notify.js';
import { paystack, PaystackError, type Charge } from './paystack.js';

/** The only way paid votes are added. Called by the webhook, by checks from the app and by jobs. Safe to repeat. */
export async function confirmCharge(charge: Charge) {
  // A wrong currency is treated like a wrong amount: nothing is counted and the money goes back.
  const amount = charge.currency === 'GHS' ? charge.amount : 0;
  const { x } = (await transaction((tx) => tx.one('select confirm_payment($1, $2, $3) as x', [charge.reference, amount, charge.id])))!;
  if (x === 'wrong_amount' || x === 'unknown') log.alert(`payment_${x}`, { reference: charge.reference, amount: charge.amount, currency: charge.currency });
  else if (x !== 'already_done') log.info(`payment_${x}`, { reference: charge.reference });
  return x as string;
}

/** Asks Paystack about a payment that is still open. */
export async function checkPayment(reference: string) {
  await db.rows('update payments set checked_at = now() where reference = $1', [reference]);
  try {
    const charge = await paystack.verifyPayment(reference);
    if (charge.status === 'success') await confirmCharge(charge);
    else if (charge.status === 'failed') await db.rows(`update payments set status = 'failed' where reference = $1 and status = 'pending'`, [reference]);
  } catch (e) {
    if (!(e instanceof PaystackError)) throw e; // Paystack is slow or down: stay pending and ask again later
  }
}

/** Closes a withdrawal once the transfer has an answer. A failed one leaves the balance as it was before. */
export async function finishTransfer(reference: string, ok: boolean) {
  await transaction(async (tx) => {
    // A transfer can be reversed after it first succeeded.
    const l = await tx.one(`update ledger set status = $2 where transfer_reference = $1 and kind = 'withdrawal' and status = any($3) returning user_id, amount, detail`, [reference, ok ? 'paid' : 'failed', ok ? ['pending'] : ['pending', 'paid']]);
    if (!l) return;
    if (!ok) log.alert('transfer_failed', { reference });
    await notify(tx, [{ userId: l.user_id, kind: 'money', title: ok ? 'Withdrawal sent' : 'Withdrawal failed', body: ok ? `${cedis(l.amount)} went to ${l.detail}.` : `${cedis(l.amount)} is back in your balance. Check your payout account and try again.`, href: '/wallet' }]);
  });
}
export async function finishRefund(reference: string, ok: boolean) {
  await transaction(async (tx) => {
    const p = await tx.one(`update payments set refund_state = $2 where reference = $1 and refund_state in ('needed','sent') returning user_id, amount`, [reference, ok ? 'done' : 'failed']);
    if (!p) return;
    if (!ok) log.alert('refund_failed', { reference });
    else if (p.user_id) await notify(tx, [{ userId: p.user_id, kind: 'money', title: 'Refund sent', body: `${cedis(p.amount)} is on its way back to you.`, href: '/my-votes' }]);
  });
}
