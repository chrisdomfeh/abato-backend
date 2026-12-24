import type { Request, Response } from 'express';
import { db } from '../db.js';
import { log } from '../errors.js';
import { confirmCharge, finishRefund, finishTransfer } from '../payments.js';
import { paystack } from '../paystack.js';

/** Paystack repeats an event until it gets a 200, so an error here means "send it again". Every action is safe to repeat. */
export async function paystackWebhook(req: Request, res: Response) {
  if (!Buffer.isBuffer(req.body) || !paystack.signatureOk(req.body, req.get('x-paystack-signature'))) return void res.sendStatus(401);
  const { event, data } = JSON.parse(req.body.toString('utf8'));
  const paymentRef: string | undefined = data?.transaction_reference ?? data?.transaction?.reference;
  switch (event) {
    case 'charge.success': await confirmCharge(data); break;
    case 'transfer.success': await finishTransfer(data.reference, true); break;
    case 'transfer.failed': case 'transfer.reversed': await finishTransfer(data.reference, false); break;
    case 'refund.processed': if (paymentRef) await finishRefund(paymentRef, true); break;
    case 'refund.failed': if (paymentRef) await finishRefund(paymentRef, false); break;
    case 'charge.dispute.create':
      log.alert('dispute', { reference: paymentRef });
      if (paymentRef) await db.rows(`update campaigns set on_hold = true where status <> 'settled' and id = (select campaign_id from payments where reference = $1)`, [paymentRef]);
      break;
  }
  res.sendStatus(200);
}
