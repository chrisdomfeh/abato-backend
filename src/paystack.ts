import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

/** `sure` is true when Paystack clearly said no. When false, the request may still have gone through. */
export class PaystackError extends Error {
  constructor(message: string, public sure: boolean, public status = 0) { super(message); }
}
async function call<T = any>(method: 'GET' | 'POST', path: string, body?: object): Promise<T> {
  let res: Response, data: any;
  try {
    res = await fetch(config.paystackUrl + path, {
      method, signal: AbortSignal.timeout(20000),
      headers: { Authorization: `Bearer ${config.paystackKey}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    data = await res.json();
  } catch (e) { throw new PaystackError((e as Error).message, false); }
  if (!res.ok || !data?.status) throw new PaystackError(data?.message ?? `HTTP ${res.status}`, res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429, res.status);
  return data.data;
}
const q = encodeURIComponent;
export interface Charge { id: number; status: string; reference: string; amount: number; currency: string }

export const paystack = {
  startPayment: (b: { email: string; amount: number; reference: string; callback_url: string; metadata: object }) =>
    call<{ authorization_url: string }>('POST', '/transaction/initialize', { ...b, currency: 'GHS', channels: ['mobile_money', 'card'] }),
  verifyPayment: (ref: string) => call<Charge>('GET', `/transaction/verify/${q(ref)}`),
  listPayments: (from: string, page: number) => call<Charge[]>('GET', `/transaction?status=success&perPage=100&page=${page}&from=${q(from)}`),
  refund: (transaction: number) => call('POST', '/refund', { transaction }),
  banks: (type: 'ghipss' | 'mobile_money') => call<{ name: string; code: string }[]>('GET', `/bank?currency=GHS&type=${type}&perPage=100`),
  resolveAccount: (number: string, code: string) => call<{ account_name: string }>('GET', `/bank/resolve?account_number=${q(number)}&bank_code=${q(code)}`),
  recipient: (b: { type: string; name: string; account_number: string; bank_code: string }) => call<{ recipient_code: string }>('POST', '/transferrecipient', { ...b, currency: 'GHS' }),
  transfer: (b: { amount: number; recipient: string; reference: string; reason: string }) => call<{ status: string }>('POST', '/transfer', { ...b, source: 'balance', currency: 'GHS' }),
  balance: () => call<{ currency: string; balance: number }[]>('GET', '/balance'),
  verifyTransfer: (ref: string) => call<{ status: string }>('GET', `/transfer/verify/${q(ref)}`),
  /** The signature is made from the raw bytes of the request, so never check a parsed body. */
  signatureOk(raw: Buffer, given: string | undefined) {
    const want = Buffer.from(createHmac('sha512', config.paystackKey).update(raw).digest('hex')), got = Buffer.from(given ?? '');
    return want.length === got.length && timingSafeEqual(want, got);
  },
};
