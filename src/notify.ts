import { config } from './config.js';
import { db, type Tx } from './db.js';
import { log } from './errors.js';

export interface Note { userId: string; kind: 'vote' | 'campaign' | 'money' | 'reward'; title: string; body: string; href?: string }

/** Saves notifications with the change they belong to, then sends the push once that change is saved. */
export async function notify(tx: Tx, notes: Note[]) {
  if (!notes.length) return;
  for (const n of notes) await tx.rows('insert into notifications (user_id, kind, title, body, href) values ($1,$2,$3,$4,$5)', [n.userId, n.kind, n.title, n.body, n.href ?? null]);
  tx.after(() => push(notes));
}
export async function push(notes: Note[]) {
  const tokens = await db.rows<{ token: string; user_id: string }>('select token, user_id from push_tokens where user_id = any($1)', [notes.map((n) => n.userId)]);
  const messages = notes.flatMap((n) => tokens.filter((t) => t.user_id === n.userId).map((t) => ({ to: t.token, title: n.title, body: n.body, data: { href: n.href } })));
  for (let i = 0; i < messages.length; i += 100) {
    const part = messages.slice(i, i + 100);
    try {
      const res = await fetch(config.expoPushUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(part), signal: AbortSignal.timeout(15000) });
      const tickets: any[] = ((await res.json()) as any)?.data ?? [];
      const gone = part.filter((_, k) => tickets[k]?.details?.error === 'DeviceNotRegistered').map((m) => m.to);
      if (gone.length) await db.rows('delete from push_tokens where token = any($1)', [gone]);
    } catch (e) { log.error('push', e); }
  }
}
export function cedis(p: number) {
  const n = Math.abs(p), whole = String(Math.floor(n / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `GH₵${whole}${n % 100 ? '.' + String(n % 100).padStart(2, '0') : ''}`;
}
