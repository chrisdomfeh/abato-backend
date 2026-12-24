import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

/** Stand-ins for Supabase, Paystack and Expo, so tests need no internet and no keys. */
export const KEY = 'sk_test_fake';
export const paystack = {
  charges: new Map<string, { id: number; amount: number; status: string; currency: string }>(), transfers: [] as any[], refunds: [] as number[], pushes: [] as any[], uploads: [] as string[], deleted: [] as string[],
  transferStatus: new Map<string, string>(), transferError: null as null | { status: number; message: string } | 'drop', startFails: false, nextId: 1000,
};
export async function startFakes() {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (d) => parts.push(d)).on('end', () => {
      const url = new URL(req.url!, 'http://x'), raw = Buffer.concat(parts), body = () => JSON.parse(raw.toString() || '{}');
      const send = (status: number, data: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      const ok = (data: unknown) => send(200, { status: true, message: 'ok', data }), no = (status: number, message: string) => send(status, { status: false, message });
      const p = url.pathname;
      if (p === '/auth/v1/.well-known/jwks.json') return send(200, { keys: [jwk] });
      if (p.startsWith('/auth/v1/admin/users/')) { paystack.deleted.push(p.split('/').pop()!); return send(200, {}); }
      if (p.startsWith('/storage/v1/object/uploads/')) { paystack.uploads.push(p); return send(200, {}); }
      if (p === '/push') { paystack.pushes.push(...body()); return send(200, { data: body().map(() => ({ status: 'ok' })) }); }
      if (req.headers.authorization !== `Bearer ${KEY}`) return no(401, 'Invalid key');
      if (p === '/transaction/initialize') {
        if (paystack.startFails) return no(500, 'down');
        const b = body(); if (b.currency !== 'GHS') return no(400, 'currency');
        paystack.charges.set(b.reference, { id: ++paystack.nextId, amount: b.amount, status: 'abandoned', currency: 'GHS' });
        return ok({ authorization_url: `https://checkout.test/${b.reference}`, reference: b.reference });
      }
      if (p.startsWith('/transaction/verify/')) { const ref = p.split('/').pop()!, c = paystack.charges.get(ref); return c ? ok({ ...c, reference: ref }) : no(404, 'Transaction reference not found.'); }
      if (p === '/transaction') return ok([...paystack.charges].filter(([, c]) => c.status === 'success').map(([reference, c]) => ({ ...c, reference })));
      if (p === '/balance') return ok([{ currency: 'GHS', balance: 123456 }]);
      if (p === '/refund') { paystack.refunds.push(body().transaction); return ok({}); }
      if (p === '/bank') return ok([{ name: 'GCB Bank', code: '040100' }, { name: 'Absa Bank Ghana', code: '030100' }]);
      if (p === '/bank/resolve') return url.searchParams.get('account_number') === '0240000001' ? ok({ account_name: 'REAL NAME' }) : no(422, 'Could not resolve account name');
      if (p === '/transferrecipient') return body().account_number === '0249999999' ? no(400, 'Account is invalid') : ok({ recipient_code: 'RCP_' + body().account_number });
      if (p.startsWith('/transfer/verify/')) { const s = paystack.transferStatus.get(p.split('/').pop()!); return s ? ok({ status: s }) : no(404, 'Transfer not found'); }
      if (p === '/transfer') {
        const e = paystack.transferError;
        if (e === 'drop') return void req.socket.destroy();
        if (e) return no(e.status, e.message);
        paystack.transfers.push(body()); return ok({ status: 'pending' });
      }
      no(404, 'unknown ' + p);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const token = (sub: string, over: { iss?: string; aud?: string; exp?: string } = {}) =>
    new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setSubject(sub).setIssuer(over.iss ?? `${url}/auth/v1`).setAudience(over.aud ?? 'authenticated').setIssuedAt().setExpirationTime(over.exp ?? '1h').sign(privateKey);
  return { url, token, stop: () => server.close() };
}
export const sign = (body: string) => createHmac('sha512', KEY).update(body).digest('hex');
