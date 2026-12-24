import pg from 'pg';
import { config } from './config.js';
import { log } from './errors.js';

pg.types.setTypeParser(20, Number); // bigint sums arrive as numbers

const url = new URL(config.databaseUrl);
const local = ['localhost', '127.0.0.1', ''].includes(url.hostname);
url.searchParams.delete('sslmode');
const ssl = local ? false : config.databaseCa ? { ca: config.databaseCa } : { rejectUnauthorized: false };
export const pool = new pg.Pool({ connectionString: url.toString(), ssl, max: 10, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
pool.on('error', (e) => log.error('db_pool', e));

type Row = Record<string, any>;
export interface Db {
  rows<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T = Row>(sql: string, params?: unknown[]): Promise<T | undefined>;
}
export interface Tx extends Db {
  /** Runs only after the transaction is saved, for example to send a push message. */
  after(fn: () => unknown): void;
}
const wrap = (q: { query: (sql: string, params?: any[]) => Promise<pg.QueryResult<any>> }): Db => ({
  rows: async (sql, params) => (await q.query(sql, params)).rows,
  one: async (sql, params) => (await q.query(sql, params)).rows[0],
});
export const db = wrap(pool);

/** Everything inside happens, or nothing does. If two transactions block each other, Postgres stops one and it is tried again. */
export async function transaction<T>(work: (tx: Tx) => Promise<T>, tries = 3): Promise<T> {
  try { return await once(work); } catch (e) {
    if (tries > 1 && ['40P01', '40001'].includes((e as any)?.code)) return transaction(work, tries - 1);
    throw e;
  }
}
async function once<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  const later: (() => unknown)[] = [];
  let broken = false;
  try {
    await client.query('begin');
    const result = await work({ ...wrap(client), after: (fn) => later.push(fn) });
    await client.query('commit');
    for (const fn of later) Promise.resolve().then(fn).catch((e) => log.error('after_commit', e));
    return result;
  } catch (e) {
    await client.query('rollback').catch(() => { broken = true; });
    throw e;
  } finally {
    client.release(broken);
  }
}
