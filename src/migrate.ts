import { readdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { pool } from './db.js';

/** Runs each file in migrations/ once, in order. Safe to run again. */
export async function migrate() {
  const dir = new URL('../migrations/', import.meta.url);
  const client = await pool.connect();
  try {
    await client.query('create table if not exists schema_migrations (name text primary key, run_at timestamptz not null default now())');
    for (const name of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await client.query('begin');
      await client.query('lock table schema_migrations in exclusive mode');
      if (!(await client.query('select 1 from schema_migrations where name = $1', [name])).rowCount) {
        await client.query(await readFile(new URL(name, dir), 'utf8'));
        await client.query('insert into schema_migrations (name) values ($1)', [name]);
        console.log(`Ran ${name}`);
      }
      await client.query('commit');
    }
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  migrate().then(() => { console.log('Database is up to date'); return pool.end(); }).catch((e) => { console.error(e.message); process.exit(1); });
}
